// Kutu tüneli: box.dedplay.nl → dedplay'deki Tesla Player → (kutunun açtığı kalıcı bağlantı) → kutu.
// Kutu SIM / otel Wi-Fi / telefon hotspot'u arkasında olduğu için dışarıdan ona doğrudan ulaşılamaz;
// bu yüzden bağlantıyı kutu açar (wss://tesla.dedplay.nl/api/box-tunnel) ve dedplay gelen istekleri bu tek bağlantı
// üzerinden kutuya iletir. Ek program (cloudflared vb.) gerekmez, yalnızca Node'un kendi modülleri kullanılır.
//
// Bağlantı WebSocket'tir (Cloudflare Tunnel yalnızca WebSocket yükseltmesini geçirir). Her WebSocket mesajı:
//   [tür 1 bayt][akış no 4 bayt][yük]
// Türler: OPEN (istek başlığı, JSON), DATA, END, RESP (yanıt başlığı, JSON), ABORT, PAUSE, RESUME
'use strict';
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const http = require('http');
const https = require('https');

const T = { OPEN: 1, DATA: 2, END: 3, RESP: 4, ABORT: 5, PAUSE: 6, RESUME: 7 };
const CHUNK = 64 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) if (!HOP.has(k.toLowerCase()) && v != null) out[k] = v;
  return out;
}

// ---- En küçük WebSocket (yalnızca ikili mesaj, ping/pong, kapanış) ----
class WsConn {
  constructor(socket, isClient, head) {
    this.socket = socket; this.isClient = isClient; this.buf = Buffer.alloc(0); this.frags = [];
    this.onmessage = null; this.onclose = null; this.closed = false; this.lastSeen = Date.now();
    socket.setNoDelay(true);
    socket.on('data', d => this._data(d));
    const end = () => this._close();
    socket.on('close', end); socket.on('end', end); socket.on('error', end);
    // Çağıran onmessage'ı kurduktan sonra işle, yoksa el sıkışmayla aynı pakette gelen ilk istek kayboluyor
    if (head && head.length) process.nextTick(() => this._data(head));
  }
  _frame(op, payload) {
    const len = payload.length;
    const hdr = [0x80 | op];
    const mask = this.isClient ? 0x80 : 0;
    let ext;
    if (len < 126) hdr.push(mask | len);
    else if (len < 65536) { hdr.push(mask | 126); ext = Buffer.alloc(2); ext.writeUInt16BE(len); }
    else { hdr.push(mask | 127); ext = Buffer.alloc(8); ext.writeBigUInt64BE(BigInt(len)); }
    const parts = [Buffer.from(hdr)];
    if (ext) parts.push(ext);
    if (this.isClient) {
      const key = crypto.randomBytes(4);
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ key[i & 3];
      parts.push(key, masked);
    } else parts.push(payload);
    return Buffer.concat(parts);
  }
  send(payload) { if (this.closed) return false; return this.socket.write(this._frame(2, payload)); }
  ping() { if (!this.closed) this.socket.write(this._frame(9, Buffer.alloc(0))); }
  close() { if (this.closed) return; try { this.socket.write(this._frame(8, Buffer.alloc(0))); } catch {} this.socket.end(); this._close(); }
  _close() { if (this.closed) return; this.closed = true; try { this.socket.destroy(); } catch {} if (this.onclose) this.onclose(); }
  _data(d) {
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 64 * 1024 * 1024) return this.close();
      const keyOff = off; if (masked) off += 4;
      if (b.length < off + len) return;
      let payload = b.subarray(off, off + len);
      if (masked) {
        const key = b.subarray(keyOff, keyOff + 4), p = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) p[i] = payload[i] ^ key[i & 3];
        payload = p;
      } else payload = Buffer.from(payload);
      this.buf = b.subarray(off + len);
      if (op === 8) return this.close();
      if (op === 9) { if (!this.closed) this.socket.write(this._frame(10, payload)); continue; }
      if (op === 10) continue;
      if (op === 0 || op === 1 || op === 2) {
        this.frags.push(payload);
        if (fin) { const msg = this.frags.length === 1 ? this.frags[0] : Buffer.concat(this.frags); this.frags = []; if (this.onmessage) this.onmessage(msg); }
      }
    }
  }
}

