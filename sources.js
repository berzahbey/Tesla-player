// Tesla Player – Dosyalar: uzak kaynaklar (dedplay sunucusu, SMB ağ paylaşımı, weZee Disk, Google Drive),
// kutuya kopyalama işleri ve yerel dosya işlemleri (yükleme, yeni klasör, silme).
//
// Media Player'daki yollar:
//   "Dahili Hafıza/Filmler/a.mkv"      -> yerel (safeResolve)
//   "@<kaynak-id>/Filmler/a.mkv"        -> uzak kaynak
// Kaynak ayarları (şifreler, Drive anahtarı) DATA_DIR/sources.json'da durur ve tarayıcıya gönderilmez.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Readable } = require('stream');

const VIDEO_EXT = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts'];
const AUDIO_EXT = ['.mp3', '.flac', '.wav', '.aac', '.m4a', '.ogg', '.oga', '.opus'];
const PLAYLIST_EXT = ['.m3u', '.m3u8', '.pls'];

function fileType(name, isDir) {
  if (isDir) return 'folder';
  const ext = path.extname(name).toLowerCase();
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (AUDIO_EXT.includes(ext)) return 'audio';
  if (PLAYLIST_EXT.includes(ext)) return 'playlist';
  return 'other';
}
function sortItems(items) {
  return items.sort((a, b) => {
    if (a.type === 'folder' && b.type !== 'folder') return -1;
    if (a.type !== 'folder' && b.type === 'folder') return 1;
    return a.name.localeCompare(b.name, 'tr', { numeric: true });
  });
}
function safeName(n) { return String(n).replace(/[\/\\\0]/g, '∕').replace(/^\.+$/, '_'); }
function newId(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }

// Range başlığı -> { start, end } (dosya boyutu bilinirken)
function parseRange(range, size) {
  if (!range || !/^bytes=\d*-\d*$/.test(range.trim()) || range.trim() === 'bytes=-') return null;
  const [a, b] = range.trim().slice(6).split('-');
  let start, end;
  if (a === '') { start = Math.max(0, size - parseInt(b, 10)); end = size - 1; }
  else { start = parseInt(a, 10); end = b ? Math.min(parseInt(b, 10), size - 1) : size - 1; }
  if (start >= size || start > end) return { bad: true };
  return { start, end };
}

