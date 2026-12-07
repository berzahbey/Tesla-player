// ===== İnternet radyosu =====
// İstasyon listesi Radio Browser'dan (api.radio-browser.info, ücretsiz, anahtar gerekmez) gelir.
// Türkiye listesi sunucuda 6 saat önbelleğe alınır; Türkiye içi arama ve türler bu listeden yapılır,
// "Dünya" araması doğrudan Radio Browser'a gider.
// Yayınlar sunucu üzerinden aktarılır (/api/radio/stream): böylece http:// yayınlar HTTPS sayfada çalar
// ve yayındaki "şu an çalan şarkı" (ICY başlığı) okunup ekranda gösterilebilir.
// Favoriler, son istasyon ve ses seviyesi state.json'da saklanır.
'use strict';
const net = require('net');
const tls = require('tls');
const { PassThrough } = require('stream');
const dns = require('dns').promises;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UA = 'TeslaPlayer/1.0 (+https://github.com/berzahbey/Tesla-player)';
const FALLBACK_HOSTS = ['de1.api.radio-browser.info', 'de2.api.radio-browser.info', 'fi1.api.radio-browser.info', 'at1.api.radio-browser.info'];

module.exports = function registerRadio(app, ctx) {
  const st = () => ctx.getState();
  const save = () => ctx.saveState();

  // ---- Radio Browser API ----
  let hosts = null, hostsAt = 0;
  async function rbHosts() {
    if (hosts && Date.now() - hostsAt < 3600e3) return hosts;
    try {
      const srv = await dns.resolveSrv('_api._tcp.radio-browser.info');
      const list = srv.map(s => s.name).filter(Boolean);
      if (list.length) hosts = list.sort(() => Math.random() - 0.5);
    } catch {}
    if (!hosts) hosts = FALLBACK_HOSTS.slice().sort(() => Math.random() - 0.5);
    hostsAt = Date.now();
    return hosts;
  }
  async function rb(pathAndQuery, opts = {}) {
    let lastErr;
    for (const h of await rbHosts()) {
      try {
        const r = await fetch(`https://${h}${pathAndQuery}`, {
          method: opts.method || 'GET', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(opts.timeout || 12000)
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) { lastErr = e; }
    }
    hosts = null;
    throw lastErr || new Error('Radio Browser erişilemedi');
  }
  function norm(s) {
    const tags = String(s.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    return {
      id: s.stationuuid, name: String(s.name || '').trim() || 'İsimsiz', url: s.url_resolved || s.url,
      favicon: s.favicon || '', homepage: s.homepage || '', tags: tags.slice(0, 4), country: s.countrycode || '',
      bitrate: s.bitrate || 0, codec: s.codec || '', hls: !!s.hls, votes: s.votes || 0, clicks: s.clickcount || 0
    };
  }
  // Aramada Türkçe karakter farkını yok say ("kral" = "Kral", "sukru" ≈ "şükrü")
  function fold(s) {
    return String(s).toLocaleLowerCase('tr').replace(/[çğıöşüâîû]/g, c => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' })[c]);
  }

  let tr = null, trAt = 0, trLoading = null;
  async function trList() {
    if (tr && Date.now() - trAt < 6 * 3600e3) return tr;
    if (!trLoading) {
      trLoading = rb('/json/stations/search?countrycode=TR&hidebroken=true&order=clickcount&reverse=true&limit=3000', { timeout: 20000 })
        .then(list => {
          const seen = new Set();
          tr = list.map(norm).filter(s => s.url && !seen.has(s.id) && seen.add(s.id));
          trAt = Date.now();
          return tr;
        })
        .finally(() => { trLoading = null; });
    }
    try { return await trLoading; } catch (e) { if (tr) return tr; throw e; }
  }
  setTimeout(() => trList().catch(() => {}), 8000);   // açılışta arka planda hazırla

  // Popüler / tür / arama
  app.get('/api/radio/stations', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const tag = String(req.query.tag || '').trim();
      const world = req.query.scope === 'world';
      const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 80));
      let out;
      if (world) {
        const p = new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: String(limit), offset: String(offset) });
        if (q) p.set('name', q);
        if (tag) p.set('tag', tag);
        out = (await rb('/json/stations/search?' + p)).map(norm).filter(s => s.url);
      } else {
        let list = await trList();
        if (tag) { const t = fold(tag); list = list.filter(s => s.tags.some(x => fold(x) === t)); }
        if (q) {
          const words = fold(q).split(/\s+/).filter(Boolean);
          list = list.filter(s => { const h = fold(s.name + ' ' + s.tags.join(' ')); return words.every(w => h.includes(w)); });
        }
        out = list.slice(offset, offset + limit);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ stations: out, more: out.length === limit });
    } catch (e) {
      res.status(502).json({ error: 'Radyo listesi alınamadı: ' + e.message });
    }
  });

  // Türkiye'deki türler (istasyon etiketlerinden)
  app.get('/api/radio/tags', async (req, res) => {
    try {
      const count = new Map();
      for (const s of await trList()) {
        for (const t of s.tags) {
          const k = t.toLocaleLowerCase('tr');
          if (k.length < 2 || /^(turkey|türkiye|turkiye|tr|turkish|türkçe|turkce|radio|radyo|fm)$/.test(k)) continue;
          count.set(k, (count.get(k) || 0) + 1);
        }
      }
      const tags = [...count].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 80).map(([name, n]) => ({ name, n }));
      res.json({ tags });
    } catch (e) {
      res.status(502).json({ error: e.message });
    }
  });

  // Radio Browser'a "dinlendi" bilgisi (popülerlik sıralamasına katkı)
  app.post('/api/radio/click', (req, res) => {
    const id = String((req.body && req.body.id) || '');
    if (/^[0-9a-f-]{36}$/i.test(id)) rb('/json/url/' + id, { timeout: 6000 }).catch(() => {});
    res.json({ ok: true });
  });

  // ---- Favoriler ve son durum ----
  function cleanStation(s) {
    if (!s || typeof s !== 'object') return null;
    const url = String(s.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    return {
      id: String(s.id || '').slice(0, 64) || ctx.newId('r'),
      name: String(s.name || '').trim().slice(0, 120) || 'İsimsiz',
      url: url.slice(0, 2000),
      favicon: /^https?:\/\//i.test(s.favicon || '') ? String(s.favicon).slice(0, 2000) : '',
      homepage: /^https?:\/\//i.test(s.homepage || '') ? String(s.homepage).slice(0, 500) : '',
      tags: Array.isArray(s.tags) ? s.tags.slice(0, 4).map(t => String(t).slice(0, 40)) : [],
      country: String(s.country || '').slice(0, 4), bitrate: Number(s.bitrate) || 0,
      codec: String(s.codec || '').slice(0, 16), hls: !!s.hls, custom: !!s.custom
    };
  }
  function favs() { const s = st(); if (!Array.isArray(s.radioFavorites)) s.radioFavorites = []; return s.radioFavorites; }

  app.get('/api/radio/state', (req, res) => {
    const s = st();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ favorites: favs(), last: s.radioLast || null, volume: s.radioVolume == null ? 1 : s.radioVolume });
  });
  app.post('/api/radio/favorite-toggle', (req, res) => {
    const s = cleanStation(req.body && req.body.station);
    if (!s) return res.status(400).json({ error: 'Geçersiz istasyon' });
    const list = favs();
    const i = list.findIndex(f => f.id === s.id || f.url === s.url);
    let added;
    if (i >= 0) { list.splice(i, 1); added = false; }
    else { if (list.length >= 500) return res.status(400).json({ error: 'En fazla 500 favori' }); list.push(s); added = true; }
    save();
    res.json({ ok: true, added, favorites: list });
  });
  // Kendi yayın adresini ekle (favorilere girer)
  app.post('/api/radio/custom', (req, res) => {
    const b = req.body || {};
    const s = cleanStation({ id: ctx.newId('c'), name: b.name, url: b.url, favicon: b.favicon, custom: true, hls: /\.m3u8(\?|$)/i.test(b.url || '') });
    if (!s) return res.status(400).json({ error: 'Adres http:// ya da https:// ile başlamalı' });
    favs().push(s);
    save();
    res.json({ ok: true, station: s, favorites: favs() });
  });
  app.post('/api/radio/favorites-order', (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : [];
    const list = favs();
    const byId = new Map(list.map(f => [f.id, f]));
    const out = ids.map(id => byId.get(id)).filter(Boolean);
    for (const f of list) if (!out.includes(f)) out.push(f);
    st().radioFavorites = out;
    save();
    res.json({ ok: true, favorites: out });
  });
  app.post('/api/radio/last', (req, res) => {
    const b = req.body || {};
    const s = st();
    if (b.station !== undefined) s.radioLast = cleanStation(b.station);
    if (b.volume !== undefined) s.radioVolume = Math.min(1, Math.max(0, Number(b.volume) || 0));
    save();
    res.json({ ok: true });
  });

  // ---- Logo ----
  // Sırayla denenir: istasyonun kendi logosu, sonra radyonun web sitesinin simgesi (Google simge servisi).
  // Bulunan logo DATA_DIR/radio-logos'ta saklanır (her seferinde internetten çekilmez); bulunamayan 1 gün tekrar denenmez.
  // Logolar normal tarayıcı isteğiyle çekilir (yayınlar için kullanılan eski usul istemci birçok sitede reddediliyordu).
  const LOGO_DIR = path.join(ctx.DATA_DIR, 'radio-logos');
  try { fs.mkdirSync(LOGO_DIR, { recursive: true }); } catch {}
  const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  const logoMiss = new Map();      // anahtar -> zaman (bulunamadı)
  const logoBusy = new Map();      // aynı logo için aynı anda tek indirme
  function sniffImage(b) {
    if (b.length < 4) return null;
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    if (b.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
    if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon';
    const head = b.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
    return null;
  }
  async function fetchImage(u) {
    const r = await fetch(u, { headers: { 'User-Agent': BROWSER, Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8' },
      redirect: 'follow', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 60 || buf.length > 2 * 1024 * 1024) throw new Error('boyut');
    const type = sniffImage(buf);
    if (!type) throw new Error('resim değil');
    return { buf, type };
  }
  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }
  async function findLogo(fav, home) {
    const tries = [];
    if (/^https?:\/\//i.test(fav)) {
      tries.push(fav);
      if (/^http:/i.test(fav)) tries.push(fav.replace(/^http:/i, 'https:'));
    }
    const host = hostOf(home) || '';
    if (host) tries.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`);
    for (const u of tries) { try { return await fetchImage(u); } catch {} }
    return null;
  }
  app.get('/api/radio/logo', async (req, res) => {
    let fav = String(req.query.u || ''), home = String(req.query.h || '');
    const id = String(req.query.id || '');
    // Eski kayıtlı favorilerde web sitesi adresi yok: Türkiye listesinden bul
    if (!home && id && tr) { const s = tr.find(x => x.id === id); if (s) { home = s.homepage || ''; if (!fav) fav = s.favicon || ''; } }
    if (!fav && !home) return res.status(404).end();
    const key = crypto.createHash('sha1').update(fav + '|' + hostOf(home)).digest('hex').slice(0, 20);
    const file = path.join(LOGO_DIR, key);
    const send = (buf, type) => {
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', 'public, max-age=604800');
      if (type === 'image/svg+xml') res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.end(buf);
    };
    try { const type = fs.readFileSync(file + '.type', 'utf8'); return send(fs.readFileSync(file), type); } catch {}
    const miss = logoMiss.get(key);
    if (miss && Date.now() - miss < 24 * 3600e3) return res.status(404).end();
    let job = logoBusy.get(key);
    if (!job) { job = findLogo(fav, home).finally(() => logoBusy.delete(key)); logoBusy.set(key, job); }
    const img = await job;
    if (!img) { logoMiss.set(key, Date.now()); return res.status(404).end(); }
    try { fs.writeFileSync(file, img.buf); fs.writeFileSync(file + '.type', img.type); } catch {}
    send(img.buf, img.type);
  });

  // ---- Yayın aktarımı ----
  // Yönlendirmeleri izler; .pls/.m3u çalma listesiyse içindeki ilk yayına gider; ICY başlıklarını ayıklar.
  // Kendi küçük HTTP/1.0 istemcimiz: eski Shoutcast sunucuları "ICY 200 OK" ile cevap veriyor, Node'un http
  // modülü bunu reddediyor. HTTP/1.0 istendiği için cevap parçalı (chunked) gelmez.
  function openUrl(url, headers, depth, cb) {
    let u;
    try { u = new URL(url); } catch { return cb(new Error('Adres geçersiz')); }
    if (!/^https?:$/.test(u.protocol)) return cb(new Error('Adres geçersiz'));
    const tlsOn = u.protocol === 'https:';
    const port = Number(u.port) || (tlsOn ? 443 : 80);
    let done = false;
    const finish = (e, r) => { if (!done) { done = true; cb(e, r); } };
    const sock = tlsOn ? tls.connect({ host: u.hostname, port, servername: net.isIP(u.hostname) ? undefined : u.hostname })
      : net.connect({ host: u.hostname, port });
    sock.setTimeout(15000, () => sock.destroy(new Error('Zaman aşımı')));
    sock.on('error', e => { if (!parsed) finish(e); });
    sock.once(tlsOn ? 'secureConnect' : 'connect', () => {
      const h = { Host: u.host, 'User-Agent': UA, Accept: '*/*', Connection: 'close', ...headers };
      sock.write(`GET ${u.pathname || '/'}${u.search} HTTP/1.0\r\n` + Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    });
    let head = Buffer.alloc(0), parsed = false;
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      let end = head.indexOf('\r\n\r\n'), skip = 4;
      if (end < 0) { end = head.indexOf('\n\n'); skip = 2; }
      if (end < 0) { if (head.length > 32768) sock.destroy(new Error('Başlık çok uzun')); return; }
      sock.removeListener('data', onData);
      parsed = true;
      const lines = head.subarray(0, end).toString('latin1').split(/\r?\n/);
      const m = lines[0].match(/^(?:HTTP\/\d(?:\.\d)?|ICY)\s+(\d{3})/i);
      if (!m) return sock.destroy(new Error('Geçersiz cevap'));
      const hdrs = {};
      for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) hdrs[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
      const status = Number(m[1]);
      if (status >= 300 && status < 400 && hdrs.location) {
        sock.destroy();
        if (depth >= 6) return finish(new Error('Çok fazla yönlendirme'));
        return openUrl(new URL(hdrs.location, u).href, headers, depth + 1, finish);
      }
      const body = new PassThrough();
      body.statusCode = status; body.headers = hdrs;
      body.destroy = (orig => function (e) { sock.destroy(); return orig.call(this, e); })(body.destroy);
      sock.setTimeout(60000, () => sock.destroy());   // yayın 1 dk veri göndermezse bırak
      const rest = head.subarray(end + skip);
      if (rest.length) body.write(rest);
      sock.pipe(body);
      sock.on('error', () => body.destroy());
      finish(null, body);
    };
    sock.on('data', onData);
    sock.on('close', () => { if (!parsed) finish(new Error('Bağlantı kapandı')); });
  }
  function isPlaylist(url, ct) {
    ct = String(ct || '').toLowerCase();
    if (/scpls|x-mpegurl|audio\/mpegurl|text\/|xspf/.test(ct) && !/apple\.mpegurl/.test(ct)) return true;
    return /\.(pls|m3u|asx|xspf)(\?|$)/i.test(new URL(url).pathname) && !/^audio\/(mpeg|aac|aacp|ogg|opus|flac)/.test(ct);
  }
  function readText(up, max = 65536) {
    return new Promise(resolve => {
      const parts = []; let n = 0;
      up.on('data', c => { parts.push(c); n += c.length; if (n > max) up.destroy(); });
      up.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      up.on('close', () => resolve(Buffer.concat(parts).toString('utf8')));
      up.on('error', () => resolve(Buffer.concat(parts).toString('utf8')));
    });
  }
  function decodeMeta(buf) {
    const utf = buf.toString('utf8');
    if (!utf.includes('�')) return utf;
    try { return new TextDecoder('windows-1254').decode(buf); } catch { return buf.toString('latin1'); }
  }

  const nowPlaying = new Map();   // sid -> { title, t }
  setInterval(() => { const lim = Date.now() - 10 * 60e3; for (const [k, v] of nowPlaying) if (v.t < lim) nowPlaying.delete(k); }, 60e3).unref();

  app.get('/api/radio/stream', (req, res) => {
    const start = String(req.query.u || '');
    const sid = String(req.query.sid || '').slice(0, 40);
    if (!/^https?:\/\//i.test(start)) return res.status(400).send('Adres geçersiz');
    let upstream = null, closed = false;
    req.on('close', () => { closed = true; if (upstream) upstream.destroy(); });

    const go = (url, hop) => openUrl(url, { 'Icy-MetaData': '1' }, 0, async (err, up) => {
      if (closed) { if (up) up.destroy(); return; }
      if (err) return res.status(502).send('Yayına bağlanılamadı: ' + err.message);
      upstream = up;
      if (up.statusCode !== 200 && up.statusCode !== 206) { up.resume(); return res.status(502).send('Yayın hata döndürdü: ' + up.statusCode); }
      const ct = up.headers['content-type'] || '';
      if (isPlaylist(url, ct)) {
        if (hop >= 3) return res.status(502).send('Çalma listesi çözülemedi');
        const text = await readText(up);
        if (/#EXT-X-(TARGETDURATION|STREAM-INF)/.test(text)) return res.status(415).send('hls');
        const m = text.match(/^\s*(?:File\d+\s*=\s*)?(https?:\/\/\S+)/im) || text.match(/(?:href|ref)\s*=\s*"(https?:\/\/[^"]+)"/i);
        if (!m) return res.status(502).send('Çalma listesinde yayın adresi yok');
        return go(m[1].trim(), hop + 1);
      }
      let type = String(ct).split(';')[0].trim().toLowerCase() || 'audio/mpeg';
      if (type === 'audio/aacp' || type === 'audio/x-aac') type = 'audio/aac';
      if (!/^(audio|application\/ogg|video\/mp2t|application\/octet-stream)/.test(type)) type = 'audio/mpeg';
      res.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Radio-Name': encodeURIComponent(String(up.headers['icy-name'] || '').slice(0, 200))
      });
      if (sid && up.headers['icy-name'] && !nowPlaying.has(sid)) nowPlaying.set(sid, { title: '', t: Date.now() });

      const metaint = parseInt(up.headers['icy-metaint'], 10) || 0;
      const write = buf => { if (buf.length && !res.write(buf)) { up.pause(); res.once('drain', () => up.resume()); } };
      if (!metaint) { up.on('data', write); }
      else {
        let toAudio = metaint, metaLeft = 0, inMeta = false, meta = [];
        up.on('data', chunk => {
          let i = 0;
          while (i < chunk.length) {
            if (toAudio > 0) {
              const n = Math.min(toAudio, chunk.length - i);
              write(chunk.subarray(i, i + n)); i += n; toAudio -= n;
            } else if (!inMeta) {
              metaLeft = chunk[i++] * 16;
              if (metaLeft) { inMeta = true; meta = []; } else toAudio = metaint;
            } else {
              const n = Math.min(metaLeft, chunk.length - i);
              meta.push(chunk.subarray(i, i + n)); i += n; metaLeft -= n;
              if (!metaLeft) {
                inMeta = false; toAudio = metaint;
                const m = decodeMeta(Buffer.concat(meta)).match(/StreamTitle='([\s\S]*?)';/);
                if (sid && m) nowPlaying.set(sid, { title: m[1].replace(/\0+$/, '').trim(), t: Date.now() });
              }
            }
          }
        });
      }
      up.on('end', () => res.end());
      up.on('error', () => res.destroy());
    });
    go(start, 0);
  });

  app.get('/api/radio/now', (req, res) => {
    const v = nowPlaying.get(String(req.query.sid || ''));
    if (v) v.t = Date.now();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ title: v ? v.title : '' });
  });
};