// Bir akış iki sebeple bekletilebilir: tünel dolu ('ws') ya da karşı taraf yavaş ('remote'); ikisi de bitince akar
function hold(r, why, on) {
  if (!r) return;
  r._tpHold = r._tpHold || {};
  r._tpHold[why] = on;
  if (r._tpHold.ws || r._tpHold.remote) r.pause(); else r.resume();
}

// ---- Çoklama: tek bağlantıda birçok HTTP isteği ----
class Mux {
  constructor(ws) {
    this.ws = ws; this.streams = new Map(); this.waiting = new Set();
    ws.onmessage = m => this._msg(m);
    ws.socket.on('drain', () => { const w = [...this.waiting]; this.waiting.clear(); w.forEach(r => hold(r, 'ws', false)); });
  }
  send(type, id, payload) {
    const h = Buffer.alloc(5); h[0] = type; h.writeUInt32BE(id, 1);
    return this.ws.send(payload && payload.length ? Buffer.concat([h, payload]) : h);
  }
  json(type, id, obj) { return this.send(type, id, Buffer.from(JSON.stringify(obj))); }
  // Bir okunabilir akışı (istek gövdesi / yanıt) tünele aktar; tünel doluysa akışı beklet
  pump(id, readable) {
    readable.on('data', d => {
      for (let i = 0; i < d.length; i += CHUNK) {
        if (!this.send(T.DATA, id, d.subarray(i, i + CHUNK))) { hold(readable, 'ws', true); this.waiting.add(readable); }
      }
    });
    readable.on('end', () => this.send(T.END, id));
  }
  _msg(m) {
    if (m.length < 5) return;
    const type = m[0], id = m.readUInt32BE(1), p = m.subarray(5);
    if (this.onframe) this.onframe(type, id, p);
  }
  closeAll() { const l = [...this.streams.values()]; this.streams.clear(); for (const s of l) try { (s.lost || s.abort)(); } catch {} }
}