module.exports = function setupSources(app, ctx) {
  const { DATA_DIR, safeResolve, mime, isBox, mediaRoots } = ctx;
  const SOURCES_FILE = path.join(DATA_DIR, 'sources.json');
  let sources = [];
  try { sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf-8')) || []; } catch { sources = []; }
  function saveSources() {
    // Elektrik kesintisine dayanıklı: geçici dosya + fsync + ad değiştirme
    const tmp = SOURCES_FILE + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, JSON.stringify(sources, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, SOURCES_FILE);
  }
  function publicSource(s) {
    const o = { id: s.id, type: s.type, name: s.name };
    if (s.type === 'tp') { o.url = s.url; o.cfClientId = s.cfClientId || ''; o.hasCfSecret = !!s.cfClientSecret; }
    if (s.type === 'smb') { o.host = s.host; o.share = s.share; o.username = s.username || ''; o.domain = s.domain || ''; o.hasPassword = !!s.password; }
    if (s.type === 'zima') { o.url = s.url; o.username = s.username || ''; o.hasPassword = !!s.password; }
    if (s.type === 'jf') { o.url = s.url; o.username = s.username || ''; o.hasPassword = !!s.password; }
    if (s.type === 'dav') { o.url = s.url || ''; o.found = s.found || ''; }
    if (s.type === 'gdrive') { o.clientEmail = (s.key && s.key.client_email) || ''; o.folders = s.folders || []; }
    return o;
  }
  const isRemote = p => String(p || '').startsWith('@');
  function splitRemote(p) {
    const parts = String(p).split('/').filter(Boolean);
    const id = parts[0].slice(1);
    // Kutunun uzaktan erişim bağlantısının sunucusu (dedplay): yalnızca dosya göndermek için (şifre: tünel şifresi)
    if (id === 'tunnel' && ctx.tunnelTarget && ctx.tunnelTarget()) return { src: ctx.tunnelTarget(), rel: parts.slice(1) };
    const src = sources.find(s => s.id === id);
    if (!src) throw new Error('Kaynak bulunamadı');
    return { src, rel: parts.slice(1) };
  }

  // ---------- dedplay / başka bir Tesla Player sunucusu (HTTP) ----------
  function tpBase(src) { return String(src.url || '').replace(/\/+$/, ''); }
  // Cloudflare Access ile korunan sunucu: hizmet belirteci (Client ID + Secret) başlıkları
  function tpHeaders(src, extra) {
    const h = Object.assign({}, extra || {});
    if (src.cfClientId && src.cfClientSecret) {
      h['CF-Access-Client-Id'] = src.cfClientId;
      h['CF-Access-Client-Secret'] = src.cfClientSecret;
    }
    return h;
  }
  // Yönlendirmeyi kendimiz izleriz: Cloudflare giriş sayfasına gidiyorsa izlemeden "korumalı" deriz
  async function tpFetch(src, url, extra) {
    let r = await fetch(url, { headers: tpHeaders(src, extra), redirect: 'manual' });
    for (let i = 0; i < 3 && r.status >= 300 && r.status < 400; i++) {
      const loc = r.headers.get('location') || '';
      if (!loc || /cloudflareaccess\.com/i.test(loc)) break;
      r = await fetch(new URL(loc, url).toString(), { headers: tpHeaders(src, extra), redirect: 'manual' });
    }
    return r;
  }
  function tpAccessBlocked(r) {
    return /cloudflareaccess\.com/i.test(r.url || '') || r.status === 401 || r.status === 403
      || /cloudflareaccess\.com/i.test(r.headers.get('location') || '');
  }
  async function tpList(src, rel) {
    const r = await tpFetch(src, tpBase(src) + '/api/files?path=' + encodeURIComponent(rel.join('/')));
    const ct = r.headers.get('content-type') || '';
    if (tpAccessBlocked(r)) {
      throw new Error(src.cfClientId
        ? 'Cloudflare Access belirteci kabul etmedi: Client ID/Secret doğru mu, uygulamanın kuralında "Service Auth" var mı?'
        : 'Bu adres Cloudflare Access ile korunuyor: kaynağa Cloudflare hizmet belirteci (Client ID + Secret) girin');
    }
    if (!ct.includes('json')) throw new Error(`Sunucu beklenmeyen cevap verdi (${r.status}). Bu adreste Tesla Player mı çalışıyor?`);
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    return (j.items || []).filter(i => !String(i.path || '').startsWith('@'))
      .map(i => ({ name: i.name, type: i.type === 'folder' ? 'folder' : fileType(i.name, false), rel: String(i.path).split('/').filter(Boolean) }));
  }
  // Ham dosya (kopyalamak için; uzak sunucuda dönüştürme olmasın)
  function tpRawUrl(src, rel) { return tpBase(src) + '/api/raw?path=' + encodeURIComponent(rel.join('/')); }
  function tpPlayUrl(src, rel) { return tpBase(src) + '/stream?path=' + encodeURIComponent(rel.join('/')); }

  // ---------- SMB ağ paylaşımı ----------
  let SMB2 = null;
  const smbClients = new Map();
  function smbClient(src) {
    if (!SMB2) {
      // Güncel Samba/Windows için NTLMv2 girişi (paketin eski NTLMv1'i yerine)
      require('./smb-ntlmv2.js').install();
      SMB2 = require('@marsaud/smb2');
    }
    let c = smbClients.get(src.id);
    if (!c) {
      // "192.168.1.10" ya da "192.168.1.10:4445" (standart dışı port)
      const [host, port] = String(src.host).split(':');
      c = new SMB2({
        share: `\\\\${host}\\${src.share}`,
        port: port ? Number(port) : 445,
        domain: src.domain || 'WORKGROUP',
        username: src.username || 'guest',
        password: src.password || '',
        autoCloseTimeout: 30000
      });
      smbClients.set(src.id, c);
    }
    return c;
  }
  function smbPath(rel) { return rel.join('\\'); }
  function smbList(src, rel) {
    return new Promise((resolve, reject) => {
      // Bazı sunucular klasörü kapatırken hata bildirip ardından listeyi yine veriyor (geri çağırma iki kez
      // gelebiliyor): ilk başarılı listeyi al, hatayı ancak kısa süre başarı gelmezse ver
      let settled = false, errTimer = null;
      smbClient(src).readdir(smbPath(rel), { stats: true }, (err, list) => {
        if (settled) return;
        if (err) {
          if (errTimer) return;
          errTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            smbClients.delete(src.id);
            reject(new Error('Ağ paylaşımı: ' + (err.code || err.message)));
          }, 1500);
          return;
        }
        settled = true;
        clearTimeout(errTimer);
        resolve(list.filter(e => !e.name.startsWith('.') && e.name !== '.' && e.name !== '..')
          .map(e => ({ name: e.name, type: fileType(e.name, e.isDirectory()), rel: rel.concat(e.name), size: e.size })));
      });
    });
  }
  function smbOpen(src, rel, start, end) {
    return new Promise((resolve, reject) => {
      const opts = {};
      if (start != null) opts.start = start;
      if (end != null) opts.end = end;
      smbClient(src).createReadStream(smbPath(rel), opts, (err, stream) => {
        if (err) { smbClients.delete(src.id); return reject(new Error('Ağ paylaşımı: ' + (err.code || err.message))); }
        resolve(stream);
      });
    });
  }
  function smbSize(src, rel) {
    return new Promise((resolve, reject) => {
      smbClient(src).getSize(smbPath(rel), (err, size) => err ? reject(new Error('Ağ paylaşımı: ' + (err.code || err.message))) : resolve(Number(size)));
    });
  }

  // ---------- SMB'ye yazma (Dosyalar sayfası: kutudan / bilgisayardan ağ paylaşımına gönderme) ----------
  const smbErr = err => new Error('Ağ paylaşımı: ' + (err.code || err.message));
  const smbCall = (src, fn, ...args) => new Promise((resolve, reject) =>
    smbClient(src)[fn](...args, (err, r) => (err ? reject(smbErr(err)) : resolve(r))));
  async function smbMkdirP(src, rel) {
    for (let i = 1; i <= rel.length; i++) {
      const p = smbPath(rel.slice(0, i));
      if (await smbCall(src, 'exists', p).catch(() => false)) continue;
      try { await smbCall(src, 'mkdir', p); }
      catch (e) { if (!(await smbCall(src, 'exists', p).catch(() => false))) throw e; }
    }
  }
  function smbWriteStream(src, rel) {
    return new Promise((resolve, reject) =>
      smbClient(src).createWriteStream(smbPath(rel), { flags: 'w' }, (err, ws) => (err ? reject(smbErr(err)) : resolve(ws))));
  }
  async function smbRemove(src, rel, isDir) {
    if (!isDir) return smbCall(src, 'unlink', smbPath(rel));
    for (const it of await smbList(src, rel)) await smbRemove(src, it.rel, it.type === 'folder');
    await smbCall(src, 'rmdir', smbPath(rel));
  }
  // Yazılabilir mi: kutunun kendi depolaması ve SMB ağ paylaşımları (diğer kaynaklar yalnızca okunur)
  function isWritable(p) {
    if (!isRemote(p)) return true;
    try { return splitRemote(p).src.type === 'smb'; } catch { return false; }
  }
  async function copyToSmb(job, srcPath, dsrc, drel, name) {
    job.current = name;
    const { stream } = await openAnyFile(srcPath);
    const ws = await smbWriteStream(dsrc, drel.concat(safeName(name)));
    await new Promise((resolve, reject) => {
      job.abort = () => { stream.destroy(); ws.destroy(); reject(new Error('İptal edildi')); };
      let last = Date.now(), lastBytes = job.done;
      stream.on('data', chunk => {
        job.done += chunk.length;
        const now = Date.now();
        if (now - last > 1000) { job.speed = Math.round((job.done - lastBytes) * 1000 / (now - last)); last = now; lastBytes = job.done; }
      });
      stream.on('error', e => { ws.destroy(); reject(e); });
      ws.on('error', e => reject(smbErr(e)));
      ws.on('finish', resolve);
      stream.pipe(ws);
    });
    job.abort = null;
    job.filesDone++;
  }

  // Kutudaki dosyayı bir Tesla Player sunucusuna (dedplay) gönder: Cloudflare istek başına ~100 MB'tan büyüğünü
  // kabul etmiyor, bu yüzden 16 MB'lık parçalar halinde PUT /api/files/upload-chunk (sunucu .upload dosyasına ekler).
  const TP_CHUNK = 16 * 1024 * 1024;
  async function copyToTp(job, srcPath, dsrc, drel, name) {
    if (isRemote(srcPath)) throw new Error('Sunucuya yalnızca kutudaki dosyalar gönderilebilir');
    job.current = name;
    const file = safeResolve(srcPath);
    const size = (await fs.promises.stat(file)).size;
    if (!job.total) job.total = size;
    const fh = await fs.promises.open(file, 'r');
    let aborted = false;
    job.abort = () => { aborted = true; };
    try {
      let off = 0, last = Date.now(), lastBytes = job.done;
      const buf = Buffer.alloc(Math.min(TP_CHUNK, Math.max(1, size)));
      do {
        if (aborted || job.status === 'cancelled') throw new Error('İptal edildi');
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - off), off);
        const isLast = off + bytesRead >= size;
        const q = new URLSearchParams({ path: drel.join('/'), name: safeName(name), offset: String(off), done: isLast ? '1' : '0' });
        let ok = false, err = null;
        for (let tries = 0; tries < 4 && !ok; tries++) {
          if (tries) await new Promise(r => setTimeout(r, 3000 * tries));
          try {
            const r = await fetch(tpBase(dsrc) + (dsrc.boxKey ? '/api/box-tunnel/upload?' : '/api/files/upload-chunk?') + q, {
              method: 'PUT', redirect: 'manual', body: buf.subarray(0, bytesRead),
              headers: dsrc.boxKey ? { 'Content-Type': 'application/octet-stream', 'x-tp-key': dsrc.boxKey }
                : tpHeaders(dsrc, { 'Content-Type': 'application/octet-stream' })
            });
            if (tpAccessBlocked(r)) throw new Error('Cloudflare Access belirteci kabul etmedi');
            const t = await r.text();
            let j = {}; try { j = JSON.parse(t); } catch { throw new Error('Sunucu: HTTP ' + r.status + (r.status === 404 ? ' (dedplay sunucusu güncel değil)' : '')); }
            if (r.status === 409 && typeof j.size === 'number') { err = new Error('Sunucudaki parça uyuşmadı'); break; }
            if (!r.ok || j.error) throw new Error(j.error || ('Sunucu: HTTP ' + r.status));
            ok = true;
          } catch (e) { err = e; }
        }
        if (!ok) throw err || new Error('Gönderilemedi');
        off += bytesRead; job.done += bytesRead;
        const now = Date.now();
        if (now - last > 1000) { job.speed = Math.round((job.done - lastBytes) * 1000 / (now - last)); last = now; lastBytes = job.done; }
      } while (off < size);
    } finally { await fh.close(); job.abort = null; }
    job.filesDone++;
  }
  // Önce kutunun uzaktan erişim sunucusu (ayar gerekmez), yoksa eklenmiş Tesla Player sunucusu kaynakları
  ctx.uploadTargets = () => (ctx.tunnelTarget && ctx.tunnelTarget() ? [{ id: 'tunnel', name: 'dedplay' }] : [])
    .concat(sources.filter(s => s.type === 'tp').map(s => ({ id: s.id, name: s.name })));

  // ---------- Google Drive (hizmet hesabı) ----------
  const GD_FOLDER = 'application/vnd.google-apps.folder';
  const gdTokens = new Map();
  async function gdToken(src) {
    const t = gdTokens.get(src.id);
    if (t && t.exp > Date.now() + 60000) return t.token;
    const key = src.key || {};
    if (!key.client_email || !key.private_key) throw new Error('Drive anahtarı eksik');
    const now = Math.floor(Date.now() / 1000);
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
      iss: key.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
    });
    let sig;
    try { sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url'); }
    catch { throw new Error('Drive anahtarı geçersiz (private_key okunamadı): Google Cloud\'dan indirilen JSON dosyasının tamamını yükleyin'); }
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('Drive girişi olmadı: ' + (j.error_description || j.error || r.status));
    gdTokens.set(src.id, { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
    return j.access_token;
  }
  async function gdApi(src, url) {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + await gdToken(src) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Drive: ' + ((j.error && j.error.message) || r.status));
    return j;
  }
  async function gdChildren(src, q) {
    const out = [];
    let pageToken = '';
    do {
      const u = new URL('https://www.googleapis.com/drive/v3/files');
      u.searchParams.set('q', q + ' and trashed = false');
      u.searchParams.set('fields', 'nextPageToken, files(id, name, mimeType, size)');
      u.searchParams.set('pageSize', '1000');
      u.searchParams.set('supportsAllDrives', 'true');
      u.searchParams.set('includeItemsFromAllDrives', 'true');
      if (pageToken) u.searchParams.set('pageToken', pageToken);
      const j = await gdApi(src, u.toString());
      out.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    // Google Dokümanlar/E-Tablolar gibi dosyalar indirilemez: yalnızca klasörler ve gerçek dosyalar
    return out.filter(f => f.mimeType === GD_FOLDER || !f.mimeType.startsWith('application/vnd.google-apps'));
  }
  // Drive'da kök: ayarlarda verilen klasör bağlantıları, yoksa hizmet hesabıyla paylaşılanlar
  async function gdRoot(src) {
    const ids = (src.folders || []).map(f => f.id).filter(Boolean);
    if (ids.length) {
      const out = [];
      for (const id of ids) {
        try {
          const f = await gdApi(src, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,size&supportsAllDrives=true`);
          out.push(f);
        } catch (e) { out.push({ id, name: '⚠ ' + e.message, mimeType: 'error' }); }
      }
      return out;
    }
    return gdChildren(src, 'sharedWithMe');
  }
  // Ad yolunu Drive kimliğine çevir (klasör listeleri 2 dk saklanır)
  const gdCache = new Map();
  async function gdListCached(src, parentKey, loader) {
    const k = src.id + '|' + parentKey;
    const hit = gdCache.get(k);
    if (hit && Date.now() - hit.at < 120000) return hit.list;
    const list = await loader();
    gdCache.set(k, { list, at: Date.now() });
    return list;
  }
  async function gdResolve(src, rel) {
    let list = await gdListCached(src, '', () => gdRoot(src));
    let node = null;
    for (let i = 0; i < rel.length; i++) {
      node = list.find(f => safeName(f.name) === rel[i]);
      if (!node) throw new Error('Drive: bulunamadı: ' + rel.slice(0, i + 1).join('/'));
      if (i < rel.length - 1) {
        if (node.mimeType !== GD_FOLDER) throw new Error('Drive: klasör değil');
        const id = node.id;
        list = await gdListCached(src, id, () => gdChildren(src, `'${id}' in parents`));
      }
    }
    return node; // null = kök
  }
  async function gdList(src, rel) {
    let list;
    if (!rel.length) list = await gdListCached(src, '', () => gdRoot(src));
    else {
      const node = await gdResolve(src, rel);
      if (node.mimeType !== GD_FOLDER) throw new Error('Drive: klasör değil');
      list = await gdListCached(src, node.id, () => gdChildren(src, `'${node.id}' in parents`));
    }
    return list.map(f => ({
      name: safeName(f.name), type: f.mimeType === GD_FOLDER ? 'folder' : f.mimeType === 'error' ? 'other' : fileType(f.name, false),
      rel: rel.concat(safeName(f.name)), size: f.size ? Number(f.size) : undefined
    }));
  }
  async function gdFetchFile(src, rel, range) {
    const node = await gdResolve(src, rel);
    if (!node || node.mimeType === GD_FOLDER) throw new Error('Drive: dosya değil');
    const headers = { Authorization: 'Bearer ' + await gdToken(src) };
    if (range) headers.Range = range;
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(node.id)}?alt=media&supportsAllDrives=true`, { headers });
    if (!r.ok && r.status !== 206) throw new Error('Drive indirme: ' + r.status);
    return { res: r, size: node.size ? Number(node.size) : null };
  }
  function gdFolderId(link) {
    const s = String(link || '').trim();
    const m = s.match(/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/) || s.match(/^([\w-]{10,})$/);
    return m ? m[1] : '';
  }

  // ---------- ZimaOS sunucusu (kendi kullanıcı adı + şifresiyle; internet üzerinden) ----------
  // ZimaOS'un Dosyalar uygulamasının kullandığı yollar: /v1/users/login, /v2/local_storage/storages,
  // /v2_1/files/file?path=..., /v3/file?token=..&files=[..]&action=download
  const zimaTokens = new Map();
  const zimaStorages = new Map();
  function zimaBase(src) { return String(src.url || '').replace(/\/+$/, ''); }
  function findToken(o, depth) {
    if (!o || typeof o !== 'object' || (depth || 0) > 4) return '';
    if (typeof o.access_token === 'string') return o.access_token;
    for (const k of Object.keys(o)) { const t = findToken(o[k], (depth || 0) + 1); if (t) return t; }
    return '';
  }
  async function zimaLogin(src, force) {
    const t = zimaTokens.get(src.id);
    if (t && !force && t.at > Date.now() - 30 * 60 * 1000) return t.token;
    const r = await fetch(zimaBase(src) + '/v1/users/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: src.username || '', password: src.password || '' })
    });
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('json')) throw new Error(`ZimaOS cevap vermedi (${r.status}). Adres doğru mu (ör. https://z.dedplay.nl)?`);
    const j = await r.json().catch(() => ({}));
    const token = findToken(j);
    if (!r.ok || !token) throw new Error('ZimaOS girişi olmadı: ' + (j.message || 'kullanıcı adı veya şifre yanlış'));
    zimaTokens.set(src.id, { token, at: Date.now() });
    return token;
  }
  async function zimaGet(src, pathQs) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await zimaLogin(src, attempt > 0);
      const sep = pathQs.includes('?') ? '&' : '?';
      const r = await fetch(zimaBase(src) + pathQs + sep + 'token=' + encodeURIComponent(token), { headers: { Authorization: token } });
      if (r.status === 401 && attempt === 0) continue; // oturum düşmüş: yeniden giriş
      const j = await r.json().catch(() => null);
      if (!r.ok || j == null) throw new Error('ZimaOS: ' + ((j && j.message) || r.status));
      return j;
    }
  }
  // Kökte ZimaOS'un depolamaları (ZimaOS-HD, USB diskler): ad -> /media/... yolu
  async function zimaRoots(src) {
    const list = await zimaGet(src, '/v2/local_storage/storages');
    const arr = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : []);
    const m = new Map();
    arr.forEach(x => { if (x && x.path) m.set(safeName(x.name || path.posix.basename(x.path)), x.path); });
    zimaStorages.set(src.id, m);
    return m;
  }
  async function zimaAbs(src, rel) {
    let m = zimaStorages.get(src.id);
    if (!m || !m.has(rel[0])) m = await zimaRoots(src);
    const base = m.get(rel[0]);
    if (!base) throw new Error('ZimaOS: depolama bulunamadı: ' + rel[0]);
    return path.posix.join(base, ...rel.slice(1));
  }
  async function zimaList(src, rel) {
    if (!rel.length) {
      const m = await zimaRoots(src);
      return [...m.keys()].map(n => ({ name: n, type: 'folder', rel: [n] }));
    }
    const abs = await zimaAbs(src, rel);
    const j = await zimaGet(src, '/v2_1/files/file?path=' + encodeURIComponent(abs) + '&index=1&size=10000&sort=name&direction=asc');
    const content = (j && (j.content || (j.data && j.data.content))) || [];
    return content.filter(f => f && f.name && !String(f.name).startsWith('.')).map(f => ({
      name: safeName(f.name), type: fileType(f.name, !!f.is_dir), rel: rel.concat(safeName(f.name)),
      size: f.is_dir ? undefined : Number(f.size) || undefined
    }));
  }
  async function zimaFetchFile(src, rel, range) {
    const abs = await zimaAbs(src, rel);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await zimaLogin(src, attempt > 0);
      const u = zimaBase(src) + '/v3/file?token=' + encodeURIComponent(token) + '&files=' + encodeURIComponent(JSON.stringify([abs])) + '&action=download';
      const headers = { Authorization: token };
      if (range) headers.Range = range;
      const r = await fetch(u, { headers });
      if (r.status === 401 && attempt === 0) { try { await r.body.cancel(); } catch {} continue; }
      if (!r.ok && r.status !== 206) throw new Error('ZimaOS indirme: ' + r.status);
      return r;
    }
  }

  // ---------- Jellyfin (kullanıcı adı + şifre; kütüphaneler klasör gibi gezilir) ----------
  // Yollar adlarla: her listelemede ad -> öğe kimliği eşlemesi önbelleğe alınır; önbellekte yoksa
  // kökten yeniden gezilir. İndirme: /Items/{id}/Download (kullanıcıda "İçerik indirme" izni gerekir).
  const jfAuth = new Map();      // id -> { token, userId, at }
  const jfCache = new Map();     // id|parentId -> { at, items:[{name, id, isDir, size}] }
  function jfBase(src) { return String(src.url || '').replace(/\/+$/, ''); }
  function jfHeader(token) {
    return 'MediaBrowser Client="Tesla Player Box", Device="Tesla Player Box", DeviceId="teslaplayerbox", Version="1.0"' +
      (token ? ', Token="' + token + '"' : '');
  }
  async function jfLogin(src, force) {
    const a = jfAuth.get(src.id);
    if (a && !force) return a;
    const r = await fetch(jfBase(src) + '/Users/AuthenticateByName', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: jfHeader(), 'X-Emby-Authorization': jfHeader() },
      body: JSON.stringify({ Username: src.username || '', Pw: src.password || '' })
    });
    const ct = r.headers.get('content-type') || '';
    if (r.status === 401) throw new Error('Jellyfin girişi olmadı: kullanıcı adı veya şifre yanlış');
    if (!ct.includes('json')) throw new Error(`Jellyfin cevap vermedi (${r.status}). Adres doğru mu (ör. https://jellyfin.dedplay.nl)?`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.AccessToken || !j.User) throw new Error('Jellyfin girişi olmadı (' + r.status + ')');
    const out = { token: j.AccessToken, userId: j.User.Id, canDownload: !(j.User.Policy && j.User.Policy.EnableContentDownloading === false), at: Date.now() };
    jfAuth.set(src.id, out);
    return out;
  }
  async function jfReq(src, pathQs, extra) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const a = await jfLogin(src, attempt > 0);
      const u = jfBase(src) + pathQs.replace('{uid}', encodeURIComponent(a.userId));
      const r = await fetch(u, { headers: { Authorization: jfHeader(a.token), 'X-Emby-Token': a.token, ...(extra || {}) } });
      if (r.status === 401 && attempt === 0) { try { await r.body.cancel(); } catch {} continue; }
      return { r, a };
    }
  }
  async function jfChildren(src, parentId) {
    const key = src.id + '|' + (parentId || '');
    const c = jfCache.get(key);
    if (c && c.at > Date.now() - 5 * 60 * 1000) return c.items;
    const q = parentId
      ? '/Users/{uid}/Items?ParentId=' + encodeURIComponent(parentId) + '&SortBy=SortName&SortOrder=Ascending&Fields=Path,MediaSources&EnableImages=false&EnableUserData=false'
      : '/Users/{uid}/Views';
    const { r } = await jfReq(src, q);
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error('Jellyfin: ' + r.status);
    const used = new Map();
    const items = (j.Items || []).filter(x => x && x.Id).map(x => {
      const isDir = !parentId || !!x.IsFolder;
      let name = String(x.Name || x.Id);
      let size;
      if (!isDir) {
        const ms = Array.isArray(x.MediaSources) && x.MediaSources[0];
        const fromPath = x.Path ? String(x.Path).split(/[\\/]/).pop() : '';
        if (fromPath && path.extname(fromPath)) name = fromPath;
        else if (x.Container || (ms && ms.Container)) name += '.' + String(x.Container || ms.Container).split(',')[0];
        size = (ms && Number(ms.Size)) || undefined;
      }
      name = safeName(name);
      // Aynı adlı iki öğe: ikincisine (2) ekle
      const n = used.get(name) || 0;
      used.set(name, n + 1);
      if (n) { const ext = isDir ? '' : path.extname(name); name = name.slice(0, name.length - ext.length) + ` (${n + 1})` + ext; }
      return { name, id: x.Id, isDir, size };
    });
    jfCache.set(key, { at: Date.now(), items });
    return items;
  }
  async function jfResolve(src, rel) {
    let parent = '', item = null;
    for (const seg of rel) {
      let kids = await jfChildren(src, parent);
      item = kids.find(k => k.name === seg);
      if (!item) { jfCache.delete(src.id + '|' + parent); kids = await jfChildren(src, parent); item = kids.find(k => k.name === seg); }
      if (!item) throw new Error('Jellyfin: bulunamadı: ' + seg);
      parent = item.id;
    }
    return item;
  }
  async function jfList(src, rel) {
    const parentId = rel.length ? (await jfResolve(src, rel)).id : '';
    const kids = await jfChildren(src, parentId);
    return kids.map(k => ({ name: k.name, type: k.isDir ? 'folder' : fileType(k.name, false), rel: rel.concat(k.name), size: k.size }));
  }
  async function jfFetchFile(src, rel, range) {
    const it = await jfResolve(src, rel);
    if (it.isDir) throw new Error('Jellyfin: klasör indirilemez');
    const { r } = await jfReq(src, '/Items/' + encodeURIComponent(it.id) + '/Download', range ? { Range: range } : {});
    if (r.status === 403) { try { await r.body.cancel(); } catch {} throw new Error('Jellyfin indirmeye izin vermiyor: Yönetim Paneli → Kullanıcılar → kullanıcın → "İçerik indirmeye izin ver" işaretleyin'); }
    if (!r.ok && r.status !== 206) { try { await r.body.cancel(); } catch {} throw new Error('Jellyfin indirme: ' + r.status); }
    return r;
  }

  // ---------- weZee Disk (Wi-Fi disk; WebDAV, yalnızca okunur) ----------
  // Storex weZee'nin SMB'si yalnızca SMB1 (kutu da Mac de bağlanamıyor); dosyaları şifresiz http://<ip>/data/ altında
  // WebDAV ile veriyor (lighttpd 1.4.28: PROPFIND ve Range var). Disk kutunun hotspot'una bağlanır, adresi her seferinde
  // değişebilir: adres yazılmadıysa ya da cevap vermiyorsa kutunun yerel ağlarında aranır.
  // Yollar /data/UsbDisk1/Volume1/ altından başlar (tek bölüm varsa bu iki seviye gösterilmez).
  const DAV_PORT = Number(process.env.DAV_SCAN_PORT) || 80;
  const DAV_HIDE = /^(\.|System Volume Information$|\$RECYCLE\.BIN$|lost\+found$|RECYCLER$)/i;
  const davState = new Map();   // id -> { base, root, rootAt, failAt, finding }
  const davCache = new Map();   // id|yol -> { at, items }
  function davSt(src) { let s = davState.get(src.id); if (!s) davState.set(src.id, s = { base: src.url || src.found || '' }); return s; }
  function davReset(id) { davState.delete(id); for (const k of [...davCache.keys()]) if (k.startsWith(id + '|')) davCache.delete(k); }
  // İstek: başlıklar gelince döner; veri DAV_IDLE boyunca hiç akmazsa kesilir
  function davReq(base, method, segs, headers, ms, dir) {
    return new Promise((resolve, reject) => {
      const u = new URL(base);
      const p = u.pathname.replace(/\/*$/, '/') + segs.map(encodeURIComponent).join('/') + (dir && segs.length ? '/' : '');
      const r = http.request({ host: u.hostname, port: u.port || 80, method, path: p, headers: headers || {}, agent: false });
      const t = setTimeout(() => r.destroy(new Error('cevap vermiyor')), ms || 8000);
      r.on('response', up => { clearTimeout(t); r.setTimeout(30000, () => r.destroy(new Error('veri gelmiyor'))); resolve(up); });
      r.on('error', e => { clearTimeout(t); e.net = true; reject(e); });
      r.end();
    });
  }
  function davText(up) {
    return new Promise((resolve, reject) => {
      const b = []; let n = 0;
      up.on('data', d => { n += d.length; if (n > 16e6) up.destroy(new Error('liste çok büyük')); else b.push(d); });
      up.on('end', () => resolve(Buffer.concat(b).toString('utf8')));
      up.on('error', reject);
      up.on('aborted', () => reject(Object.assign(new Error('bağlantı koptu'), { net: true })));
    });
  }
  const davUnxml = s => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
    const c = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
    return c || String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
  const davDec = s => { try { return decodeURIComponent(s); } catch { return s; } };
  async function davPropfind(base, segs, ms) {
    const up = await davReq(base, 'PROPFIND', segs, { Depth: '1', 'Content-Length': '0' }, ms, true);
    if (up.statusCode !== 207) { up.resume(); throw new Error(up.statusCode === 404 ? 'Klasör bulunamadı' : 'HTTP ' + up.statusCode); }
    const xml = await davText(up);
    const self = (new URL(base).pathname + '/' + segs.join('/')).split('/').filter(Boolean).map(davDec);
    const out = [];
    for (const b of xml.split(/<(?:\w+:)?response[\s>]/i).slice(1)) {
      const h = b.match(/<(?:\w+:)?href[^>]*>([^<]*)</i);
      if (!h) continue;
      const parts = davUnxml(h[1]).trim().replace(/^https?:\/\/[^/]+/i, '').split('/').filter(Boolean).map(davDec);
      if (parts.length !== self.length + 1) continue;          // klasörün kendisi
      const name = parts[parts.length - 1];
      const isDir = /<(?:\w+:)?collection\b/i.test(b);
      const n = b.match(/<(?:\w+:)?getcontentlength[^>]*>\s*(\d+)/i);
      if (!DAV_HIDE.test(name)) out.push({ name, isDir, size: isDir || !n ? undefined : Number(n[1]) });
    }
    return out;
  }
  // Yerel ağlarda ara: önce kapı 80 açık mı (hızlı), sonra /data/ WebDAV cevabı veriyor mu
  async function davScan() {
    const nets = [];
    for (const [name, list] of Object.entries(require('os').networkInterfaces())) {
      if (/^(lo|rmnet|ccmni|v4-|clat|tun|dummy|docker|veth)/i.test(name)) continue;
      for (const a of list || []) {
        if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || !/^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address)) continue;
        const n = a.address.split('.').slice(0, 3).join('.');
        if (!nets.some(x => x.n === n)) nets.push({ n, me: a.address, hot: /^(ap|swlan|softap|wlan1)/i.test(name) || /^192\.168\.43\./.test(a.address) });
      }
    }
    nets.sort((a, b) => b.hot - a.hot);
    const isOpen = ip => new Promise(resolve => {
      const s = require('net').connect({ host: ip, port: DAV_PORT });
      const fin = v => { clearTimeout(t); s.destroy(); resolve(v); };
      const t = setTimeout(() => fin(false), 1500);
      s.on('connect', () => fin(true)); s.on('error', () => fin(false));
    });
    for (const { n, me } of nets) {
      const ips = Array.from({ length: 254 }, (_, i) => n + '.' + (i + 1)).filter(ip => ip !== me);
      const open = [];
      await Promise.all(Array.from({ length: 64 }, async () => { while (ips.length) { const ip = ips.shift(); if (await isOpen(ip)) open.push(ip); } }));
      for (const ip of open) {
        const base = `http://${ip}${DAV_PORT === 80 ? '' : ':' + DAV_PORT}/data/`;
        try { await davPropfind(base, [], 5000); return base; } catch {}
      }
    }
    return '';
  }
  const DAV_LOST = 'weZee Disk bulunamadı: disk açık ve kutunun hotspot\'una bağlı mı?';
  async function davFind(src) {
    const st = davSt(src);
    if (st.finding) return st.finding;
    if (!isBox || Date.now() - (st.failAt || 0) < 10000) throw new Error(DAV_LOST);
    st.finding = davScan().then(base => {
      if (!base) { st.failAt = Date.now(); throw new Error(DAV_LOST); }
      st.base = base; st.failAt = 0; st.root = null;
      if (src.found !== base && sources.includes(src)) { src.found = base; try { saveSources(); } catch {} }
      return base;
    }).finally(() => { st.finding = null; });
    return st.finding;
  }
  // Diske ulaşılamazsa bir kez yeniden arayıp tekrar dener
  async function davTry(src, fn) {
    const st = davSt(src);
    if (st.base) {
      try { return await fn(st); }
      catch (e) { if (!e.net) throw e; }
    }
    await davFind(src);
    return fn(st);
  }
  // Tek USB disk / tek bölüm: UsbDisk1/Volume1 seviyelerini atla
  async function davRoot(st) {
    if (st.root && Date.now() - st.rootAt < 60000) return st.root;
    const root = [];
    for (const re of [/^UsbDisk\d+$/i, /^Volume\d+$/i]) {
      const l = await davPropfind(st.base, root);
      if (l.length !== 1 || !l[0].isDir || !re.test(l[0].name)) break;
      root.push(l[0].name);
    }
    if (root.length) { st.root = root; st.rootAt = Date.now(); }
    return root;
  }
  async function davChildren(src, rel, maxAge) {
    const key = src.id + '|' + rel.join('/');
    const c = davCache.get(key);
    if (c && Date.now() - c.at < (maxAge || 0)) return c.items;
    let items;
    try { items = await davTry(src, async st => davPropfind(st.base, (await davRoot(st)).concat(rel))); }
    catch (e) { throw e.net ? new Error('weZee Disk: ' + e.message) : e; }
    davCache.set(key, { at: Date.now(), items });
    if (davCache.size > 1000) davCache.delete(davCache.keys().next().value);
    return items;
  }
  async function davList(src, rel) {
    return (await davChildren(src, rel)).map(e => ({ name: e.name, type: fileType(e.name, e.isDir), rel: rel.concat(e.name), size: e.size }));
  }
  async function davOpen(src, rel, range) {
    const up = await davTry(src, async st => davReq(st.base, 'GET', (await davRoot(st)).concat(rel), range ? { Range: range } : {}, 15000));
    if (![200, 206, 416].includes(up.statusCode)) { up.resume(); throw new Error('weZee Disk: ' + (up.statusCode === 404 ? 'dosya bulunamadı' : 'HTTP ' + up.statusCode)); }
    return up;
  }
  // Kapaklar için: klasör içeriği (5 dk bellekte) ve küçük dosyayı okuma. Yalnızca weZee kaynaklarında.
  ctx.isDav = p => { try { return isRemote(p) && splitRemote(p).src.type === 'dav'; } catch { return false; } };
  ctx.davDir = p => { const { src, rel } = splitRemote(p); return davChildren(src, rel, 5 * 60000); };
  ctx.davRead = async (p, max) => {
    const { src, rel } = splitRemote(p);
    const up = await davOpen(src, rel);
    return new Promise((resolve, reject) => {
      const b = []; let n = 0;
      up.on('data', d => { n += d.length; if (n > max) { up.destroy(); reject(new Error('büyük')); } else b.push(d); });
      up.on('end', () => resolve(Buffer.concat(b)));
      up.on('error', reject); up.on('aborted', () => reject(new Error('koptu')));
    });
  };

  // ---------- Ortak: listeleme ve okuma ----------
  async function listRemote(p) {
    const { src, rel } = splitRemote(p);
    let items;
    if (src.type === 'tp') items = await tpList(src, rel);
    else if (src.type === 'smb') items = await smbList(src, rel);
    else if (src.type === 'gdrive') items = await gdList(src, rel);
    else if (src.type === 'zima') items = await zimaList(src, rel);
    else if (src.type === 'jf') items = await jfList(src, rel);
    else if (src.type === 'dav') items = await davList(src, rel);
    else throw new Error('Bilinmeyen kaynak');
    const out = items.map(i => ({ name: i.name, type: i.type, path: '@' + src.id + '/' + i.rel.join('/'), size: i.size, remote: true }));
    return sortItems(out);
  }

  // Uzak dosyayı tarayıcıya ver (Range destekli)
  async function streamRemote(p, req, res) {
    const { src, rel } = splitRemote(p);
    const name = rel[rel.length - 1] || '';
    let ctype = mime.lookup(name) || 'application/octet-stream';
    if (path.extname(name).toLowerCase() === '.mkv') ctype = 'video/webm';
    if (src.type === 'tp') {
      // Korumasız sunucu: doğrudan uzak sunucudan oynat (kutuyu yormasın; uzakta ffmpeg varsa MKV'yi o çevirir)
      if (!(src.cfClientId && src.cfClientSecret)) return res.redirect(302, tpPlayUrl(src, rel));
      // Cloudflare Access korumalı: tarayıcı giriş ekranına takılmasın, kutu belirteçle aktarır
      const up = await tpFetch(src, tpPlayUrl(src, rel), req.headers.range ? { Range: req.headers.range } : {});
      if (tpAccessBlocked(up)) throw new Error('Cloudflare Access belirteci kabul etmedi');
      const h = {};
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const v = up.headers.get(k); if (v) h[k] = v; }
      res.writeHead(up.status, h);
      if (!up.body) return res.end();
      const body = Readable.fromWeb(up.body);
      body.pipe(res);
      res.on('close', () => body.destroy());
      return;
    }
    if (src.type === 'smb') {
      const size = await smbSize(src, rel);
      const r = parseRange(req.headers.range, size);
      if (r && r.bad) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      const stream = await smbOpen(src, rel, r ? r.start : 0, r ? r.end : size - 1);
      res.writeHead(r ? 206 : 200, {
        'Content-Type': ctype, 'Accept-Ranges': 'bytes',
        'Content-Length': r ? r.end - r.start + 1 : size,
        ...(r ? { 'Content-Range': `bytes ${r.start}-${r.end}/${size}` } : {})
      });
      stream.pipe(res);
      res.on('close', () => stream.destroy());
      return;
    }
    if (src.type === 'dav') {
      const up = await davOpen(src, rel, req.headers.range);
      const h = { 'Content-Type': ctype, 'Accept-Ranges': 'bytes' };
      for (const k of ['content-length', 'content-range']) if (up.headers[k]) h[k] = up.headers[k];
      if (res.destroyed) return up.destroy();
      res.writeHead(up.statusCode, h);
      // Yarıda koparsa tarayıcı/ffmpeg kaldığı bayttan yeniden istesin: bitti gibi gösterme, bağlantıyı kes
      up.on('error', () => res.destroy());
      up.on('aborted', () => res.destroy());
      res.on('close', () => up.destroy());
      up.pipe(res);
      return;
    }
    if (src.type === 'zima' || src.type === 'jf') {
      const up = src.type === 'jf' ? await jfFetchFile(src, rel, req.headers.range) : await zimaFetchFile(src, rel, req.headers.range);
      const h = { 'Content-Type': ctype, 'Accept-Ranges': up.headers.get('accept-ranges') || 'bytes' };
      for (const k of ['content-length', 'content-range']) { const v = up.headers.get(k); if (v) h[k] = v; }
      res.writeHead(up.status, h);
      if (!up.body) return res.end();
      const body = Readable.fromWeb(up.body);
      body.pipe(res);
      res.on('close', () => body.destroy());
      return;
    }
    if (src.type === 'gdrive') {
      const { res: up } = await gdFetchFile(src, rel, req.headers.range);
      const h = { 'Content-Type': ctype, 'Accept-Ranges': 'bytes' };
      for (const k of ['content-length', 'content-range']) { const v = up.headers.get(k); if (v) h[k] = v; }
      res.writeHead(up.status, h);
      const body = Readable.fromWeb(up.body);
      body.pipe(res);
      res.on('close', () => body.destroy());
      return;
    }
    throw new Error('Bilinmeyen kaynak');
  }

  // Kopyalama için uzak dosyanın tamamını okuyan akış + boyut
  async function openRemoteFile(p) {
    const { src, rel } = splitRemote(p);
    if (src.type === 'tp') {
      const r = await tpFetch(src, tpRawUrl(src, rel));
      if (tpAccessBlocked(r)) throw new Error('Cloudflare Access belirteci kabul etmedi');
      if (r.status === 404 && (r.headers.get('content-type') || '').includes('html')) throw new Error('dedplay sunucusundaki Tesla Player güncel değil (kopyalama için güncelleyin)');
      if (!r.ok) throw new Error('Sunucu: ' + r.status);
      return { stream: Readable.fromWeb(r.body), size: Number(r.headers.get('content-length')) || null };
    }
    if (src.type === 'smb') {
      const size = await smbSize(src, rel);
      return { stream: await smbOpen(src, rel), size };
    }
    if (src.type === 'dav') {
      const up = await davOpen(src, rel);
      up.on('aborted', () => up.destroy(new Error('weZee Disk: bağlantı koptu')));
      return { stream: up, size: Number(up.headers['content-length']) || null };
    }
    if (src.type === 'zima' || src.type === 'jf') {
      const up = src.type === 'jf' ? await jfFetchFile(src, rel, null) : await zimaFetchFile(src, rel, null);
      return { stream: Readable.fromWeb(up.body), size: Number(up.headers.get('content-length')) || null };
    }
    if (src.type === 'gdrive') {
      const { res: up, size } = await gdFetchFile(src, rel, null);
      return { stream: Readable.fromWeb(up.body), size: Number(up.headers.get('content-length')) || size };
    }
    throw new Error('Bilinmeyen kaynak');
  }
  async function listAny(p) {
    if (isRemote(p)) return listRemote(p);
    const dir = safeResolve(p);
    const ents = await fs.promises.readdir(dir, { withFileTypes: true });
    return ents.filter(e => !e.name.startsWith('.')).map(e => ({
      name: e.name, type: fileType(e.name, e.isDirectory()), path: path.posix.join(p, e.name)
    }));
  }
  async function openAnyFile(p) {
    if (isRemote(p)) return openRemoteFile(p);
    const f = safeResolve(p);
    const st = await fs.promises.stat(f);
    return { stream: fs.createReadStream(f), size: st.size };
  }

  // ---------- Kopyalama işleri (sırayla, arka planda) ----------
  const jobs = [];
  // Kuyruklar: 'main' (kopyalama) ve 'up' (sunucuya gönderme; SIM'den gider, kameradan indirmeyle aynı anda çalışabilir)
  const jobRunning = {};
  function publicJob(j) {
    return { id: j.id, name: j.name, src: j.src, dest: j.dest, move: !!j.move, status: j.status, error: j.error || '', done: j.done, total: j.total,
      files: j.files, filesDone: j.filesDone, current: j.current || '', speed: j.speed || 0, startedAt: j.startedAt, endedAt: j.endedAt || 0 };
  }
  async function freeBytes(dir) {
    try { const s = await fs.promises.statfs(dir); return s.bavail * s.bsize; } catch { return null; }
  }
  async function copyOne(job, srcPath, destDir, name) {
    const destFile = path.join(destDir, safeName(name));
    const part = path.join(destDir, '.' + safeName(name) + '.part');
    job.current = name;
    const { stream, size } = await openAnyFile(srcPath);
    if (size) {
      const free = await freeBytes(destDir);
      if (free != null && free < size + 50 * 1024 * 1024) { stream.destroy(); throw new Error('Hedefte yer yok'); }
    }
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part);
      job.abort = () => { stream.destroy(); out.destroy(); reject(new Error('İptal edildi')); };
      let last = Date.now(), lastBytes = job.done;
      stream.on('data', chunk => {
        job.done += chunk.length;
        const now = Date.now();
        if (now - last > 1000) { job.speed = Math.round((job.done - lastBytes) * 1000 / (now - last)); last = now; lastBytes = job.done; }
      });
      stream.on('error', e => { out.destroy(); reject(e); });
      out.on('error', reject);
      out.on('finish', resolve);
      stream.pipe(out);
    }).catch(async e => { try { await fs.promises.unlink(part); } catch {} throw e; });
    job.abort = null;
    await fs.promises.rename(part, destFile);
    if (ctx.mediaScan) ctx.mediaScan([destFile]);
    job.filesDone++;
  }
  // Kaynak klasörü (alt klasörleriyle) gezip kopyalanacak dosyaları çıkar
  async function collect(srcPath, isDir, name, relDest, out, depth) {
    if (!isDir) { out.push({ src: srcPath, rel: relDest, name }); return; }
    if (depth > 20) return;
    const items = await listAny(srcPath);
    for (const it of items) {
      if (it.type === 'folder') await collect(it.path, true, it.name, relDest.concat(safeName(it.name)), out, depth + 1);
      else out.push({ src: it.path, rel: relDest, name: it.name, size: it.size });
    }
  }
  // Dosya / klasör silme. Android'in SD kartında silinen dosya klasörden hemen düşmeyebilir (dosya hâlâ açıksa
  // ".fuse_hidden…" adıyla kalır, kopyalama sürüyorsa yenisi gelir): tek denemede "ENOTEMPTY" verirdi.
  // Kalanlar birkaç kez yeniden silinir; yine olmazsa neyin kaldığı söylenir.
  async function removeTree(top) {
    const st = await fs.promises.lstat(top);
    if (!st.isDirectory()) return fs.promises.unlink(top);
    let left = [];
    const sweep = async dir => {
      let ents;
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (e) { if (e.code !== 'ENOENT') left.push({ f: dir, code: e.code }); return; }
      for (const e of ents) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) { await sweep(f); continue; }
        try { await fs.promises.unlink(f); } catch (err) { if (err.code !== 'ENOENT') left.push({ f, code: err.code }); }
      }
      try { await fs.promises.rmdir(dir); } catch (err) { if (err.code !== 'ENOENT') left.push({ f: dir, code: err.code }); }
    };
    for (let i = 0; i < 6; i++) {
      if (i) await new Promise(ok => setTimeout(ok, 300 * i));
      left = [];
      await sweep(top);
      if (!left.length) return;
      if (left.some(x => x.code === 'EROFS')) break;
    }
    const denied = left.find(x => /^(EROFS|EACCES|EPERM)$/.test(x.code));
    if (denied) throw new Error('Silinemedi (izin yok): ' + path.relative(path.dirname(top), denied.f));
    let names = [];
    try { names = await fs.promises.readdir(left[0].f); } catch {}
    console.log('Silinemedi: ' + left.map(x => x.f + ' ' + x.code).join(', ') + (names.length ? ' · içinde: ' + names.join(', ') : ''));
    throw new Error('Klasör tam silinemedi, kutu içindeki bir dosyayı bırakmıyor' + (names.length ? ' (' + names.slice(0, 3).join(', ') + ')' : '') + '. Box → Sunucuyu yeniden başlat, sonra tekrar sil.');
  }
  async function runJobs() {
    for (const lane of new Set(jobs.filter(j => j.status === 'queued').map(j => j.lane || 'main'))) runLane(lane);
  }
  async function runLane(lane) {
    if (jobRunning[lane]) return;
    jobRunning[lane] = true;
    try {
      let job;
      while ((job = jobs.find(j => j.status === 'queued' && (j.lane || 'main') === lane))) {
        job.status = 'running';
        job.startedAt = Date.now();
        try {
          const remoteDest = isRemote(job.dest);
          let destRoot = null, dsrc = null, drel = null;
          if (remoteDest) {
            ({ src: dsrc, rel: drel } = splitRemote(job.dest));
            if (dsrc.type !== 'smb' && dsrc.type !== 'tp') throw new Error('Bu kaynağa yazılamaz');
          } else destRoot = safeResolve(job.dest);
          const list = [];
          const top = job.isDir ? [safeName(job.name)] : [];
          await collect(job.src, job.isDir, job.name, top, list, 0);
          job.files = list.length;
          job.total = list.reduce((a, f) => a + (f.size || 0), 0) || null;
          for (const f of list) {
            if (job.status === 'cancelled') break;
            if (remoteDest && dsrc.type === 'tp') { await copyToTp(job, f.src, dsrc, drel.concat(f.rel), f.name); continue; }
            if (remoteDest) {
              await smbMkdirP(dsrc, drel.concat(f.rel));
              await copyToSmb(job, f.src, dsrc, drel.concat(f.rel), f.name);
              continue;
            }
            const dir = path.join(destRoot, ...f.rel);
            await fs.promises.mkdir(dir, { recursive: true });
            await copyOne(job, f.src, dir, f.name);
          }
          if (job.status !== 'cancelled' && job.move) {
            // Taşıma (farklı depolamalar arası): kopya tamam, kaynağı sil
            job.current = 'kaynak siliniyor';
            await removeTree(safeResolve(job.src));
            if (ctx.onCopied) ctx.onCopied(job.src.split('/').filter(Boolean).slice(0, -1).join('/'));
          }
          if (job.status !== 'cancelled') job.status = 'done';
        } catch (e) {
          if (job.status !== 'cancelled') { job.status = 'error'; job.error = e.message; }
        }
        job.current = '';
        job.endedAt = Date.now();
        if (job.status === 'done' && ctx.onCopied && !isRemote(job.dest)) ctx.onCopied(job.dest);
      }
    } finally { jobRunning[lane] = false; }
  }

  // ---------- API ----------
  app.get('/api/sources', (req, res) => res.json({ sources: sources.map(publicSource), box: isBox }));
  app.post('/api/sources/save', async (req, res) => {
    const b = req.body || {};
    const type = b.type;
    if (!['tp', 'smb', 'gdrive', 'zima', 'jf', 'dav'].includes(type)) return res.status(400).json({ error: 'Kaynak türü?' });
    let s = b.id ? sources.find(x => x.id === b.id) : null;
    const isNew = !s;
    if (!s) s = { id: newId(type === 'tp' ? 's' : type === 'smb' ? 'n' : type === 'zima' ? 'z' : type === 'jf' ? 'j' : type === 'dav' ? 'w' : 'g'), type };
    s.name = String(b.name || '').trim() || (type === 'tp' ? 'Tesla Player' : type === 'smb' ? 'Ağ paylaşımı' : type === 'zima' ? 'dedplay' : type === 'jf' ? 'Jellyfin' : type === 'dav' ? 'weZee Disk' : 'Google Drive');
    if (type === 'dav') {
      // "192.168.43.50", "http://192.168.43.50/data/UsbDisk1/…" ya da boş (kendisi bulur)
      const m = String(b.url || '').trim().match(/^(?:http:\/\/)?([\w.-]+(?::\d+)?)(?:\/.*)?$/i);
      if (String(b.url || '').trim() && !m) return res.status(400).json({ error: 'Adres anlaşılmadı (ör. 192.168.43.50)' });
      if (!m && !isBox) return res.status(400).json({ error: 'Diskin adresi gerekli' });
      s.url = m ? `http://${m[1]}/data/` : '';
      davReset(s.id);
    } else if (type === 'tp') {
      let u = String(b.url || '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
      if (!u) return res.status(400).json({ error: 'Sunucu adresi gerekli' });
      s.url = u;
      s.cfClientId = String(b.cfClientId || '').trim();
      if (typeof b.cfClientSecret === 'string' && (b.cfClientSecret.trim() !== '' || isNew || !s.cfClientId)) s.cfClientSecret = b.cfClientSecret.trim();
    } else if (type === 'jf') {
      let u = String(b.url || '').trim().replace(/\/web\/.*$/, '').replace(/\/#.*$/, '').replace(/\/+$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
      if (!u) return res.status(400).json({ error: 'Jellyfin adresi gerekli' });
      s.url = u;
      s.username = String(b.username || '').trim();
      if (typeof b.password === 'string' && (b.password !== '' || isNew)) s.password = b.password;
      if (!s.username) return res.status(400).json({ error: 'Kullanıcı adı gerekli' });
      jfAuth.delete(s.id);
      for (const k of [...jfCache.keys()]) if (k.startsWith(s.id + '|')) jfCache.delete(k);
    } else if (type === 'zima') {
      let u = String(b.url || '').trim().replace(/\/+$/, '').replace(/\/#.*$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
      if (!u) return res.status(400).json({ error: 'ZimaOS adresi gerekli' });
      s.url = u;
      s.username = String(b.username || '').trim();
      if (typeof b.password === 'string' && (b.password !== '' || isNew)) s.password = b.password;
      if (!s.username) return res.status(400).json({ error: 'Kullanıcı adı gerekli' });
      zimaTokens.delete(s.id); zimaStorages.delete(s.id);
    } else if (type === 'smb') {
      s.host = String(b.host || '').trim().replace(/^\\+|^smb:\/\//i, '').replace(/[\\/].*$/, '');
      s.share = String(b.share || '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
      s.username = String(b.username || '').trim();
      s.domain = String(b.domain || '').trim();
      if (typeof b.password === 'string' && (b.password !== '' || isNew)) s.password = b.password;
      if (!s.host || !s.share) return res.status(400).json({ error: 'Sunucu adı/IP ve paylaşım adı gerekli' });
      smbClients.delete(s.id);
    } else {
      if (b.key) {
        let key;
        try { key = typeof b.key === 'string' ? JSON.parse(b.key) : b.key; } catch { return res.status(400).json({ error: 'Anahtar dosyası (JSON) okunamadı' }); }
        if (!key.client_email || !key.private_key) return res.status(400).json({ error: 'Bu bir hizmet hesabı anahtarı değil (client_email / private_key yok)' });
        s.key = { client_email: key.client_email, private_key: key.private_key };
      }
      if (!s.key) return res.status(400).json({ error: 'Hizmet hesabı anahtarı (JSON) gerekli' });
      if (Array.isArray(b.folders)) s.folders = b.folders.map(x => ({ link: String(x), id: gdFolderId(x) })).filter(x => x.id);
      gdTokens.delete(s.id);
      for (const k of [...gdCache.keys()]) if (k.startsWith(s.id + '|')) gdCache.delete(k);
    }
    if (isNew) sources.push(s);
    saveSources();
    // Deneme: listelenebiliyor mu (olmazsa yine kaydedilir, uyarı gösterilir)
    let test = null;
    try { await listRemote('@' + s.id + '/'); } catch (e) { test = e.message; }
    if (!test && s.type === 'jf') {
      const au = jfAuth.get(s.id);
      if (au && !au.canDownload) test = 'Giriş tamam, ama bu Jellyfin kullanıcısının indirme izni kapalı: Yönetim Paneli → Kullanıcılar → kullanıcın → "İçerik indirmeye izin ver"';
    }
    res.json({ ok: true, source: publicSource(s), warning: test });
  });
  app.post('/api/sources/delete', (req, res) => {
    const id = (req.body || {}).id;
    sources = sources.filter(s => s.id !== id);
    davReset(id);
    smbClients.delete(id); gdTokens.delete(id); zimaTokens.delete(id); zimaStorages.delete(id); jfAuth.delete(id);
    saveSources();
    res.json({ ok: true });
  });

  // Media Player kökünde kaynaklar
  ctx.rootSources = () => sources.map(s => ({
    name: (s.type === 'jf' ? '🎬 ' : s.type === 'zima' ? '🗄 ' : s.type === 'tp' ? '🖥 ' : s.type === 'smb' ? '🌐 ' : s.type === 'dav' ? '💽 ' : '☁ ') + s.name, type: 'folder', path: '@' + s.id, source: s.type
  }));
  ctx.isRemote = isRemote;
  ctx.isWritable = isWritable;
  ctx.openRemoteFile = openRemoteFile;
  ctx.sourceList = () => sources.map(x => ({ id: x.id, name: x.name, type: x.type }));
  ctx.listRemote = listRemote;
  ctx.streamRemote = streamRemote;

  // Ham dosya (Range destekli, dönüştürme yok): başka bir Tesla Player buradan kopyalar
  app.get('/api/raw', (req, res) => {
    try {
      const f = safeResolve(String(req.query.path || ''));
      const st = fs.statSync(f);
      if (!st.isFile()) throw new Error('Dosya değil');
      const r = parseRange(req.headers.range, st.size);
      if (r && r.bad) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(r ? 206 : 200, {
        'Content-Type': mime.lookup(f) || 'application/octet-stream', 'Accept-Ranges': 'bytes',
        'Content-Length': r ? r.end - r.start + 1 : st.size,
        ...(r ? { 'Content-Range': `bytes ${r.start}-${r.end}/${st.size}` } : {})
      });
      const out = fs.createReadStream(f, r ? { start: r.start, end: r.end } : {});
      out.on('error', () => res.destroy());
      res.on('close', () => out.destroy());         // yarıda kesilirse dosya açık kalmasın
      out.pipe(res);
    } catch { res.status(404).send('Dosya bulunamadı'); }
  });

  // Kutuya kopyala: { src: "@id/klasör" veya yerel yol, dest: "SD Kart/Filmler", isDir }
  app.post('/api/files/copy', (req, res) => {
    const b = req.body || {};
    const src = String(b.src || ''), dest = String(b.dest || '');
    if (!src || !dest) return res.status(400).json({ error: 'Kaynak ve hedef gerekli' });
    if (isRemote(dest)) {
      if (!isWritable(dest)) return res.status(400).json({ error: 'Bu kaynağa yazılamaz (yalnızca kutuya ve SMB ağ paylaşımlarına gönderilebilir)' });
    } else {
      try { if (!fs.statSync(safeResolve(dest)).isDirectory()) throw new Error(); } catch { return res.status(400).json({ error: 'Hedef klasör yok' }); }
    }
    res.json({ ok: true, job: queueCopy(src, dest, b.name, !!b.isDir) });
  });
  // Kopyalama işi ekle
  function queueCopy(src, dest, name, isDir, lane) {
    name = String(name || src.split('/').filter(Boolean).pop() || 'dosya');
    const job = { id: newId('j'), name, src, dest, isDir: !!isDir, status: 'queued', done: 0, total: null, files: 0, filesDone: 0, lane: lane || 'main' };
    jobs.push(job);
    while (jobs.length > 200) { const i = jobs.findIndex(j => j.status !== 'running' && j.status !== 'queued'); if (i < 0) break; jobs.splice(i, 1); }
    runJobs();
    return publicJob(job);
  }
  ctx.queueCopy = queueCopy;
  ctx.jobList = () => jobs.map(publicJob);
  ctx.cancelJobs = pred => { for (const j of jobs) if ((j.status === 'queued' || j.status === 'running') && pred(publicJob(j))) { const run = j.status === 'running'; j.status = 'cancelled'; if (run && j.abort) j.abort(); } };
  app.get('/api/files/jobs', (req, res) => res.json({ jobs: jobs.map(publicJob) }));
  app.post('/api/files/jobs/cancel', (req, res) => {
    const j = jobs.find(x => x.id === (req.body || {}).id);
    if (j && (j.status === 'queued' || j.status === 'running')) {
      const wasRunning = j.status === 'running';
      j.status = 'cancelled';
      if (wasRunning && j.abort) j.abort();
    }
    res.json({ ok: true });
  });
  app.post('/api/files/jobs/clear', (req, res) => {
    for (let i = jobs.length - 1; i >= 0; i--) if (!['queued', 'running'].includes(jobs[i].status)) jobs.splice(i, 1);
    res.json({ ok: true });
  });

  // ---------- Yerel dosya işlemleri ----------
  // Telefondan / Mac'ten yükleme: POST /api/files/upload?path=<yerel klasör> (multipart, "files")
  app.post('/api/files/upload', (req, res) => {
    let dir;
    const fixName = n => { try { const d = Buffer.from(n, 'latin1').toString('utf8'); if (!d.includes('�')) return d; } catch {} return n; };
    const p0 = String(req.query.path || '');
    if (p0 && isRemote(p0)) {
      // SMB ağ paylaşımına doğrudan (kutuya kaydetmeden) aktar
      let dst;
      try {
        if (!isWritable(p0)) throw new Error('Bu kaynağa yüklenemez (yalnızca SMB ağ paylaşımına)');
        dst = splitRemote(p0);
      } catch (e) { return res.status(400).json({ error: e.message }); }
      const storage = {
        _handleFile(r, f, cb) {
          const name = safeName(fixName(f.originalname));
          smbWriteStream(dst.src, dst.rel.concat(name)).then(ws => {
            f.stream.on('error', e => { ws.destroy(); cb(e); });
            ws.on('error', e => cb(smbErr(e)));
            ws.on('finish', () => cb(null, { filename: name }));
            f.stream.pipe(ws);
          }, cb);
        },
        _removeFile(r, f, cb) { cb(null); }
      };
      return require('multer')({ storage }).array('files', 200)(req, res, err => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ ok: true, files: (req.files || []).map(f => f.filename) });
      });
    }
    try {
      const p = p0;
      if (!p) throw new Error('Yükleme yalnızca kutudaki bir klasöre yapılabilir');
      dir = safeResolve(p);
      if (!fs.statSync(dir).isDirectory()) throw new Error('Klasör yok');
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const multer = require('multer');
    const up = multer({
      storage: multer.diskStorage({
        destination: (r, f, cb) => cb(null, dir),
        // Tarayıcı Türkçe adları latin1 gibi gönderiyor: düzelt
        filename: (r, f, cb) => {
          let n = f.originalname;
          try { const d = Buffer.from(n, 'latin1').toString('utf8'); if (!d.includes('�')) n = d; } catch {}
          cb(null, '.' + safeName(n) + '.upload');
        }
      })
    }).array('files', 200);
    up(req, res, async err => {
      if (err) return res.status(500).json({ error: err.message });
      const done = [], scanned = [];
      for (const f of req.files || []) {
        const final = path.join(dir, f.filename.replace(/^\./, '').replace(/\.upload$/, ''));
        try { await fs.promises.rename(f.path, final); done.push(path.basename(final)); scanned.push(final); } catch {}
      }
      if (ctx.mediaScan && scanned.length) ctx.mediaScan(scanned);
      if (ctx.onCopied) ctx.onCopied(String(req.query.path || ''));
      res.json({ ok: true, files: done });
    });
  });
  // Parça parça yükleme (başka bir kutu/Tesla Player'dan, Cloudflare'in 100 MB sınırı yüzünden):
  // PUT /api/files/upload-chunk?path=<klasör>&name=<ad>&offset=<bayt>&done=0|1, gövde = ham bayt
  app.put('/api/files/upload-chunk', (req, res) => chunkUpload(req, res));
  ctx.chunkUpload = (req, res) => chunkUpload(req, res);
  function chunkUpload(req, res) {
    let dir, part, final;
    const off = Number(req.query.offset) || 0;
    try {
      const name = safeName(String(req.query.name || '').trim());
      if (!name) throw new Error('Dosya adı?');
      dir = safeResolve(String(req.query.path || ''));
      fs.mkdirSync(dir, { recursive: true });
      part = path.join(dir, '.' + name + '.upload');
      final = path.join(dir, name);
      if (off > 0) {
        let have = -1; try { have = fs.statSync(part).size; } catch {}
        if (have !== off) { req.resume(); return res.status(409).json({ error: 'Parça sırası bozuk', size: have }); }
      }
    } catch (e) { req.resume(); return res.status(400).json({ error: e.message }); }
    const out = fs.createWriteStream(part, { flags: off > 0 ? 'a' : 'w' });
    out.on('error', e => { if (!res.headersSent) res.status(500).json({ error: e.message }); });
    req.on('aborted', () => out.destroy());
    out.on('finish', async () => {
      let size = 0; try { size = fs.statSync(part).size; } catch {}
      if (req.query.done === '1') {
        try { await fs.promises.rename(part, final); } catch (e) { return res.status(500).json({ error: e.message }); }
        if (ctx.mediaScan) ctx.mediaScan([final]);
        if (ctx.onCopied) ctx.onCopied(String(req.query.path || ''));
      }
      res.json({ ok: true, size });
    });
    req.pipe(out);
  }
  app.post('/api/files/mkdir', (req, res) => {
    try {
      const b = req.body || {};
      const name = safeName(String(b.name || '').trim());
      if (!name) throw new Error('Klasör adı?');
      if (isRemote(b.path)) {
        if (!isWritable(b.path)) throw new Error('Bu kaynakta klasör açılamaz');
        const { src, rel } = splitRemote(b.path);
        return smbCall(src, 'exists', smbPath(rel.concat(name))).catch(() => false)
          .then(ex => { if (ex) throw Object.assign(new Error(), { code: 'EEXIST' }); return smbCall(src, 'mkdir', smbPath(rel.concat(name))); })
          .then(() => res.json({ ok: true }), e => res.status(400).json({ error: e.code === 'EEXIST' ? 'Bu adda bir klasör var' : e.message }));
      }
      fs.mkdirSync(path.join(safeResolve(String(b.path || '')), name));
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.code === 'EEXIST' ? 'Bu adda bir klasör var' : e.code === 'EROFS' || e.code === 'EACCES' ? 'Bu klasöre yazılamıyor' : e.message }); }
  });
  // Taşı: aynı depolamada anında (yeniden adlandırma), dahili <-> SD kart arasında kopyala + sil (iş olarak)
  app.post('/api/files/move', async (req, res) => {
    try {
      const b = req.body || {};
      const src = String(b.src || ''), dest = String(b.dest || '');
      if (!src || !dest) throw new Error('Kaynak ve hedef gerekli');
      if (isRemote(src) || isRemote(dest)) throw new Error('Yalnızca kutudaki dosyalar taşınabilir');
      const parts = src.split('/').filter(Boolean);
      if (parts.length < 2) throw new Error('Depolamanın kendisi taşınamaz');
      const from = safeResolve(src), toDir = safeResolve(dest);
      if (!fs.statSync(toDir).isDirectory()) throw new Error('Hedef klasör yok');
      const name = parts[parts.length - 1];
      const to = path.join(toDir, name);
      if (path.dirname(from) === toDir) throw new Error('Zaten bu klasörde');
      if (toDir === from || toDir.startsWith(from + '/')) throw new Error('Klasör kendi içine taşınamaz');
      if (fs.existsSync(to)) throw new Error('Hedefte aynı adda bir dosya/klasör var: ' + name);
      const isDir = fs.statSync(from).isDirectory();
      try {
        await fs.promises.rename(from, to);
        if (ctx.onCopied) { ctx.onCopied(dest); ctx.onCopied(parts.slice(0, -1).join('/')); }
        return res.json({ ok: true, done: true });
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
      }
      const job = { id: newId('j'), name, src, dest, isDir, move: true, status: 'queued', done: 0, total: null, files: 0, filesDone: 0 };
      jobs.push(job);
      runJobs();
      res.json({ ok: true, job: publicJob(job) });
    } catch (e) { res.status(400).json({ error: e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM' ? 'Bu dosya taşınamıyor (izin yok)' : e.message }); }
  });
  app.post('/api/files/rename', async (req, res) => {
    try {
      const b = req.body || {};
      const p = String(b.path || '');
      const name = String(b.name || '').trim();
      if (!p) throw new Error('Yol?');
      const parts = p.split('/').filter(Boolean);
      if (parts.length < 2) throw new Error('Depolamanın adı değiştirilemez');
      if (!name || /[\/\\\0]/.test(name) || name === '.' || name === '..') throw new Error('Geçersiz ad');
      if (isRemote(p)) {
        if (!isWritable(p)) throw new Error('Bu kaynakta ad değiştirilemez');
        const { src, rel } = splitRemote(p);
        await smbCall(src, 'rename', smbPath(rel), smbPath(rel.slice(0, -1).concat(name)));
        return res.json({ ok: true });
      }
      const from = safeResolve(p);
      const to = path.join(path.dirname(from), name);
      if (to === from) return res.json({ ok: true });
      if (fs.existsSync(to) && to.toLowerCase() !== from.toLowerCase()) throw new Error('Bu adda bir dosya/klasör zaten var');
      await fs.promises.rename(from, to);
      if (ctx.mediaScan) ctx.mediaScan([from, to]);
      if (ctx.onCopied) ctx.onCopied(parts.slice(0, -1).join('/'));
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM' ? 'Bu dosyanın adı değiştirilemiyor (izin yok)' : e.message }); }
  });
  app.post('/api/files/delete', async (req, res) => {
    try {
      const p = String((req.body || {}).path || '');
      if (!p) throw new Error('Yol?');
      const parts = p.split('/').filter(Boolean);
      if (parts.length < 2) throw new Error('Depolamanın kendisi silinemez');
      if (isRemote(p)) {
        if (!isWritable(p)) throw new Error('Bu kaynakta silinemez');
        const { src, rel } = splitRemote(p);
        await smbRemove(src, rel, !!(req.body || {}).isDir);
        return res.json({ ok: true });
      }
      const f = safeResolve(p);
      const at = '/' + parts.join('/') + '/';
      if (jobs.some(j => (j.status === 'running' || j.status === 'queued') && !isRemote(j.dest) && ('/' + String(j.dest).split('/').filter(Boolean).join('/') + '/').startsWith(at)))
        throw new Error('Bu klasöre şu an dosya kopyalanıyor. Önce Aktarımlar\'dan iptal et ya da bitmesini bekle.');
      await removeTree(f);
      if (ctx.onCopied) ctx.onCopied(parts.slice(0, -1).join('/'));
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.code === 'EROFS' || e.code === 'EACCES' ? 'Bu dosya silinemiyor (izin yok)' : e.message }); }
  });
};