// ================= dedplay tarafı (sunucu) =================
// key: kutunun bağlanırken vereceği şifre (ve box.dedplay.nl giriş şifresi)
function createHub({ key, log = console.log }) {
  let mux = null, nextId = 1, connectedAt = 0, boxInfo = {}, lostAt = 0;
  // Kutu bir an koptu (ağ değiştirdi): gelen istekler hemen "503" almasın, kutu geri bağlanana kadar kısa süre beklesin
  const WAIT_MS = 20000, waiters = new Set();
  function waitForBox(req, res, tries = 0) {
    const w = { go: () => { clearTimeout(w.t); waiters.delete(w); if (!res.destroyed) handle(req, res, true, tries); } };
    w.t = setTimeout(w.go, Math.max(0, lostAt + WAIT_MS - Date.now()));
    waiters.add(w);
    res.on('close', () => { clearTimeout(w.t); waiters.delete(w); });
  }
  const cookieVal = crypto.createHmac('sha256', key).update('tp-box-login-v1').digest('hex');
  const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  // Kutunun bağlantısı (server 'upgrade' olayından)
  function acceptBox(req, socket, head) {
    const u = new URL(req.url, 'http://x');
    const given = req.headers['x-tp-key'] || u.searchParams.get('key') || '';
    if (!key || !eq(given, key) || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      log('kutu tüneli: yanlış şifre ya da geçersiz bağlantı reddedildi');
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // ws.close() onclose'u hemen çağırıp mux'u boşaltır: eskisi ayrı tutulmazsa burada hata çıkıyor, yeni bağlantı kurulmuş
    // görünüp hiç kullanılmıyordu (kutu ~1 dk sonra "yanıt yok" deyip yeniden bağlanana kadar site çevrimdışı kalıyordu)
    const old = mux;
    if (old) { log('kutu tüneli: yeni bağlantı eskisinin yerini aldı'); mux = null; lostAt = Date.now(); try { old.ws.close(); } catch {} old.closeAll(); }
    const m = new Mux(new WsConn(socket, false, head));
    mux = m; connectedAt = Date.now();
    boxInfo = { name: String(req.headers['x-tp-box'] || 'kutu').slice(0, 60) };
    log('kutu tüneli: kutu bağlandı (' + boxInfo.name + ')');
    m.onframe = (type, id, p) => {
      const s = m.streams.get(id);
      if (!s) return;
      if (type === T.RESP) s.onResp(JSON.parse(p.toString()));
      else if (type === T.DATA) s.onData(p);
      else if (type === T.END) s.onEnd();
      else if (type === T.ABORT) s.abort();
      else if (type === T.PAUSE) hold(s.req, 'remote', true);
      else if (type === T.RESUME) hold(s.req, 'remote', false);
    };
    m.ws.onclose = () => {
      if (mux === m) { mux = null; lostAt = Date.now(); log('kutu tüneli: kutu bağlantısı koptu'); }
      m.closeAll();
    };
    setTimeout(() => { for (const w of [...waiters]) w.go(); }, 200);
    // Kutu her 20 sn'de bir ping atar; 70 sn ses gelmezse bağlantı ölü sayılır
    const t = setInterval(() => { if (m.ws.closed) return clearInterval(t); if (Date.now() - m.ws.lastSeen > 70000) m.ws.close(); }, 10000);
  }

  function loginPage(res, wrong) {
    res.writeHead(wrong ? 401 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="tr"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tesla Player Box</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font:18px system-ui,sans-serif}
form{background:#161b22;padding:32px;border-radius:16px;width:min(360px,90vw)}h1{font-size:22px;margin:0 0 6px}p{color:#8b949e;margin:0 0 20px;font-size:15px}
input,button{width:100%;box-sizing:border-box;font-size:20px;padding:14px;border-radius:10px;border:1px solid #30363d;background:#0d1117;color:#e6edf3}
button{margin-top:14px;background:#2f81f7;border:0;font-weight:600}.e{color:#ff7b72;margin-top:12px;font-size:15px}</style>
<form method="post" action="/__tpbox_login"><h1>Tesla Player Box</h1><p>Kutuya uzaktan bağlanmak için şifreyi gir.</p>
<input type="password" name="p" autofocus autocomplete="current-password" placeholder="Şifre"><button>Giriş</button>
${wrong ? '<div class="e">Şifre yanlış.</div>' : ''}</form></html>`);
  }
  function loggedIn(req) {
    const c = String(req.headers.cookie || '').split(/;\s*/).find(x => x.startsWith('tpbox='));
    return !!c && eq(c.slice(6), cookieVal);
  }

  // box.dedplay.nl'ye gelen her istek
  function handle(req, res, waited, tries = 0) {
    if (req.url.startsWith('/__tpbox_login') && req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        const p = new URLSearchParams(body).get('p') || '';
        if (!eq(p, key)) return setTimeout(() => loginPage(res, true), 1000);   // deneme yavaşlatılır
        res.writeHead(303, { Location: '/', 'Set-Cookie': `tpbox=${cookieVal}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax` });
        res.end();
      });
      return;
    }
    if (!loggedIn(req)) return loginPage(res, false);
    if (!mux && !waited && Date.now() - lostAt < WAIT_MS) return waitForBox(req, res);
    if (!mux) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '10' });
      return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="10">' +
        '<body style="background:#0d1117;color:#e6edf3;font:20px system-ui;text-align:center;padding-top:20vh">📦 Kutu şu an çevrimdışı.<br>' +
        '<small style="color:#8b949e">Kutu açık ve internete bağlı mı? Sayfa 10 sn\'de bir yeniden dener.</small></body>');
    }
    const m = mux, id = nextId++;
    if (nextId > 0xfffffff0) nextId = 1;
    let responded = false, done = false;
    const s = {
      req,
      onResp: r => {
        if (responded || res.headersSent) return;
        responded = true;
        try { res.writeHead(r.s, cleanHeaders(r.h)); } catch { return s.abort(); }
      },
      onData: d => { if (!responded) return; if (!res.write(d) && !s.full) { s.full = true; m.send(T.PAUSE, id); res.once('drain', () => { s.full = false; m.send(T.RESUME, id); }); } },
      onEnd: () => { done = true; m.streams.delete(id); res.end(); },
      abort: () => {
        m.streams.delete(id);
        if (done) return; done = true;
        if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Kutuyla bağlantı kesildi'); }
        else res.destroy();
      }
    };
    // Bağlantı yanıt gelmeden koptu (SIM'in adresi değişti): sayfa/okuma isteği hata vermesin, kutu dönünce yeniden sorulsun
    s.lost = () => {
      if (done || responded || res.headersSent || res.destroyed || tries >= 2 || !/^(GET|HEAD)$/.test(req.method) || !req.readableEnded) return s.abort();
      done = true;
      waitForBox(req, res, tries + 1);
    };
    m.streams.set(id, s);
    const h = cleanHeaders(req.headers);
    h['x-forwarded-proto'] = 'https';
    // giriş çerezini kutuya iletme
    if (h.cookie) { h.cookie = String(h.cookie).split(/;\s*/).filter(x => !x.startsWith('tpbox=')).join('; '); if (!h.cookie) delete h.cookie; }
    m.json(T.OPEN, id, { m: req.method, u: req.url, h });
    if (req.readableEnded) m.send(T.END, id); else m.pump(id, req);   // yeniden sorulan isteğin gövdesi zaten bitti
    res.on('close', () => { if (!done) { done = true; m.streams.delete(id); m.send(T.ABORT, id); } });
  }

  function status() { return { connected: !!mux, since: mux ? connectedAt : 0, box: mux ? boxInfo.name : '' }; }
  return { acceptBox, handle, status };
}

// ================= kutu tarafı (istemci) =================
function startBoxClient({ url, key, localPort, name = 'kutu', log = console.log }) {
  const st = { state: 'connecting', error: '', since: 0, url };
  let delay = 2000, timer = null, current = null, stopped = false, gen = 0;   // gen: yalnızca en son deneme geçerli
  const target = new URL('/api/box-tunnel', url);
  const mod = target.protocol === 'https:' ? https : http;

  function connect() {
    if (stopped) return;
    const my = ++gen;
    st.state = 'connecting';
    const wsKey = crypto.randomBytes(16).toString('base64');
    const req = mod.request({
      hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80), path: target.pathname,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': wsKey, 'Sec-WebSocket-Version': '13',
        'x-tp-key': key, 'x-tp-box': name, 'User-Agent': 'TeslaPlayerBox-tunnel' },
      timeout: 20000
    });
    req.on('upgrade', (res, socket, head) => {
      if (my !== gen) { socket.destroy(); return; }   // bu arada daha yeni bir deneme başladı
      const want = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== want) { socket.destroy(); return retry('geçersiz yanıt'); }
      socket.setKeepAlive(true, 15000);
      socket.setTimeout(0);           // bağlantı isteğinin 20 sn zaman aşımı kalıcı bağlantıda geçerli olmasın
      req.removeAllListeners('timeout');
      const m = new Mux(new WsConn(socket, true, head));
      current = m;
      st.state = 'connected'; st.error = ''; st.since = Date.now(); delay = 2000;
      log('kutu tüneli: bağlandı → ' + target.host);
      m.onframe = (type, id, p) => { try { onFrame(m, type, id, p); } catch (e) { log('kutu tüneli: istek hatası ' + e.message); try { m.send(T.ABORT, id); } catch {} } };
      // SIM hattı sessizce ölebiliyor (adres aynı kalır, eski bağlantıdan yanıt gelmez). 12 sn ses yoksa sunucuya yeni bir
      // bağlantı denenir: o açılıyor ama tünel hâlâ sessizse tünel ölmüştür, hemen yenilenir. O da açılmıyorsa hat yok ya da
      // dolu demektir; çalışan bir tüneli boşuna koparmamak için 45 sn'ye kadar beklenir.
      let probing = false;
      const ping = setInterval(() => {
        if (m.ws.closed) return clearInterval(ping);
        const quiet = Date.now() - m.ws.lastSeen;
        if (quiet > 45000) { log('kutu tüneli: yanıt yok, yeniden bağlanılıyor'); return m.ws.close(); }
        m.ws.ping();
        if (quiet < 12000 || probing) return;
        probing = true;
        const seen = m.ws.lastSeen;
        probe(ok => {
          probing = false;
          if (!ok || current !== m || m.ws.closed || m.ws.lastSeen !== seen) return;
          log('kutu tüneli: eski bağlantı ' + Math.round((Date.now() - seen) / 1000) + ' sn sessiz ama internet var, yeniden bağlanılıyor');
          reconnect();
        });
      }, 5000);
      m.ws.onclose = () => { clearInterval(ping); m.closeAll(); if (current === m) current = null; if (my === gen) retry('bağlantı koptu'); };
    });
    req.on('response', res => {
      res.resume();
      if (my !== gen) return;
      retry(res.statusCode === 403 ? 'şifre yanlış (dedplay\'deki BOX_TUNNEL_KEY ile aynı olmalı)' :
        res.statusCode === 404 || res.statusCode === 400 ? 'dedplay\'deki Tesla Player güncel değil ya da tünel kapalı (BOX_TUNNEL_KEY yok)' :
        'sunucu yanıtı ' + res.statusCode);
    });
    req.on('timeout', () => req.destroy(new Error('zaman aşımı')));
    req.on('error', e => { if (my === gen) retry(e.message); });
    req.end();
  }
  // İnternet yolu değişince (Wi-Fi koptu → SIM, ya da tersi) eski bağlantı ölü kalır ama bunu ancak sessizlikten
  // anlayabiliyorduk (~2 dk). Ağ adreslerine 3 sn'de bir bak: bağlantının çıktığı adres kaybolduysa tüneli hemen
  // yeniden kur. Adres duruyorsa çalışan bağlantıya dokunma: dashcam'in internetsiz Wi-Fi'ı gelip gittikçe SIM'deki
  // sağlam tünel boşuna kopuyordu. Yeni bir Wi-Fi geldiyse internet gerçekten oraya geçti mi diye yoklanır (checkPath).
  // Hotspot arayüzü (kutunun kendi yayını) internet yolu değil: sayılmaz.
  function netNow() {
    const all = [], fixed = [], ips = new Set();
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      if (/^(lo|ap|swlan|softap|wlan1|p2p|dummy|tun)/.test(name)) continue;
      for (const a of list || []) {
        ips.add(a.address);
        if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || a.address.startsWith('192.168.43.')) continue;
        const x = name + '=' + a.address;
        all.push(x);
        if (!/^(rmnet|ccmni|v4-rmnet|clat)/.test(name)) fixed.push(x);
      }
    }
    return { all: all.sort().join(','), fixed: fixed.sort().join(','), ips };
  }
  const plain = a => String(a || '').replace(/^::ffff:/, '');
  const ifaceOf = ip => { for (const [n, l] of Object.entries(os.networkInterfaces())) if ((l || []).some(a => a.address === ip)) return n.replace(/^v4-/, ''); return ''; };
  function reconnect() {
    delay = 2000;
    if (timer) { clearTimeout(timer); timer = null; }
    if (current) { const m = current; current = null; m.ws.onclose = null; try { m.ws.close(); } catch {} m.closeAll(); }
    connect();
  }
  // Sunucuya kısa bir deneme bağlantısı: cb(açıldı mı, çıktığı adres)
  function probe(cb) {
    let done = false;
    const end = (ok, ip) => { if (done) return; done = true; s.destroy(); cb(ok, ip); };
    const s = net.connect({ host: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80) });
    s.setTimeout(10000, () => end(false));
    s.on('error', () => end(false));
    s.on('connect', () => end(true, s.localAddress));
  }
  // Kısa bir deneme bağlantısı aç: tünelden başka bir arayüzden çıkıyorsa internet yolu değişmiştir, tüneli oraya taşı.
  // Açılamazsa ya da aynı yerden çıkıyorsa tünel olduğu gibi kalır (ölü bağlantıyı ping yakalar).
  function checkPath() {
    const m = current;
    if (stopped || !m || m.ws.closed) return;
    probe((ok, ip) => {
      const to = ifaceOf(plain(ip)), from = ifaceOf(plain(m.ws.socket.localAddress));
      if (stopped || current !== m || !to || !from || to === from) return;
      log('kutu tüneli: internet yolu değişti (' + from + ' → ' + to + '), yeniden bağlanılıyor');
      reconnect();
    });
  }
  let last = netNow(), pathTimers = [];
  const netWatch = setInterval(() => {
    if (stopped) return clearInterval(netWatch);
    const now = netNow(), old = last;
    if (now.all === old.all) return;
    last = now;
    const from = current && !current.ws.closed && current.ws.socket.localAddress;
    if (from && now.ips.has(plain(from))) {
      if (now.fixed === old.fixed) return;
      log('kutu tüneli: ağ değişti (' + (old.all || 'yok') + ' → ' + (now.all || 'yok') + '), bağlantı sağlam, sürüyor');
      // Android yeni Wi-Fi'da internet olup olmadığına birkaç saniyede karar verir: iki kez bak
      pathTimers.forEach(clearTimeout);
      pathTimers = now.fixed ? [5000, 25000].map(ms => { const t = setTimeout(checkPath, ms); if (t.unref) t.unref(); return t; }) : [];
      return;
    }
    log('kutu tüneli: ağ değişti (' + (old.all || 'yok') + ' → ' + (now.all || 'yok') + '), yeniden bağlanılıyor');
    if (!now.all) return;                   // hiç internet yolu yok: gelince tekrar denenecek
    reconnect();
  }, 3000);
  if (netWatch.unref) netWatch.unref();

  function retry(why) {
    if (stopped || timer) return;
    st.state = 'error'; st.error = why;
    log('kutu tüneli: ' + why + ' — ' + Math.round(delay / 1000) + ' sn sonra yeniden');
    timer = setTimeout(() => { timer = null; connect(); }, delay);
    delay = Math.min(delay * 2, 60000);
  }

  // dedplay'den gelen istekleri kutunun kendi sunucusuna (127.0.0.1) ilet
  let usedAt = 0;   // uzaktan son istek/veri
  function onFrame(m, type, id, p) {
    usedAt = Date.now();
    if (type === T.OPEN) {
      let o; try { o = JSON.parse(p.toString()); } catch { return m.send(T.ABORT, id); }
      let upRes = null, ended = false;
      let lr;
      try { lr = http.request({ hostname: '127.0.0.1', port: localPort, method: o.m, path: o.u, headers: o.h }); }
      catch { return m.send(T.ABORT, id); }   // geçersiz başlık vb.: bu isteği iptal et, bağlantıyı düşürme
      const s = {
        abort: () => { ended = true; m.streams.delete(id); try { lr.destroy(); } catch {} try { upRes && upRes.destroy(); } catch {} },
        write: d => { if (!lr.write(d) && !s.full) { s.full = true; m.send(T.PAUSE, id); lr.once('drain', () => { s.full = false; m.send(T.RESUME, id); }); } },
        end: () => lr.end(),
        pause: on => hold(upRes, 'remote', on),
      };
      m.streams.set(id, s);
      lr.on('response', r => {
        upRes = r;
        m.json(T.RESP, id, { s: r.statusCode, h: cleanHeaders(r.headers) });
        m.pump(id, r);
        r.on('end', () => { ended = true; m.streams.delete(id); });
        r.on('error', () => { if (!ended) { ended = true; m.streams.delete(id); m.send(T.ABORT, id); } });
      });
      lr.on('error', () => { if (!ended) { ended = true; m.streams.delete(id); m.send(T.ABORT, id); } });
      return;
    }
    const s = m.streams.get(id);
    if (!s) return;
    if (type === T.DATA) s.write(p);
    else if (type === T.END) s.end();
    else if (type === T.ABORT) s.abort();
    else if (type === T.PAUSE) s.pause(true);
    else if (type === T.RESUME) s.pause(false);
  }

  connect();
  return {
    /** Uzaktan kullanan kaç sn önce vardı (0: şu an var, hiç yoksa Infinity) */
    idleSec: () => (current && current.streams.size ? 0 : usedAt ? Math.floor((Date.now() - usedAt) / 1000) : Infinity),
    status: () => ({ ...st, connected: st.state === 'connected' }),
    stop: () => { stopped = true; clearTimeout(timer); pathTimers.forEach(clearTimeout); if (current) current.ws.close(); }
  };
}

module.exports = { createHub, startBoxClient };
