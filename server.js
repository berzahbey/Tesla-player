const express = require('express');
const fs = require('fs');
const path = require('path');
const mime = require('mime-types');
const multer = require('multer');
const { spawn } = require('child_process');
const { Readable } = require('stream');

// ---- Kutu modu (Android AI box / telefon içinde gömülü Node) ----
// TP_BOX=1 iken: ayarlar BOX_CONFIG dosyasından okunur (Jellyfin adresi vb.), medya kökleri
// cihazın dahili hafızası + takılı SD kart/USB olur, ffmpeg yoksa filmler doğrudan oynatılır.
const BOX = process.env.TP_BOX === '1';
// Kutu: son kayıtlar bellekte tutulur, tarayıcıdan okunur (/api/box/log) — adb gerekmez
const BOX_LOG = [];
if (BOX) {
  const util = require('util');
  for (const k of ['log', 'warn', 'error']) {
    const orig = console[k].bind(console);
    console[k] = (...a) => {
      orig(...a);
      const d = new Date();
      const t = d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
      String(util.format(...a)).split('\n').forEach(line => { if (line) BOX_LOG.push(t + (k === 'log' ? '  ' : ' ! ') + line.slice(0, 500)); });
      if (BOX_LOG.length > 3000) BOX_LOG.splice(0, BOX_LOG.length - 3000);
    };
  }
}
const BOX_CONFIG_FILE = process.env.BOX_CONFIG || '';
const BOX_CONFIG_KEYS = ['JELLYFIN_URL', 'JELLYFIN_INTERNAL_URL', 'JELLYFIN_PROXY', 'TUNNEL_URL', 'TUNNEL_KEY', 'TUNNEL_PUBLIC', 'TMDB_API_KEY', 'DASHCAM_HOST', 'DASHCAM_M2'];
function readBoxConfig() {
  try { return JSON.parse(fs.readFileSync(BOX_CONFIG_FILE, 'utf-8')) || {}; } catch { return {}; }
}
if (BOX && BOX_CONFIG_FILE) {
  const cfg = readBoxConfig();
  for (const k of BOX_CONFIG_KEYS) if (cfg[k] != null && cfg[k] !== '') process.env[k] = String(cfg[k]);
}
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_BIN || 'ffprobe';
// Kutuda ffmpeg ancak APK'ya eklenmişse vardır
const HAS_FFMPEG = !BOX || (!!process.env.FFMPEG_BIN && fs.existsSync(process.env.FFMPEG_BIN));
// Kutudaki ffmpeg görüntü kodlayıcısı içermiyor (telefon işlemcisi canlı kodlamayı kaldırmaz):
// filmlerde görüntü kopyalanır, yalnızca ses AAC'ye çevrilir / paket MP4'e çevrilir; canlı dönüştürme yok
const NO_VIDEO_ENCODE = BOX && process.env.TP_VIDEO_ENCODE !== '1';

const app = express();

// ---- Uzaktan erişim: box.dedplay.nl → bu sunucu → kutunun açtığı kalıcı bağlantı → kutu (tunnel.js) ----
// dedplay'de BOX_TUNNEL_KEY ayarlıysa açılır. Kutu aynı şifreyle bağlanır; box.dedplay.nl'yi açan da bu şifreyle girer.
const tunnel = require('./tunnel');
const BOX_TUNNEL_KEY = BOX ? '' : String(process.env.BOX_TUNNEL_KEY || '').trim();
const BOX_TUNNEL_HOST = String(process.env.BOX_TUNNEL_HOST || 'box.').toLowerCase();
if (BOX_TUNNEL_KEY && BOX_TUNNEL_KEY.length < 8) console.log('Kutu tüneli kapalı: BOX_TUNNEL_KEY en az 8 karakter olmalı');
const boxHub = BOX_TUNNEL_KEY.length >= 8 ? tunnel.createHub({ key: BOX_TUNNEL_KEY }) : null;
function isBoxHost(req) {
  const h = String(req.headers.host || '').toLowerCase().split(':')[0];
  return BOX_TUNNEL_HOST.endsWith('.') ? h.startsWith(BOX_TUNNEL_HOST) : h === BOX_TUNNEL_HOST;
}
if (boxHub) {
  console.log(`Kutu tüneli açık: ${BOX_TUNNEL_HOST.endsWith('.') ? BOX_TUNNEL_HOST + '*' : BOX_TUNNEL_HOST} adresi kutuya yönlendirilir`);
  // box.* adresine gelen her şey (gövdesi çözülmeden) kutuya gider
  app.use((req, res, next) => (isBoxHost(req) ? boxHub.handle(req, res) : next()));
  app.get('/api/box-tunnel/status', (req, res) => res.json(boxHub.status()));
  // Kutudan dosya gönderme (dashcam kayıtları): kutunun tünel şifresiyle, parça parça (sources.js chunkUpload)
  app.put('/api/box-tunnel/upload', (req, res) => {
    const g = Buffer.from(String(req.headers['x-tp-key'] || '')), k = Buffer.from(BOX_TUNNEL_KEY);
    if (g.length !== k.length || !require('crypto').timingSafeEqual(g, k)) { req.resume(); return res.status(403).json({ error: 'Kutu şifresi yanlış' }); }
    if (!srcCtx.chunkUpload) { req.resume(); return res.status(503).json({ error: 'Hazır değil' }); }
    srcCtx.chunkUpload(req, res);
  });
}
// ---- Kutunun canlı TV kapısı: live.dedplay.nl/k/<anahtar>/... ----
// Kutunun "IPTV / M3U" sekmesi (Kaynak: Sunucu) kanal listelerini ve yayını doğrudan buradan çeker: görüntü kutunun
// aracı sunucusundan geçmez, dönüştürme dedplay'de yapılır. Cloudflare Access yok; kilit burada:
//  - anahtar BOX_TUNNEL_KEY'den türetilir (yalnızca kutu bilir), yanlış/eksikse 403
//  - yalnızca canlı TV / Xtream yolları açıktır (arayüz, ayarlar, dosyalar, Jellyfin, müzik kapalı)
const LIVE_HOST = String(process.env.LIVE_HOST || 'live.').toLowerCase();
function liveKeyFor(k) { return k && k.length >= 8 ? require('crypto').createHmac('sha256', k).update('tp-live-v1').digest('hex').slice(0, 40) : ''; }
const LIVE_KEY = liveKeyFor(BOX_TUNNEL_KEY);
function isLiveHost(req) {
  const h = String(req.headers.host || '').toLowerCase().split(':')[0];
  return LIVE_HOST.endsWith('.') ? h.startsWith(LIVE_HOST) : h === LIVE_HOST;
}
const LIVE_PATHS = /^\/(api\/config$|api\/version$|api\/state$|api\/state\/(m3u-mode|m3u-select|xtream-select|last-channel|favorite-toggle|m3u-fav-fix|favorites-order|xtream-category|xtream-section|resume-xtream|transcode-key)$|api\/xtream\/|api\/xtream-stream$|api\/m3u-proxy$|api\/m3u-file-content$|api\/session\/|api\/live-audio$|api\/drive(\/|$)|api\/remux\/start$|api\/media\/info$|api\/client-log$)/;
if (!BOX) app.use((req, res, next) => {
  if (!isLiveHost(req)) return next();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Type');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const m = /^\/k\/([0-9a-f]{40})(\/[^?]*)(\?.*)?$/.exec(req.url);
  const ok = m && LIVE_KEY && require('crypto').timingSafeEqual(Buffer.from(m[1]), Buffer.from(LIVE_KEY));
  if (!ok || !LIVE_PATHS.test(m[2])) return res.status(403).type('text').send('Yasak');
  const base = 'https://' + String(req.headers.host).split(',')[0].trim() + '/k/' + m[1];
  req.url = m[2] + (m[3] || '');
  // Yanıtlardaki kök adresleri ("/api/...") bu kapının tam adresine çevir (oynatıcı listeleri, JSON, yönlendirme)
  const fix = str => str.replace(/(^|[\s"'(=,])\/(api\/|stream\b)/gm, (x, p1, p2) => p1 + base + '/' + p2);
  const walk = v => typeof v === 'string' ? (/^\/(api\/|stream\b)/.test(v) ? base + v : v)
    : Array.isArray(v) ? v.map(walk) : (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  const json0 = res.json.bind(res), send0 = res.send.bind(res), redir0 = res.redirect.bind(res);
  res.json = body => json0(walk(body));
  res.send = body => {
    const ct = String(res.getHeader('Content-Type') || '');
    if (typeof body === 'string' && /mpegurl/i.test(ct)) body = fix(body);
    return send0(body);
  };
  res.redirect = (a, b) => (typeof b === 'string' ? redir0(a, b.startsWith('/') ? base + b : b) : redir0(typeof a === 'string' && a.startsWith('/') ? base + a : a));
  next();
});
// ---- 🎮 PlayStation (PSRP) aynı adres üzerinden: ayrı sayfa, ayrı alan adı ve ikinci Cloudflare girişi yok ----
// PLAYSTATION_URL: PSRP'nin ev ağındaki adresi (ör. http://192.168.1.2:10110). Boşsa sekme görünmez.
// PSRP'nin yolları Tesla Player'ınkilerle çakışmaz. Canlı TV kapısından (şifresiz live.*) sonra gelir: oradan ulaşılamaz.
const PS_UPSTREAM = !BOX && /^https?:\/\//i.test(process.env.PLAYSTATION_URL || '') ? process.env.PLAYSTATION_URL.trim().replace(/\/+$/, '') : '';
const PS_PAGES = /^\/(login|register|devices|settings|streaming|oauth\/callback|logo\.svg)$/;
const PS_PATHS = /^\/(assets|hubs|api\/(auth|webrtc|streaming|playstation|enum|profile|psn-remote))(\/|$)/i;
function psRequest(req) {
  const u = new URL(PS_UPSTREAM + req.url);
  const headers = { ...req.headers };
  Object.keys(headers).forEach(k => { if (k.startsWith('cf-') || k === 'cdn-loop') delete headers[k]; });
  return (u.protocol === 'https:' ? https : http).request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers });
}
if (PS_UPSTREAM) app.use((req, res, next) => {
  // PSRP'nin service worker'ı bütün siteyi (Tesla Player'ı da) üstlenirdi: kurulmasın
  if (req.path === '/registerSW.js') return res.type('js').send('');
  if (!PS_PATHS.test(req.path) && !(req.method === 'GET' && PS_PAGES.test(req.path))) return next();
  const up = psRequest(req);
  up.on('response', r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', e => { if (!res.headersSent) res.status(502).type('text').send('PlayStation sunucusuna ulaşılamadı: ' + e.message); else res.end(); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
});
if (!BOX && LIVE_KEY) console.log(`Canlı TV kapısı açık: ${LIVE_HOST.endsWith('.') ? LIVE_HOST + '*' : LIVE_HOST} (yalnızca kutunun anahtarıyla)`);
let boxTunnel = null;   // kutu tarafı: dedplay'e açılan bağlantı
// Bir kanal/film oynarken (son 30 sn içinde yayın isteği geldiyse) ağır işler (kapak için filmden kare çıkarma) bekler
let mediaBusyUntil = 0;
app.use((req, res, next) => {
  if (/^\/(stream|api\/xtream-stream|api\/session\/|api\/drive|api\/hls)/.test(req.path)) mediaBusyUntil = Date.now() + 30000;
  next();
});
const PORT = process.env.PORT || 3000;

// Kutunun ffmpeg'inde HTTPS yok (TLS kütüphanesi eklenmedi): https adresleri ffmpeg'e sunucunun kendi
// aracı (/api/xtream-stream, Node HTTPS'i biliyor) üzerinden verilir. Böylece kutuda sürüş modu, filmler ve
// dosya bilgisi https kaynaklarda (Xtream, Jellyfin, dedplay) da çalışır. ffmpeg HTTPS biliyorsa dokunulmaz.
let ffHttpsOk = !BOX;
if (HAS_FFMPEG) {
  const t = spawn(FFMPEG_BIN, ['-hide_banner', '-protocols']);
  let out = '';
  t.stdout.on('data', d => { out += d; });
  t.on('exit', () => {
    const input = out.split(/Output:/)[0];
    ffHttpsOk = /^\s*https\s*$/m.test(input);
    if (!ffHttpsOk) console.log('ffmpeg HTTPS bilmiyor: https kaynaklar sunucu üzerinden verilecek');
  });
  t.on('error', () => {});
}
function ffHttpsFix(args) {
  if (ffHttpsOk) return args;
  return args.map((a, i) => (i > 0 && args[i - 1] === '-i' && /^https:\/\//i.test(String(a))
    ? `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(a)}` : a));
}
const ffSpawn = (bin, args, opts) => spawn(bin, ffHttpsFix(args), opts);
const MEDIA_ROOT = process.env.MEDIA_ROOT || '/media';
let XTREAM_SERVER = '';
let XTREAM_USERNAME = '';
let XTREAM_PASSWORD = '';
const ENV_XTREAM = {
  server: (process.env.XTREAM_SERVER || '').replace(/\/$/, ''),
  username: process.env.XTREAM_USERNAME || '',
  password: process.env.XTREAM_PASSWORD || ''
};

const NEEDS_REMUX = new Set(['mkv', 'avi', 'flv', 'wmv', 'ts', 'mpg', 'mpeg', 'm2ts', 'vob']);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const M3U_DIR = path.join(DATA_DIR, 'm3u');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(M3U_DIR)) fs.mkdirSync(M3U_DIR, { recursive: true });

function defaultState() {
  return {
    m3uSource: { type: 'url', value: 'https://iptv-org.github.io/iptv/languages/tur.m3u' },
    iptvMode: 'm3u',
    xtreamSection: 'live',
    lastChannel: null,
    mediaPlayerLastPath: '',
    resumeMediaPlayer: null,
    resumeXtream: null,
    transcodeKeys: [],
    favorites: [],
    favoritesManualOrder: {}
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    return { ...defaultState(), ...JSON.parse(raw) };
  } catch {
    return defaultState();
  }
}

// Kalıcı dosyaları elektrik kesintisine dayanıklı yaz: geçici dosyaya yaz, diske zorla (fsync), sonra
// adını değiştir. Kutu arabada fişten çekilerek kapanıyor; düz yazımda son birkaç saniyenin kaydı kayboluyordu.
function writeFileDurable(file, data) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch {}
}

function saveState(state) {
  writeFileDurable(STATE_FILE, JSON.stringify(state, null, 2));
}

let state = loadState();

// ---- Çoklu M3U listesi ve çoklu Xtream hesabı (eski tek kayıttan otomatik aktarım) ----
function newId(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }
if (!Array.isArray(state.m3uLists)) {
  state.m3uLists = [];
  const src = state.m3uSource;
  if (src && src.type === 'file' && fs.existsSync(path.join(M3U_DIR, src.value))) {
    state.m3uLists.push({ id: 'm1', name: 'M3U listesi', type: 'file', value: src.value });
  } else if (src && src.type === 'url' && src.value) {
    state.m3uLists.push({ id: 'm1', name: autoName(src.value), type: 'url', value: src.value });
  }
  state.activeM3u = state.m3uLists.length ? 'm1' : '';
}
if (!Array.isArray(state.xtreamAccounts)) {
  state.xtreamAccounts = [];
  state.activeXtream = '';
}
if (ENV_XTREAM.server && ENV_XTREAM.username && ENV_XTREAM.password &&
    !state.xtreamAccounts.some(a => a.server === ENV_XTREAM.server && a.username === ENV_XTREAM.username)) {
  const first = !state.xtreamAccounts.length;
  state.xtreamAccounts.push({ id: 'x1', name: autoName(ENV_XTREAM.server), ...ENV_XTREAM });
  if (first) { state.activeXtream = 'x1'; state.legacyXtreamAcct = 'x1'; }
}
if (!state.xtreamAccounts.some(a => a.id === state.activeXtream)) {
  state.activeXtream = state.xtreamAccounts.length ? state.xtreamAccounts[0].id : '';
}
saveState(state);

function autoName(v) {
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : 'http://' + v);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '').replace(/\.(m3u8?|php)$/i, '');
    return last && last !== 'get' ? u.hostname + ' / ' + last : u.hostname;
  } catch { return String(v).slice(0, 40); }
}
function applyActiveXtream() {
  const a = state.xtreamAccounts.find(x => x.id === state.activeXtream);
  XTREAM_SERVER = a ? a.server : '';
  XTREAM_USERNAME = a ? a.username : '';
  XTREAM_PASSWORD = a ? a.password : '';
}
applyActiveXtream();
function syncM3uSource() {
  const l = state.m3uLists.find(x => x.id === state.activeM3u);
  state.m3uSource = l ? { type: l.type, value: l.value } : null;
}
function favAcct(f) { return f.acct || (f.kind === 'm3u' ? 'm1' : state.legacyXtreamAcct || ''); }
function favVisible(f) {
  if (f.kind === 'xtream') return favAcct(f) === state.activeXtream;
  if (f.kind === 'm3u') return favAcct(f) === state.activeM3u;
  return true;
}
function favScope(kind) { return kind === 'xtream' ? state.activeXtream : kind === 'm3u' ? state.activeM3u : ''; }
function visibleFavs() { return (state.favorites || []).filter(favVisible); }
// Her favori hangi listeye/hesaba ait olduğunu taşır; istemci kendi gösterdiği listeye göre süzer.
// (Sunucudaki "aktif liste" tek: başka bir cihaz liste değiştirince favoriler yanlış listeye yazılıyordu.)
function allFavs() { return (state.favorites || []).map(f => ({ ...f, acct: favAcct(f) })); }
function reqScope(kind, acct) {
  acct = acct == null ? '' : String(acct);
  if (kind === 'm3u' && state.m3uLists.some(l => l.id === acct)) return acct;
  if (kind === 'xtream' && state.xtreamAccounts.some(a => a.id === acct)) return acct;
  return favScope(kind);
}
function publicState() {
  const { jellyfin, ...rest } = state;
  return {
    ...rest,
    favorites: allFavs(),
    xtreamAccounts: state.xtreamAccounts.map(a => ({ id: a.id, name: a.name, server: a.server, username: a.username }))
  };
}
// Eski sürümlerin yanlışlıkla işaretlediği kanalları bir kere temizle
if (state.transcodeKeysVersion !== 2) {
  state.transcodeKeys = [];
  state.transcodeKeysVersion = 2;
  saveState(state);
}

// Tek bir bozuk bağlantı tüm uygulamayı çökertmesin
process.on('uncaughtException', err => console.error('Beklenmeyen hata (uygulama çalışmaya devam ediyor):', err && err.message));
process.on('unhandledRejection', err => console.error('Beklenmeyen hata (uygulama çalışmaya devam ediyor):', err && err.message));

// JSON gövdesini sadece kendi /api isteklerimizde çöz; diğerleri (Jellyfin) olduğu gibi aktarılır
const jsonBody = express.json({ limit: '2mb' });   // karışık müzik sırası binlerce şarkı olabilir
app.use((req, res, next) => (req.path.startsWith('/api/') ? jsonBody(req, res, next) : next()));
// index.html: dosya adlarına sürüm ekle, böylece güncellemeden sonra tarayıcı/Cloudflare eski app.js'i kullanmaz
const PUBLIC_DIR = path.join(__dirname, 'public');
const BUILD_ID = require('crypto').createHash('md5')
  .update(['app.js', 'style.css', 'index.html'].map(f => fs.readFileSync(path.join(PUBLIC_DIR, f))).join(''))
  .digest('hex').slice(0, 10);
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf-8')
  .replace(/(src|href)="(app\.js|style\.css|vendor\/[^"]+)"/g, `$1="$2?v=${BUILD_ID}"`);
// Araba adresi: /arac her zaman Tesla sayfası olarak açılır (tarayıcı kimliğine bakılmaz), sürüş modu (canvas) ile başlar.
// Arabada bu adresi yer imi yapmak yeterli; veriler (favoriler, kaldığın yerler) diğer cihazlarla ortak.
const CAR_HTML = INDEX_HTML.replace('<script src="app.js', '<script>window.TP_CAR = 1;</script>\n<script src="app.js');
// Kutu: kendi hotspot'unda Tesla'dan açılır. iPhone/iPad/Mac/Windows/Android/TV olmayan her tarayıcı (Tesla'nın
// tarayıcısı kendini "X11; Linux" diye tanıtıyor) çıplak adreste de araba sayfasını (sürüş modu) alır.
const OTHER_DEVICE_UA = /iPhone|iPad|iPod|Macintosh|Mac OS X|Windows|Android|CrOS|TeslaPlayerTV/i;
app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const car = BOX && !OTHER_DEVICE_UA.test(String(req.headers['user-agent'] || ''));
  res.type('html').send(car ? CAR_HTML : INDEX_HTML);
});
app.get('/arac', (req, res) => {
  // /arac/ → /arac (sayfadaki dosya yolları kökten çözülsün)
  if (req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(302, '/arac');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.cookie('tp-force-tesla', '1', { maxAge: 10 * 365 * 24 * 3600 * 1000, sameSite: 'lax', path: '/' });
  res.type('html').send(CAR_HTML);
});
// Dashcam canlı görüntü (/dashcam sayfası, /api/dashcam/*): dashcam.js
const dashcam = require('./dashcam')(app, { ffSpawn, FFMPEG_BIN, PUBLIC_DIR, redact, BOX });
app.use(express.static(PUBLIC_DIR, { index: false }));
// Oynatıcı kütüphaneleri container içinden (CDN'e gerek yok)
app.get('/vendor/hls.min.js', (req, res) => res.sendFile(require.resolve('hls.js/dist/hls.min.js')));
app.get('/vendor/mpegts.js', (req, res) => res.sendFile(require.resolve('mpegts.js/dist/mpegts.js')));

// Kutuda Medya Player'ın en üst seviyesi: "Dahili Hafıza" + takılı her SD kart / USB bellek.
// Android SD kartı /storage/XXXX-XXXX altına bağlar; kart değişince adı da değişir, her seferinde yeniden bakılır.
// Takılı SD kart / USB: Android'in bildirdiği yollar (açılışta BOX_EXTERNAL_STORAGE, sonra 30 sn'de bir
// kutu uygulamasından tazelenir; kart sonradan takılırsa da görünür) + /storage taraması (yedek)
let boxExtVolumes = String(process.env.BOX_EXTERNAL_STORAGE || '').split('\n').map(x => x.trim()).filter(Boolean);
function refreshBoxVolumes() {
  const r = require('http').get({ host: '127.0.0.1', port: parseInt(process.env.BOX_DEVICE_PORT || '8081', 10), path: '/volumes', timeout: 5000 }, res => {
    let b = '';
    res.on('data', d => { b += d; });
    res.on('end', () => {
      try {
        const j = JSON.parse(b);
        if (Array.isArray(j.volumes)) {
          const next = j.volumes.map(v => String(v.path || '')).filter(Boolean);
          const changed = next.join('\n') !== boxExtVolumes.join('\n');
          boxExtVolumes = next;
          // Kart sonradan takıldı / bağlandı: üzerindeki müzik klasörleri taransın
          if (changed && next.length && musicFolders().some(f => /^SD Kart/.test(f))) musicRunScan();
        }
      } catch {}
    });
  });
  r.on('timeout', () => r.destroy());
  r.on('error', () => {});
}
if (BOX) { setTimeout(refreshBoxVolumes, 3000); setInterval(refreshBoxVolumes, 30000).unref(); }
function boxMediaRoots() {
  const roots = [];
  const internal = process.env.BOX_INTERNAL_STORAGE || '/storage/emulated/0';
  if (fs.existsSync(internal)) roots.push({ name: 'Dahili Hafıza', dir: internal });
  const ext = [];
  const add = d => {
    d = path.normalize(d).replace(/\/+$/, '');
    if (!d || d === internal || internal.startsWith(d + '/') || ext.includes(d)) return;
    try { if (fs.statSync(d).isDirectory()) ext.push(d); } catch {}
  };
  boxExtVolumes.forEach(add);
  try {
    fs.readdirSync('/storage').filter(n => !['emulated', 'self', 'sdcard0'].includes(n) && !n.startsWith('.')).sort()
      .forEach(n => add(path.join('/storage', n)));
  } catch {}
  ext.forEach((dir, i) => roots.push({ name: ext.length > 1 ? `SD Kart ${i + 1}` : 'SD Kart', dir }));
  return roots;
}

function safeResolve(relPath) {
  if (BOX && !process.env.MEDIA_ROOT) {
    const parts = String(relPath || '').split('/').filter(Boolean);
    const r = boxMediaRoots().find(x => x.name === parts[0]);
    if (!r) throw new Error('Geçersiz yol');
    const target = path.normalize(path.join(r.dir, parts.slice(1).join('/')));
    if (target !== r.dir && !target.startsWith(r.dir + '/')) throw new Error('Geçersiz yol');
    return target;
  }
  const root = path.normalize(MEDIA_ROOT);
  // Dosyalar sayfası tek kökü "Medya" adıyla gösteriyor ("Medya/Filmler/x.mkv"): bu ad klasör değil, atla
  let rel = String(relPath || '');
  if ((rel === 'Medya' || rel.startsWith('Medya/')) && !fs.existsSync(path.join(root, 'Medya'))) rel = rel.slice(5);
  const target = path.normalize(path.join(root, rel));
  if (!target.startsWith(root)) {
    throw new Error('Geçersiz yol');
  }
  return target;
}

function remuxStream(source, req, res) {
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'none');
  res.status(200);
  // İnternet seçenekleri yalnızca adreste: yeni ffmpeg yerel dosyada bunları reddediyor ("Option not found")
  const net = /^https?:\/\//i.test(source) ? ['-user_agent', 'VLC/3.0.18 LibVLC/3.0.18', '-reconnect', '1', '-reconnect_streamed', '1',
    '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5'] : [];
  const ff = ffSpawn(FFMPEG_BIN, [
    '-loglevel', 'error',
    ...net,
    '-i', source,
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', 'frag_keyframe+empty_moov+faststart',
    '-f', 'mp4',
    'pipe:1'
  ]);
  ff.stdout.pipe(res);
  ff.stderr.on('data', d => console.error('ffmpeg hata:', d.toString()));
  ff.on('error', err => {
    console.error('ffmpeg başlatılamadı:', err.message);
    if (!res.headersSent) res.status(500).end('ffmpeg başlatılamadı');
  });
  req.on('close', () => {
    try { ff.kill('SIGKILL'); } catch {}
  });
}

// ---- Genel config ----
app.get('/api/config', (req, res) => {
  res.json({
    jellyfinUrl: process.env.JELLYFIN_URL || '',
    jellyfinProxy: JF_PROXY,
    playstation: !!PS_UPSTREAM,
    box: BOX,
    ffmpeg: HAS_FFMPEG,
    videoEncode: HAS_FFMPEG && !NO_VIDEO_ENCODE,
    drive: driveOk,
    dashcam: !!String(process.env.DASHCAM_M2 || '').trim(),   // /dashcam sayfası (dashcam.js)
    xtreamEnabled: !!(XTREAM_SERVER && XTREAM_USERNAME && XTREAM_PASSWORD),
    // Kutu: Canlı TV kutuda değil dedplay'deki Tesla Player'da açılır (listeler/Xtream tek yerde, yayın hızlı)
    liveApi: BOX ? boxLiveApi() : ''
  });
});

// Kutu: dedplay'in canlı TV kapısı (live.<alan>/k/<anahtar>). Uzaktan erişim (tünel) ayarlıysa oradan türetilir.
function boxLiveApi() {
  if (!BOX) return '';
  const c = readBoxConfig();
  const key = liveKeyFor(String(c.TUNNEL_KEY || '').trim());
  if (!key) return '';
  let host = String(process.env.BOX_LIVE_HOST || c.LIVE_HOST || '').trim();
  if (!host) { try { const h = new URL(c.TUNNEL_URL).hostname.split('.'); if (h.length < 3) return ''; h[0] = 'live'; host = h.join('.'); } catch { return ''; } }
  return 'https://' + host + '/k/' + key;
}

// ---- Kutu ayarları (Tesla tarayıcısından: http://<kutu-ip>:8080/box) ----
if (BOX) {
  app.get('/box', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, 'box.html'));
  });
  app.get('/api/box/log', (req, res) => {
    const n = Math.min(3000, Math.max(1, parseInt(req.query.n, 10) || 400));
    const q = String(req.query.q || '').toLowerCase();
    const lines = q ? BOX_LOG.filter(l => l.toLowerCase().includes(q)) : BOX_LOG;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(lines.slice(-n).join('\n') + '\n');
  });
  app.get('/api/box/tunnel', (req, res) => {
    const c = readBoxConfig();
    res.json({ enabled: !!(c.TUNNEL_URL && c.TUNNEL_KEY), public: c.TUNNEL_PUBLIC || '', ...(boxTunnel ? boxTunnel.status() : { state: 'off' }) });
  });
  app.get('/api/box/config', (req, res) => {
    const cfg = readBoxConfig();
    const out = {};
    for (const k of BOX_CONFIG_KEYS) out[k] = cfg[k] != null ? String(cfg[k]) : '';
    out.TUNNEL_KEY = '';                       // şifre geri gönderilmez, yalnızca ayarlı olup olmadığı
    out.TUNNEL_KEY_SET = !!cfg.TUNNEL_KEY;
    res.json({ config: out, roots: boxMediaRoots().map(r => r.name), ffmpeg: HAS_FFMPEG, node: process.version });
  });
  // Kutu uygulamasının kontrol kapısı (127.0.0.1:8081): durum, hotspot, Bluetooth, güncelleme
  const DEVICE_PORT = parseInt(process.env.BOX_DEVICE_PORT || '8081', 10);
  // Kutu ekranı: Android ekranını Tesla/PC/Mac tarayıcısında görüp dokunarak kullanma
  app.get('/ekran', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, 'ekran.html'));
  });
  // ---- Box sayfası: işlemci, RAM, sıcaklık, depolama, ağ trafiği (2 sn'de bir okunur) ----
  let cpuPrev = null;
  const readText = f => { try { return fs.readFileSync(f, 'utf-8'); } catch { return null; } };
  function cpuUsage() {
    // 1) /proc/stat (Android çoğu zaman uygulamalara kapatıyor)
    const st = readText('/proc/stat');
    if (st) {
      const v = st.split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
      const idle = v[3] + (v[4] || 0), total = v.reduce((a, b) => a + b, 0);
      const prev = cpuPrev; cpuPrev = { idle, total };
      if (prev && total > prev.total) return { pct: Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total))), src: 'stat' };
      if (!prev) return { pct: null, src: 'stat' };
    }
    // 2) Çekirdeklerin anlık frekansı / en yüksek frekans (yaklaşık yük)
    let cur = 0, max = 0;
    for (let i = 0; i < 16; i++) {
      const c = parseInt(readText(`/sys/devices/system/cpu/cpu${i}/cpufreq/scaling_cur_freq`), 10);
      const m = parseInt(readText(`/sys/devices/system/cpu/cpu${i}/cpufreq/cpuinfo_max_freq`), 10);
      if (c > 0 && m > 0) { cur += c; max += m; }
    }
    if (max) return { pct: Math.round(100 * cur / max), src: 'freq' };
    // 3) Yük ortalaması
    const la = require('os').loadavg()[0], n = require('os').cpus().length || 1;
    return la ? { pct: Math.min(100, Math.round(100 * la / n)), src: 'load' } : { pct: null, src: '' };
  }
  function cpuTemp() {
    let best = null;
    for (let i = 0; i < 40; i++) {
      const t = parseInt(readText(`/sys/class/thermal/thermal_zone${i}/temp`), 10);
      if (!(t > 0)) { if (i > 3 && best == null) break; continue; }
      const type = (readText(`/sys/class/thermal/thermal_zone${i}/type`) || '').trim();
      const c = t > 1000 ? t / 1000 : t;
      if (c < 15 || c > 120) continue;
      if (/cpu|soc|tsens|apc|cluster|x86_pkg/i.test(type) || best == null) best = Math.max(best || 0, c);
    }
    return best != null ? Math.round(best) : null;
  }
  function procNet() {
    const t = readText('/proc/net/dev');
    if (!t) return null;
    let rx = 0, tx = 0;
    for (const l of t.split('\n').slice(2)) {
      const m = l.trim().match(/^([^:]+):\s*(.*)$/);
      if (!m || m[1] === 'lo') continue;
      const v = m[2].split(/\s+/).map(Number);
      rx += v[0] || 0; tx += v[8] || 0;
    }
    return { rx, tx, ts: Date.now() };
  }
  function deviceGet(p, ms) {
    return new Promise(resolve => {
      const r = require('http').get({ host: '127.0.0.1', port: DEVICE_PORT, path: p, timeout: ms || 1500 }, up => {
        let b = ''; up.on('data', d => { b += d; }); up.on('end', () => { try { resolve(up.statusCode === 200 ? JSON.parse(b) : null); } catch { resolve(null); } });
      });
      r.on('timeout', () => r.destroy()); r.on('error', () => resolve(null));
    });
  }
  app.get('/api/box/stats', async (req, res) => {
    const os = require('os');
    const dev = await deviceGet('/sysinfo');
    const cpu = cpuUsage();
    const out = {
      cpu: cpu.pct, cpuSrc: cpu.src, cores: os.cpus().length || null, temp: cpuTemp(),
      memTotal: (dev && dev.memTotal) || os.totalmem(), memAvail: (dev && dev.memAvail) || os.freemem(),
      uptime: (dev && dev.uptime) || Math.round(os.uptime()),
      storage: boxMediaRoots().map(r => ({ name: r.name, ...fmSpace(r.dir) })),
      net: dev && dev.rx >= 0 ? { rx: dev.rx, tx: dev.tx, mobileRx: dev.mobileRx, mobileTx: dev.mobileTx, ts: dev.ts } : procNet(),
      via: dev ? dev.via : null, internet: dev ? dev.internet : null, wifiLinkMbps: dev ? dev.wifiLinkMbps : null,
      wifiRssi: dev ? dev.wifiRssi : null, downKbps: dev ? dev.downKbps : null
    };
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  });
  // İnternet hız testi (kutunun internet bağlantısı): Cloudflare'in hız testi sunucusu
  let speedBusy = false;
  app.post('/api/box/speedtest', async (req, res) => {
    if (speedBusy) return res.status(409).json({ error: 'Hız testi zaten sürüyor' });
    speedBusy = true;
    const https = require('https');
    const UA = { 'User-Agent': 'TeslaPlayerBox/1.0' };
    const get = (url, ms) => new Promise((resolve, reject) => {
      const t0 = Date.now(); let bytes = 0;
      const r = https.get(url, { headers: UA }, up => {
        up.on('data', d => { bytes += d.length; if (Date.now() - t0 > ms) r.destroy(); });
        up.on('end', () => resolve({ bytes, ms: Date.now() - t0 }));
        up.on('close', () => resolve({ bytes, ms: Date.now() - t0 }));
      });
      r.setTimeout(ms + 5000, () => r.destroy(new Error('zaman aşımı')));
      r.on('error', e => (bytes ? resolve({ bytes, ms: Date.now() - t0 }) : reject(e)));
    });
    const post = (url, size, ms) => new Promise((resolve, reject) => {
      const t0 = Date.now(); let sent = 0;
      const r = https.request(url, { method: 'POST', headers: { ...UA, 'Content-Type': 'application/octet-stream', 'Content-Length': size } }, up => {
        up.resume(); up.on('end', () => resolve({ bytes: sent, ms: Date.now() - t0 }));
      });
      r.setTimeout(ms + 5000, () => r.destroy(new Error('zaman aşımı')));
      r.on('error', e => (sent ? resolve({ bytes: sent, ms: Date.now() - t0 }) : reject(e)));
      const chunk = Buffer.alloc(64 * 1024, 7);
      const pump = () => {
        while (sent < size) {
          if (Date.now() - t0 > ms) { r.destroy(); return resolve({ bytes: sent, ms: Date.now() - t0 }); }
          const n = Math.min(chunk.length, size - sent);
          sent += n;
          if (!r.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return r.once('drain', pump);
        }
        r.end();
      };
      pump();
    });
    try {
      // Gecikme: 5 küçük istek, en iyisi
      let ping = Infinity;
      for (let i = 0; i < 5; i++) { const t = await get('https://speed.cloudflare.com/__down?bytes=0', 3000); ping = Math.min(ping, t.ms); }
      const d = await get('https://speed.cloudflare.com/__down?bytes=50000000', 8000);
      const u = await post('https://speed.cloudflare.com/__up', 15000000, 8000);
      const mbps = x => Math.round(x.bytes * 8 / (x.ms / 1000) / 1e5) / 10;
      res.json({ ping: Math.round(ping), down: mbps(d), up: mbps(u), at: Date.now() });
    } catch (e) {
      res.status(502).json({ error: 'Hız testi yapılamadı (internet yok mu?): ' + e.message });
    } finally { speedBusy = false; }
  });
  // dedplay IP TV yedeğini (iptv_backup.json) dosya seçicisiz doğrudan dedplay'e ver
  app.post('/api/fm/dedplay-restore', async (req, res) => {
    let f;
    try {
      const p = String((req.body || {}).path || '');
      if (!p || srcCtx.isRemote(p)) throw new Error('Önce yedeği kutuya kopyala');
      f = safeResolve(p);
      if (!fs.statSync(f).isFile()) throw new Error('Dosya değil');
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const body = Buffer.from(JSON.stringify({ path: f }));
    const up = require('http').request({ host: '127.0.0.1', port: DEVICE_PORT, path: '/dedplay/restore', method: 'POST', timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, r => {
      let b = ''; r.on('data', d => { b += d; });
      r.on('end', () => { try { res.status(r.statusCode).json(JSON.parse(b)); } catch { res.status(502).json({ error: 'Kutu uygulaması cevap vermedi' }); } });
    });
    up.on('timeout', () => up.destroy(new Error('zaman aşımı')));
    up.on('error', e => { if (!res.headersSent) res.status(502).json({ error: 'Kutu uygulamasına ulaşılamadı (' + e.message + ')' }); });
    up.end(body);
  });
  // Kutunun sesi: ham PCM akışı (48 kHz stereo 16 bit), Ekran sayfası Web Audio ile çalar
  app.get('/api/box/screen/audio', (req, res) => {
    const up = require('http').get({ host: '127.0.0.1', port: DEVICE_PORT, path: '/screen/audio', timeout: 15000 }, r => {
      res.status(r.statusCode);
      for (const h of ['content-type', 'content-length', 'x-rate', 'x-channels']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      if (res.flushHeaders) res.flushHeaders();
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('zaman aşımı')));
    up.on('error', e => { if (!res.headersSent) res.status(502).json({ error: 'Kutu uygulamasına ulaşılamadı (' + e.message + ')' }); else res.end(); });
    req.on('close', () => up.destroy());
  });
  // Kutu ekranı akışı: kareler tek süren bağlantıdan gelir (her kare için ayrı istek yok, daha akıcı)
  app.get('/api/box/screen/stream', (req, res) => {
    const up = require('http').get({ host: '127.0.0.1', port: DEVICE_PORT, path: '/screen/stream', timeout: 15000 }, r => {
      res.status(r.statusCode);
      for (const h of ['content-type', 'x-stream']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      if (res.flushHeaders) res.flushHeaders();
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('zaman aşımı')));
    up.on('error', e => { if (!res.headersSent) res.status(502).json({ error: 'Kutu uygulamasına ulaşılamadı (' + e.message + ')' }); else res.end(); });
    req.on('close', () => up.destroy());
  });
  // Son ekran karesi (JPEG); ?since=N: daha yenisi gelene kadar kısa süre bekler
  app.get('/api/box/screen/frame', (req, res) => {
    const since = parseInt(req.query.since, 10) || 0;
    const up = require('http').get({ host: '127.0.0.1', port: DEVICE_PORT, path: '/screen/frame?since=' + since, timeout: 10000 }, r => {
      res.status(r.statusCode);
      for (const h of ['content-type', 'content-length', 'x-seq', 'x-w', 'x-h']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      res.setHeader('Cache-Control', 'no-store');
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('zaman aşımı')));
    up.on('error', e => { if (!res.headersSent) res.status(502).json({ error: 'Kutu uygulamasına ulaşılamadı (' + e.message + ')' }); });
    req.on('close', () => up.destroy());
  });
  // Hotspot'tan (tünel ve kutunun kendisi hariç) en son ne zaman kullanıldı: bekçi, izleyen varken hotspot'u
  // kapatıp kamera aramasın. Açık bağlantı varken 0; sunucu açıldığından beri hiç yoksa açılıştan beri geçen süre.
  app.get('/api/box/lan-idle', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ idleSec: lanOpen > 0 ? 0 : Math.floor((Date.now() - lanLastAt) / 1000) });
  });
  // AirPlay kesif probu (deneme): kutu kendi hotspot'unda AirPlay alicisi olarak gorunuyor mu
  const airplayProbe = require('./airplay-probe');
  app.get('/airplay', (req, res) => { res.setHeader('Cache-Control','no-store'); res.sendFile(path.join(PUBLIC_DIR, 'airplay-test.html')); });
  app.post('/api/box/airplay-probe/start', (req, res) => { res.setHeader('Cache-Control','no-store'); res.json(airplayProbe.start(req.query.ip, req.query.name)); });
  app.post('/api/box/airplay-probe/stop', (req, res) => { res.setHeader('Cache-Control','no-store'); res.json(airplayProbe.stop()); });
  app.get('/api/box/airplay-probe', (req, res) => { res.setHeader('Cache-Control','no-store'); res.json(airplayProbe.status()); });
  app.all('/api/device/*', (req, res) => {
    const body = req.method === 'POST' ? Buffer.from(JSON.stringify(req.body || {})) : null;
    const up = require('http').request({
      host: '127.0.0.1', port: DEVICE_PORT, path: req.originalUrl.replace(/^\/api\/device/, ''), method: req.method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}, timeout: 20000
    }, r => {
      res.status(r.statusCode);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('zaman aşımı')));
    up.on('error', e => { if (!res.headersSent) res.status(502).json({ error: 'Kutu uygulamasına ulaşılamadı (' + e.message + '). Uygulama güncel mi?' }); });
    if (body) up.write(body);
    up.end();
  });
  app.post('/api/box/config', (req, res) => {
    const b = req.body || {};
    const cfg = readBoxConfig();
    for (const k of BOX_CONFIG_KEYS) if (typeof b[k] === 'string') cfg[k] = b[k].trim();
    // Boş şifre alanı "değiştirme" demek; uzaktan erişimi kapatmak için TUNNEL_OFF gönderilir
    if (b.TUNNEL_KEY === '' ) { const old = readBoxConfig().TUNNEL_KEY; if (old) cfg.TUNNEL_KEY = old; }
    if (b.TUNNEL_OFF) { cfg.TUNNEL_URL = ''; cfg.TUNNEL_KEY = ''; }
    try {
      writeFileDurable(BOX_CONFIG_FILE, JSON.stringify(cfg, null, 2));
    } catch (e) { return res.status(500).json({ error: e.message }); }
    // Jellyfin adresi açılışta okunuyor: uygulama sunucuyu kendiliğinden yeniden başlatır
    res.json({ ok: true, restarting: true });
    setTimeout(() => process.exit(0), 300);
  });
}

// ---- State (kalıcı ayarlar) ----
// Sürüm: GitHub Actions imajı oluştururken tarih ve commit kısaltmasını verir
app.get('/api/version', (req, res) => res.json({ version: process.env.APP_VERSION || 'dev' }));

app.get('/api/state', async (req, res) => {
  // Grup bilgisi eksik favoriler varsa tamamlanmasını kısa süre bekle
  const pending = backfillFavoriteGroups();
  if (pending) await Promise.race([pending, new Promise(r => setTimeout(r, 15000))]);
  res.json(publicState());
});

app.post('/api/state/m3u-mode', (req, res) => {
  state.iptvMode = req.body.mode === 'xtream' ? 'xtream' : 'm3u';
  saveState(state);
  res.json({ ok: true });
});

function m3uLists() { return state.m3uLists.map(l => ({ id: l.id, name: l.name, type: l.type, value: l.type === 'url' ? l.value : '' })); }
function m3uReply(res, extra) {
  syncM3uSource();
  saveState(state);
  res.json({ ok: true, m3uLists: m3uLists(), activeM3u: state.activeM3u, favorites: allFavs(), favoritesManualOrder: state.favoritesManualOrder, ...(extra || {}) });
}

app.post('/api/state/m3u-url', (req, res) => {
  const url = String(req.body.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Adres boş' });
  let l = state.m3uLists.find(x => x.type === 'url' && x.value === url);
  if (!l) {
    l = { id: newId('m'), name: String(req.body.name || '').trim() || autoName(url), type: 'url', value: url };
    state.m3uLists.push(l);
  }
  state.activeM3u = l.id;
  m3uReply(res);
});

const upload = multer({ dest: M3U_DIR });
app.post('/api/state/m3u-file', upload.single('m3ufile'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Dosya yok' });
  const id = newId('m');
  const fileName = id + '.m3u';
  fs.renameSync(req.file.path, path.join(M3U_DIR, fileName));
  const orig = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8').replace(/\.(m3u8?)$/i, '').trim();
  state.m3uLists.push({ id, name: String(req.body.name || '').trim() || orig || 'M3U dosyası', type: 'file', value: fileName });
  state.activeM3u = id;
  m3uReply(res);
});

app.post('/api/state/m3u-select', (req, res) => {
  if (!state.m3uLists.some(x => x.id === req.body.id)) return res.status(404).json({ error: 'Liste yok' });
  state.activeM3u = req.body.id;
  m3uReply(res);
});

app.post('/api/state/m3u-rename', (req, res) => {
  const l = state.m3uLists.find(x => x.id === req.body.id);
  const name = String(req.body.name || '').trim();
  if (!l || !name) return res.status(400).json({ error: 'Geçersiz' });
  l.name = name;
  m3uReply(res);
});

app.post('/api/state/m3u-delete', (req, res) => {
  const i = state.m3uLists.findIndex(x => x.id === req.body.id);
  if (i < 0) return res.status(404).json({ error: 'Liste yok' });
  const [l] = state.m3uLists.splice(i, 1);
  if (l.type === 'file') { try { fs.unlinkSync(path.join(M3U_DIR, l.value)); } catch {} }
  state.favorites = (state.favorites || []).filter(f => !(f.kind === 'm3u' && favAcct(f) === l.id));
  if (state.activeM3u === l.id) state.activeM3u = state.m3uLists.length ? state.m3uLists[0].id : '';
  m3uReply(res);
});

app.get('/api/m3u-file-content', (req, res) => {
  const l = state.m3uLists.find(x => x.id === (req.query.id || state.activeM3u) && x.type === 'file');
  const filePath = l ? path.join(M3U_DIR, l.value) : '';
  if (!l || !fs.existsSync(filePath)) return res.status(404).send('');
  res.sendFile(filePath);
});

// ---- Çoklu Xtream hesapları ----
function xtreamAccountsReply(res) {
  applyActiveXtream();
  xtreamCache.clear();
  state.xtreamCategory = null;
  saveState(state);
  res.json({
    ok: true,
    activeXtream: state.activeXtream,
    xtreamEnabled: !!XTREAM_SERVER,
    xtreamAccounts: publicState().xtreamAccounts,
    favorites: allFavs()
  });
}

app.post('/api/state/xtream-add', async (req, res) => {
  const b = req.body || {};
  let server = String(b.server || '').trim().replace(/\/+$/, '');
  const username = String(b.username || '').trim();
  const password = String(b.password || '').trim();
  if (!server || !username || !password) return res.status(400).json({ error: 'Sunucu, kullanıcı adı ve şifre gerekli' });
  if (!/^https?:\/\//i.test(server)) server = 'http://' + server;
  try {
    const r = await fetch(`${server}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`, { signal: AbortSignal.timeout(12000) });
    const j = await r.json();
    if (!j || !j.user_info || Number(j.user_info.auth) === 0) return res.status(400).json({ error: 'Giriş başarısız: kullanıcı adı veya şifre yanlış' });
  } catch (e) {
    return res.status(400).json({ error: 'Sunucuya ulaşılamadı: ' + e.message });
  }
  let a = state.xtreamAccounts.find(x => x.server === server && x.username === username);
  if (a) { a.password = password; if (String(b.name || '').trim()) a.name = String(b.name).trim(); }
  else {
    a = { id: newId('x'), name: String(b.name || '').trim() || autoName(server), server, username, password };
    state.xtreamAccounts.push(a);
  }
  state.activeXtream = a.id;
  xtreamAccountsReply(res);
});

app.post('/api/state/xtream-select', (req, res) => {
  if (!state.xtreamAccounts.some(x => x.id === req.body.id)) return res.status(404).json({ error: 'Hesap yok' });
  state.activeXtream = req.body.id;
  xtreamAccountsReply(res);
});

app.post('/api/state/xtream-rename', (req, res) => {
  const a = state.xtreamAccounts.find(x => x.id === req.body.id);
  const name = String(req.body.name || '').trim();
  if (!a || !name) return res.status(400).json({ error: 'Geçersiz' });
  a.name = name;
  saveState(state);
  res.json({ ok: true, xtreamAccounts: publicState().xtreamAccounts });
});

app.post('/api/state/xtream-delete', (req, res) => {
  const i = state.xtreamAccounts.findIndex(x => x.id === req.body.id);
  if (i < 0) return res.status(404).json({ error: 'Hesap yok' });
  const [a] = state.xtreamAccounts.splice(i, 1);
  state.favorites = (state.favorites || []).filter(f => !(f.kind === 'xtream' && favAcct(f) === a.id));
  if (state.activeXtream === a.id) state.activeXtream = state.xtreamAccounts.length ? state.xtreamAccounts[0].id : '';
  xtreamAccountsReply(res);
});

// Arayüz durumu: son açık sekme, radyo görünümü (sayfa yeniden açılınca kaldığı yerden)
app.post('/api/state/ui', (req, res) => {
  const b = req.body || {};
  state.ui = state.ui && typeof state.ui === 'object' ? state.ui : {};
  if (typeof b.tab === 'string' && /^[a-z]{2,20}$/.test(b.tab)) state.ui.tab = b.tab;
  if (b.radio && typeof b.radio === 'object') {
    state.ui.radio = { view: ['fav', 'top', 'tags'].includes(b.radio.view) ? b.radio.view : 'fav',
      tag: String(b.radio.tag || '').slice(0, 60), scope: b.radio.scope === 'world' ? 'world' : 'tr' };
  }
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/state/last-channel', (req, res) => {
  const b = req.body || {};
  const prev = state.lastChannel || {};
  // Hangi listeden izlendi (fav / all / g:grup); gönderilmezse aynı kanal için öncekini koru
  const list = typeof b.list === 'string' ? b.list.slice(0, 200) : (prev.url === b.url ? prev.list || '' : '');
  state.lastChannel = { name: b.name || '', url: b.url || '', list };
  if (b.xtream) Object.assign(state.lastChannel, { xtream: true, tsUrl: b.tsUrl || '', key: b.key || '' });
  saveState(state);
  res.json({ ok: true });
});

// ---- Cihaz teşhis kaydı: oynatıcıdaki olaylar sunucu loguna yazılır (docker logs ile okunur) ----
app.post('/api/client-log', (req, res) => {
  const b = req.body || {};
  const dev = String(b.dev || '?').slice(0, 40);
  (Array.isArray(b.lines) ? b.lines : []).slice(0, 100).forEach(l => console.log(`[cihaz ${dev}] ${String(l).slice(0, 300)}`));
  res.json({ ok: true });
});

// ---- Favoriler (Xtream canlı + M3U) ----
// Xtream kategorisinin sağlayıcıdaki sırası ve adı (favori gruplarını sıralamak için)
// Grubu (kategorisi) bilinmeyen Xtream favorilerini sağlayıcının kategori listesini tarayarak tamamla.
// Sadece kanal listeleri çekilir (yayın açılmaz); sonuçlar önbelleğe girer.
let favBackfillPromise = null;
function backfillFavoriteGroups() {
  if (favBackfillPromise) return favBackfillPromise;
  const missing = () => (state.favorites || []).filter(f => f.kind === 'xtream' && favVisible(f) && !f.group);
  if (!missing().length || !XTREAM_SERVER || !XTREAM_USERNAME || !XTREAM_PASSWORD) return null;
  favBackfillPromise = (async () => {
    try {
      const cats = await xtreamApi('get_live_categories');
      let found = 0;
      for (let pos = 0; pos < (cats || []).length && missing().length; pos++) {
        const c = cats[pos];
        let streams;
        try { streams = await xtreamApi('get_live_streams', { category_id: c.category_id }); } catch { continue; }
        const byKey = new Map((streams || []).map(st => ['xt-live-' + st.stream_id, st]));
        for (const f of missing()) {
          const st = byKey.get(f.id);
          if (!st) continue;
          f.group = String(c.category_id);
          f.groupName = c.category_name;
          f.groupPos = pos;
          if (Number(st.num)) f.num = Number(st.num);
          found++;
        }
      }
      // Eski sürümde grupsuz yapılmış elle sıralama artık geçersiz
      if (state.favoritesManualOrder) delete state.favoritesManualOrder['xtream|'];
      saveState(state);
      console.log(`Favori grupları tamamlandı: ${found} favori, kalan grupsuz: ${missing().length}`);
    } catch (e) {
      console.error('Favori grupları tamamlanamadı:', e.message);
    } finally {
      favBackfillPromise = null;
    }
  })();
  return favBackfillPromise;
}
setTimeout(backfillFavoriteGroups, 3000);

async function xtreamCategoryInfo(catId) {
  try {
    const cats = await xtreamApi('get_live_categories');
    const i = (cats || []).findIndex(c => String(c.category_id) === String(catId));
    return i >= 0 ? { pos: i, name: cats[i].category_name } : null;
  } catch { return null; }
}

app.post('/api/state/favorite-toggle', async (req, res) => {
  const it = (req.body && req.body.item) || {};
  if (!it.kind || !it.id) return res.status(400).json({ error: 'kind ve id gerekli' });
  state.favorites = Array.isArray(state.favorites) ? state.favorites : [];
  const scope = reqScope(it.kind, it.acct);
  const i = state.favorites.findIndex(f => f.kind === it.kind && f.id === String(it.id) && favAcct(f) === scope);
  let added;
  if (i >= 0) { state.favorites.splice(i, 1); added = false; }
  else {
    const fav = {
      kind: it.kind, id: String(it.id), acct: scope, name: String(it.name || ''), url: String(it.url || ''),
      tsUrl: String(it.tsUrl || ''), icon: String(it.icon || ''),
      num: Number.isFinite(Number(it.num)) && it.num !== null && it.num !== '' ? Number(it.num) : null,
      // Grup: Xtream kategorisi ya da M3U group-title; favoriler grup grup ve grubun kendi sırasıyla durur
      group: it.kind === 'm3u' ? scope : (it.group != null ? String(it.group) : ''), groupName: String(it.groupName || ''),
      groupPos: Number.isFinite(Number(it.groupPos)) && it.groupPos !== null && it.groupPos !== '' ? Number(it.groupPos) : null
    };
    if (fav.kind === 'xtream' && fav.group) {
      const info = await xtreamCategoryInfo(fav.group);
      if (info) { fav.groupPos = info.pos; fav.groupName = fav.groupName || info.name; }
    }
    // Aynı grupta elle sıralama yapıldıysa yeni kanal o grubun sonuna; değilse sıralamayı istemci yapar
    state.favorites.push(fav);
    added = true;
  }
  saveState(state);
  res.json({ ok: true, added, favorites: allFavs() });
});

// Yanlış listeye yazılmış M3U favorilerini düzelt: istemci listeyi yükleyince
// release = bu listeye kayıtlı ama listede olmayan kanallar (sahipsiz kalır),
// claim   = sahipsiz/eski favorilerden bu listede bulunanlar (bu listeye alınır)
app.post('/api/state/m3u-fav-fix', (req, res) => {
  const b = req.body || {};
  const list = String(b.list || '');
  if (!state.m3uLists.some(l => l.id === list)) return res.status(404).json({ error: 'Liste yok' });
  const claim = new Set((Array.isArray(b.claim) ? b.claim : []).map(String));
  const release = new Set((Array.isArray(b.release) ? b.release : []).map(String));
  let changed = 0;
  for (const f of state.favorites || []) {
    if (f.kind !== 'm3u') continue;
    const owner = favAcct(f);
    if (release.has(f.id) && owner === list) { f.acct = '?'; f.group = '?'; changed++; }
    else if (claim.has(f.id) && (!f.acct || f.acct === '?' || !state.m3uLists.some(l => l.id === owner))) {
      if (state.favorites.some(g => g !== f && g.kind === 'm3u' && g.id === f.id && favAcct(g) === list)) continue;
      f.acct = list; f.group = list; changed++;
    }
  }
  if (changed) saveState(state);
  res.json({ ok: true, changed, favorites: allFavs() });
});

// Favorilerin elle sıralanması (basılı tut + sürükle) — bir grubun içinde
app.post('/api/state/favorites-order', (req, res) => {
  const b = req.body || {};
  const kind = String(b.kind || '');
  const group = String(b.group || '');
  const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
  if (!kind || !ids.length) return res.status(400).json({ error: 'kind ve ids gerekli' });
  const scope = reqScope(kind, b.acct);
  const match = f => f.kind === kind && favAcct(f) === scope && (f.group || '') === group;
  const positions = [];
  state.favorites.forEach((f, i) => { if (match(f)) positions.push(i); });
  const byId = new Map(positions.map(i => [state.favorites[i].id, state.favorites[i]]));
  const ordered = ids.map(id => byId.get(id)).filter(Boolean);
  positions.forEach(i => { const f = state.favorites[i]; if (!ids.includes(f.id)) ordered.push(f); });
  const next = state.favorites.slice();
  positions.forEach((pos, k) => { next[pos] = ordered[k]; });
  state.favorites = next;
  state.favoritesManualOrder = { ...(state.favoritesManualOrder || {}), [kind + '|' + group]: true };
  saveState(state);
  res.json({ ok: true, favorites: allFavs(), favoritesManualOrder: state.favoritesManualOrder });
});

app.post('/api/state/xtream-category', (req, res) => {
  const b = req.body || {};
  state.xtreamCategory = b.id ? { section: b.section || 'live', id: String(b.id), name: b.name || '' } : null;
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/state/xtream-section', (req, res) => {
  state.xtreamSection = req.body.section || 'live';
  saveState(state);
  res.json({ ok: true });
});

// Kutuya kopyalarken son seçilen hedef klasör
app.post('/api/state/copy-dest', (req, res) => {
  state.copyDest = String((req.body || {}).path || '');
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/state/mediaplayer-path', (req, res) => {
  state.mediaPlayerLastPath = req.body.path || '';
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/state/resume-mediaplayer', (req, res) => {
  state.resumeMediaPlayer = {
    path: req.body.path,
    position: req.body.position,
    label: req.body.label || req.body.path
  };
  saveState(state);
  res.json({ ok: true });
});

// Film kaldığı yer (her film ayrı): { url: { position, duration, label, t } }
app.post('/api/state/resume-movie', (req, res) => {
  const b = req.body || {};
  const url = String(b.url || '');
  if (!url) return res.status(400).json({ error: 'url gerekli' });
  state.resumeMovies = state.resumeMovies && typeof state.resumeMovies === 'object' ? state.resumeMovies : {};
  const pos = Number(b.position) || 0;
  const dur = Number(b.duration) || 0;
  if (b.done || pos < 10 || (dur && pos > dur - 90)) delete state.resumeMovies[url];
  else state.resumeMovies[url] = { position: Math.round(pos), duration: Math.round(dur), label: String(b.label || ''), t: Date.now() };
  const keys = Object.keys(state.resumeMovies);
  if (keys.length > 300) keys.sort((a, c) => state.resumeMovies[a].t - state.resumeMovies[c].t)
    .slice(0, keys.length - 300).forEach(k => delete state.resumeMovies[k]);
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/state/resume-xtream', (req, res) => {
  state.resumeXtream = {
    url: req.body.url,
    position: req.body.position,
    label: req.body.label || ''
  };
  saveState(state);
  res.json({ ok: true });
});

// ---- Müzik kütüphanesi ----
// Kullanıcının seçtiği klasörler (dahili hafıza / SD kart / sunucu medya klasörü) taranır:
// şarkılar, klasör kapakları (cover.jpg, folder.jpg…) ve çalma listeleri (.m3u, .m3u8, .pls).
// Kütüphane DATA_DIR/music-index.json'da saklanır; açılışta arka planda yeniden taranır.
const MUSIC_AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.weba', '.mp4a']);
const MUSIC_PLAYLIST_EXT = new Set(['.m3u', '.m3u8', '.pls']);
const MUSIC_COVER_RE = /^(cover|folder|front|album|albumart(small|large)?|albumartsmall)\.(jpe?g|png|webp)$/i;
const MUSIC_SKIP_DIRS = new Set(['android', 'lost.dir', '$recycle.bin', 'system volume information', '.thumbnails']);
const MUSIC_INDEX_FILE = path.join(DATA_DIR, 'music-index.json');
const MUSIC_MAX_DEPTH = 25;

// Eşleştirme anahtarı: büyük/küçük harf ve Unicode biçimi (Mac'te "ü" iki karakter olabiliyor) farkı yok sayılır
function musicKey(s) { return String(s).normalize('NFC').toLocaleLowerCase('tr'); }

function loadMusicIndex() {
  try { return JSON.parse(fs.readFileSync(MUSIC_INDEX_FILE, 'utf-8')); } catch { return null; }
}
let musicIndex = loadMusicIndex();
let musicScan = null; // tarama sürüyorsa { found, startedAt }
let musicScanAgain = false;

function musicFolders() { return Array.isArray(state.musicFolders) ? state.musicFolders : []; }

// Cihazdaki mutlak yol -> kütüphanedeki sanal yol ("SD Kart/Muzik/a.mp3")
function musicAbsToVirtual(abs) {
  abs = path.normalize(abs);
  if (BOX && !process.env.MEDIA_ROOT) {
    for (const r of boxMediaRoots()) {
      if (abs === r.dir) return r.name;
      if (abs.startsWith(r.dir + '/')) return r.name + '/' + abs.slice(r.dir.length + 1);
    }
    // Android'in diğer adları: /sdcard, /mnt/sdcard, /storage/self/primary -> dahili hafıza
    const m = abs.match(/^\/(?:sdcard|mnt\/sdcard|storage\/self\/primary|storage\/emulated\/legacy)(\/.*)?$/);
    if (m) return musicAbsToVirtual(path.join(process.env.BOX_INTERNAL_STORAGE || '/storage/emulated/0', m[1] || ''));
    return null;
  }
  const root = path.normalize(MEDIA_ROOT);
  if (abs.startsWith(root + '/')) return abs.slice(root.length + 1);
  return null;
}

async function musicWalk(virtDir, absDir, depth, out) {
  if (depth > MUSIC_MAX_DEPTH) return;
  let entries;
  try { entries = await fs.promises.readdir(absDir, { withFileTypes: true }); } catch { return; }
  const dirIdx = out.dirs.length;
  let hasTrack = false;
  let cover = '';
  const subdirs = [];
  for (const e of entries) {
    const name = e.name;
    if (name.startsWith('.')) continue;
    let isDir = e.isDirectory();
    let isFile = e.isFile();
    if (e.isSymbolicLink()) {
      try { const st = await fs.promises.stat(path.join(absDir, name)); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
    }
    if (isDir) {
      if (!MUSIC_SKIP_DIRS.has(name.toLowerCase())) subdirs.push(name);
      continue;
    }
    if (!isFile) continue;
    const ext = path.extname(name).toLowerCase();
    if (MUSIC_AUDIO_EXT.has(ext)) {
      if (!hasTrack) { out.dirs.push(virtDir); hasTrack = true; }
      out.tracks.push([dirIdx, name]);
      musicScan.found++;
    } else if (MUSIC_PLAYLIST_EXT.has(ext)) {
      out.playlistFiles.push(virtDir + '/' + name);
    } else if (!cover && MUSIC_COVER_RE.test(name)) {
      cover = name;
    }
  }
  if (hasTrack && cover) out.covers[dirIdx] = cover;
  subdirs.sort((a, b) => a.localeCompare(b, 'tr'));
  for (const d of subdirs) await musicWalk(virtDir + '/' + d, path.join(absDir, d), depth + 1, out);
}

// Çalma listesi satırını kütüphanedeki şarkıya eşle
function musicParsePlaylist(virtPath, text, lookup) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const isPls = virtPath.toLowerCase().endsWith('.pls');
  const plDir = path.posix.dirname(virtPath);
  const out = [];
  let title = '';
  for (let raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    if (isPls) {
      const m = line.match(/^File\d+\s*=\s*(.+)$/i);
      if (!m) continue;
      line = m[1].trim();
    } else {
      if (line.startsWith('#')) {
        const t = line.match(/^#PLAYLIST:\s*(.+)$/i);
        if (t) title = t[1].trim();
        continue;
      }
    }
    if (/^[a-z]+:\/\//i.test(line) && !/^file:\/\//i.test(line)) continue; // internet adresleri: çevrimdışı değil
    line = line.replace(/^file:\/\//i, '');
    try { line = decodeURIComponent(line); } catch {}
    line = line.replace(/\\/g, '/');
    let cand = null;
    if (line.startsWith('/')) cand = musicAbsToVirtual(line);
    else if (!/^[a-z]:\//i.test(line)) cand = path.posix.normalize(path.posix.join(plDir, line));
    let idx = cand != null ? lookup.byPath.get(musicKey(cand)) : undefined;
    if (idx === undefined) {
      // Başka bir bilgisayarda yapılmış liste (C:\Muzik\…): son iki parça, sonra dosya adı
      const parts = line.split('/').filter(Boolean);
      if (parts.length >= 2) idx = lookup.byTail2.get(musicKey(parts[parts.length - 2] + '/' + parts[parts.length - 1]));
      if (idx === undefined && parts.length) {
        const byName = lookup.byName.get(musicKey(parts[parts.length - 1]));
        if (byName !== undefined && byName !== -1) idx = byName;
      }
    }
    if (idx !== undefined) out.push(idx);
  }
  return { name: title || path.posix.basename(virtPath).replace(/\.(m3u8?|pls)$/i, ''), path: virtPath, tracks: out };
}

let musicMissingRetries = 0;
async function musicRunScan() {
  if (musicScan) { musicScanAgain = true; return; }
  musicScan = { found: 0, startedAt: Date.now() };
  try {
    const out = { dirs: [], tracks: [], covers: {}, playlistFiles: [] };
    const seen = new Set();
    // Açılışta SD kart birkaç saniye geç bağlanabiliyor: seçili klasörlerden biri henüz yoksa eski listeyi
    // silme, 15 sn sonra tekrar dene (en fazla ~5 dk)
    const missing = musicFolders().filter(f => { try { return !fs.statSync(safeResolve(f)).isDirectory(); } catch { return true; } });
    if (missing.length && musicMissingRetries < 20) {
      musicMissingRetries++;
      if (musicMissingRetries === 1) console.log('Müzik: klasör henüz yok (SD kart bağlanıyor olabilir), bekleniyor: ' + missing.join(', '));
      setTimeout(musicRunScan, 15000);
      return;
    }
    musicMissingRetries = 0;
    for (const f of musicFolders()) {
      let abs;
      try { abs = safeResolve(f); } catch { continue; }
      const norm = String(f).split('/').filter(Boolean).join('/');
      // İç içe seçilmiş klasörleri iki kere tarama
      if ([...seen].some(s => norm === s || norm.startsWith(s + '/'))) continue;
      seen.add(norm);
      await musicWalk(norm, abs, 0, out);
    }
    const byPath = new Map(), byTail2 = new Map(), byName = new Map();
    out.tracks.forEach(([d, n], i) => {
      const dir = out.dirs[d];
      const p = musicKey(dir + '/' + n);
      byPath.set(p, i);
      const last = dir.split('/').pop();
      byTail2.set(musicKey(last + '/' + n), i);
      const k = musicKey(n);
      byName.set(k, byName.has(k) ? -1 : i); // aynı adlı birden çok dosya varsa adla eşleme yapma
    });
    const playlists = [];
    for (const pf of out.playlistFiles) {
      try {
        const text = await fs.promises.readFile(safeResolve(pf), 'utf-8');
        const pl = musicParsePlaylist(pf, text, { byPath, byTail2, byName });
        if (pl.tracks.length) playlists.push(pl);
      } catch {}
    }
    playlists.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
    musicIndex = {
      version: 1, folders: musicFolders().slice(), scannedAt: Date.now(),
      dirs: out.dirs, tracks: out.tracks, covers: out.covers, playlists
    };
    try { writeFileDurable(MUSIC_INDEX_FILE, JSON.stringify(musicIndex)); } catch (e) { console.error('Müzik kütüphanesi kaydedilemedi:', e.message); }
    // "Kapak yok" işaretlerini sil: yeni eklenen / etiketlenen şarkıların kapağı tekrar aransın
    try { for (const f of fs.readdirSync(path.join(DATA_DIR, 'covers'))) if (f.endsWith('.none')) fs.unlinkSync(path.join(DATA_DIR, 'covers', f)); } catch {}
    console.log(`Müzik: ${out.tracks.length} şarkı, ${playlists.length} liste (${Math.round((Date.now() - musicScan.startedAt) / 1000)} sn)`);
  } catch (e) {
    console.error('Müzik taraması hatası:', e.message);
  } finally {
    musicScan = null;
    if (musicScanAgain) { musicScanAgain = false; setImmediate(musicRunScan); }
  }
}
// Açılışta yeniden tara (SD kart değişmiş, yeni şarkı eklenmiş olabilir)
if (musicFolders().length) setTimeout(musicRunScan, 4000);

function musicStatus() {
  return {
    folders: musicFolders(),
    scanning: musicScan ? { found: musicScan.found } : null,
    scannedAt: musicIndex ? musicIndex.scannedAt : 0,
    count: musicIndex ? musicIndex.tracks.length : 0,
    playlists: musicIndex ? musicIndex.playlists.length : 0
  };
}
// Albüm kapağı: klasörde cover.jpg yoksa şarkıların içine gömülü kapak (MP3 ID3, FLAC, M4A).
// Klasör başına bir kez çıkarılır ve DATA_DIR/covers'ta saklanır (yoksa "yok" diye işaretlenir).
const { extractCover } = require(path.join(__dirname, 'cover-art.js'));
const COVER_DIR = path.join(DATA_DIR, 'covers');
app.get('/api/music/art', async (req, res) => {
  try {
    // ?path=<şarkı>: o şarkının kendi gömülü kapağı. ?dir=<klasör>: klasördeki ilk kapaklı şarkı (eski)
    const track = String(req.query.path || '');
    const dir = track ? path.posix.dirname(track) : String(req.query.dir || '');
    if (!musicIndex || !dir) return res.status(404).end();
    // Şarkının kapağı dosyanın değiştirilme zamanına bağlı: sonradan kapak gömülürse yeniden okunur
    let ver = '';
    if (track) { try { const st = fs.statSync(safeResolve(track)); ver = '|' + st.mtimeMs + '|' + st.size; } catch {} }
    const key = crypto.createHash('sha1').update((track ? 't|' + track : dir) + ver).digest('hex');
    fs.mkdirSync(COVER_DIR, { recursive: true });
    res.setHeader('Cache-Control', 'no-cache');
    const send = (file, mime) => {
      res.setHeader('Content-Type', mime);
      return res.sendFile(file);
    };
    for (const [ext, mime] of [['jpg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp'], ['gif', 'image/gif']]) {
      const f = path.join(COVER_DIR, key + '.' + ext);
      if (fs.existsSync(f)) return send(f, mime);
    }
    if (fs.existsSync(path.join(COVER_DIR, key + '.none'))) return res.status(404).end();
    const di = musicIndex.dirs.indexOf(dir);
    let names = di < 0 ? [] : musicIndex.tracks.filter(t => t[0] === di).map(t => t[1]);
    // Yalnızca kütüphanedeki şarkılar okunur
    names = track ? names.filter(n => n === path.posix.basename(track)) : names.slice(0, 6);
    for (const n of names) {
      let file;
      try { file = safeResolve(dir + '/' + n); } catch { continue; }
      const c = await extractCover(file);
      if (c) {
        const ext = c.mime === 'image/png' ? 'png' : c.mime === 'image/webp' ? 'webp' : c.mime === 'image/gif' ? 'gif' : 'jpg';
        const out = path.join(COVER_DIR, key + '.' + ext);
        fs.writeFileSync(out, c.data);
        return send(out, c.mime);
      }
    }
    fs.writeFileSync(path.join(COVER_DIR, key + '.none'), '');
    res.status(404).end();
  } catch (e) {
    res.status(404).end();
  }
});
app.get('/api/music/status', (req, res) => res.json(musicStatus()));
app.get('/api/music/library', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const idx = musicIndex && JSON.stringify(musicIndex.folders) === JSON.stringify(musicFolders()) ? musicIndex : null;
  res.json({
    ...musicStatus(),
    dirs: idx ? idx.dirs : [], tracks: idx ? idx.tracks : [], covers: idx ? idx.covers : {},
    playlists: idx ? idx.playlists : []
  });
});
app.post('/api/music/folders', (req, res) => {
  const list = Array.isArray(req.body && req.body.folders) ? req.body.folders : [];
  const clean = [];
  for (const f of list) {
    const norm = String(f || '').split('/').filter(Boolean).join('/');
    if (!norm || clean.includes(norm)) continue;
    try { if (fs.statSync(safeResolve(norm)).isDirectory()) clean.push(norm); } catch {}
  }
  state.musicFolders = clean;
  saveState(state);
  if (!clean.length) {
    musicIndex = null;
    try { fs.unlinkSync(MUSIC_INDEX_FILE); } catch {}
  } else musicRunScan();
  res.json({ ok: true, ...musicStatus() });
});
app.post('/api/music/rescan', (req, res) => { musicRunScan(); res.json({ ok: true, ...musicStatus() }); });
// Çalan şarkı, konum, karıştır/tekrarla, hangi listeden çalındığı (kaldığı yerden devam)
app.post('/api/state/music', (req, res) => {
  const b = req.body || {};
  const prev = state.musicNow || {};
  state.musicNow = {
    path: String(b.path || ''),
    position: Math.max(0, Number(b.position) || 0),
    ctx: b.ctx && typeof b.ctx === 'object' ? { type: String(b.ctx.type || ''), key: String(b.ctx.key || '') } : null,
    shuffle: !!b.shuffle,
    repeat: ['off', 'all', 'one'].includes(b.repeat) ? b.repeat : 'all',
    volume: Math.min(1, Math.max(0, Number(b.volume == null ? 1 : b.volume))),
    pos: Math.max(0, parseInt(b.pos, 10) || 0)
  };
  // Karışık sıra: gönderildiyse sakla, gönderilmediyse öncekini koru (yalnızca değişince gelir)
  if (b.order !== undefined) {
    const ok = Array.isArray(b.order) && b.order.length <= 50000 && b.order.every(n => Number.isInteger(n) && n >= 0);
    state.musicNow.order = b.shuffle && ok ? b.order : null;
    state.musicNow.qsig = b.shuffle && ok ? String(b.qsig || '').slice(0, 64) : '';
  } else if (b.shuffle && prev.order) {
    state.musicNow.order = prev.order;
    state.musicNow.qsig = prev.qsig;
  }
  saveState(state);
  res.json({ ok: true });
});

// ---- Sesli kitaplar ----
// Seçilen klasörler (sunucuda farklı diskler / kutuda dahili hafıza, SD kart) taranır. Bir kitap:
//  - içinde ses dosyaları olan klasör (dosyalar bölümler; "CD1", "Disk 2", "Bölüm 3" alt klasörleri de aynı kitabın parçası)
//  - ya da tek bir .m4b dosyası (bölümleri dosyanın içinde)
// Kapak: klasördeki cover.jpg/folder.jpg (ya da tek resim), yoksa dosyanın içine gömülü kapak.
// Her kitabın kaldığı yer (bölüm + saniye + hız) state.bookProgress'te: sunucuda sunucuya, kutuda kutuya kaydedilir.
const BOOK_AUDIO_EXT = new Set([...MUSIC_AUDIO_EXT, '.m4b']);
const BOOK_DISC_RE = /^(cd|disc|disk|part|parça|parca|kısım|kisim|bölüm|bolum|cilt)[\s._-]*\d+/i;
const BOOK_IMG_RE = /\.(jpe?g|png|webp)$/i;
const BOOK_INDEX_FILE = path.join(DATA_DIR, 'book-index.json');
function bookFolders() { return Array.isArray(state.bookFolders) ? state.bookFolders : []; }
function bookCmp(a, b) { return a.localeCompare(b, 'tr', { numeric: true, sensitivity: 'base' }); }
function bookIdOf(p) { return require('crypto').createHash('sha1').update(musicKey(p)).digest('hex').slice(0, 16); }
let bookIndex = (() => { try { return JSON.parse(fs.readFileSync(BOOK_INDEX_FILE, 'utf-8')); } catch { return null; } })();
let bookScan = null, bookScanAgain = false, bookMissingRetries = 0;

async function bookListDir(absDir) {
  const dirs = [], files = [];
  let entries;
  try { entries = await fs.promises.readdir(absDir, { withFileTypes: true }); } catch { return { dirs, files }; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    let isDir = e.isDirectory(), isFile = e.isFile();
    if (e.isSymbolicLink()) {
      try { const st = await fs.promises.stat(path.join(absDir, e.name)); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
    }
    if (isDir && !MUSIC_SKIP_DIRS.has(e.name.toLowerCase())) dirs.push(e.name);
    else if (isFile) files.push(e.name);
  }
  dirs.sort(bookCmp); files.sort(bookCmp);
  return { dirs, files };
}
const bookIsAudio = n => BOOK_AUDIO_EXT.has(path.extname(n).toLowerCase());
const bookCoverIn = files => files.find(n => MUSIC_COVER_RE.test(n)) || (files.filter(n => BOOK_IMG_RE.test(n)).length === 1 ? files.find(n => BOOK_IMG_RE.test(n)) : '');

async function bookWalk(virtDir, absDir, depth, out) {
  if (depth > MUSIC_MAX_DEPTH) return;
  const { dirs, files } = await bookListDir(absDir);
  const audio = files.filter(bookIsAudio);
  const cover = bookCoverIn(files);
  const parent = path.posix.basename(path.posix.dirname(virtDir));
  // Alt başlık: klasör kitabında üst klasör (çoğu zaman yazar), .m4b'de bulunduğu klasör
  const add = (p, title, tracks, cov, sub) => {
    out.push({ id: bookIdOf(p), path: p, dir: virtDir, title, sub: sub && sub !== '.' ? sub : '', tracks, cover: cov || '' });
    bookScan.found++;
  };
  // Tek dosyalık kitaplar (.m4b): her biri ayrı kitap
  for (const n of audio.filter(n => path.extname(n).toLowerCase() === '.m4b')) add(virtDir + '/' + n, n.replace(/\.m4b$/i, ''), [n], cover, path.posix.basename(virtDir));
  // Diğer ses dosyaları + CD1/CD2… alt klasörleri: tek kitap
  const tracks = audio.filter(n => path.extname(n).toLowerCase() !== '.m4b');
  let cov = cover;
  const others = [];
  for (const d of dirs) {
    if (!BOOK_DISC_RE.test(d)) { others.push(d); continue; }
    const sub = await bookListDir(path.join(absDir, d));
    const a = sub.files.filter(n => bookIsAudio(n) && path.extname(n).toLowerCase() !== '.m4b');
    if (!a.length) { others.push(d); continue; }
    tracks.push(...a.map(n => d + '/' + n));
    if (!cov && bookCoverIn(sub.files)) cov = d + '/' + bookCoverIn(sub.files);
  }
  if (tracks.length) add(virtDir, path.posix.basename(virtDir), tracks, cov, parent);
  for (const d of others) await bookWalk(virtDir + '/' + d, path.join(absDir, d), depth + 1, out);
}

async function bookRunScan() {
  if (bookScan) { bookScanAgain = true; return; }
  bookScan = { found: 0, startedAt: Date.now() };
  try {
    // SD kart / disk geç bağlanabilir: seçili klasör yoksa eski listeyi silme, sonra tekrar dene
    const missing = bookFolders().filter(f => { try { return !fs.statSync(safeResolve(f)).isDirectory(); } catch { return true; } });
    if (missing.length && bookMissingRetries < 20) {
      bookMissingRetries++;
      setTimeout(bookRunScan, 15000);
      return;
    }
    bookMissingRetries = 0;
    const out = [];
    const seen = [];
    for (const f of bookFolders()) {
      const norm = String(f).split('/').filter(Boolean).join('/');
      if (seen.some(s => norm === s || norm.startsWith(s + '/'))) continue;
      seen.push(norm);
      let abs;
      try { abs = safeResolve(norm); } catch { continue; }
      await bookWalk(norm, abs, 0, out);
    }
    out.sort((a, b) => bookCmp(a.title, b.title));
    bookIndex = { version: 1, folders: bookFolders().slice(), scannedAt: Date.now(), books: out };
    try { writeFileDurable(BOOK_INDEX_FILE, JSON.stringify(bookIndex)); } catch (e) { console.error('Sesli kitap listesi kaydedilemedi:', e.message); }
    console.log(`Sesli kitap: ${out.length} kitap (${Math.round((Date.now() - bookScan.startedAt) / 1000)} sn)`);
  } catch (e) {
    console.error('Sesli kitap taraması hatası:', e.message);
  } finally {
    bookScan = null;
    if (bookScanAgain) { bookScanAgain = false; setImmediate(bookRunScan); }
  }
}
if (bookFolders().length) setTimeout(bookRunScan, 6000);
function bookFind(id) { return bookIndex && bookIndex.books.find(b => b.id === id); }

app.get('/api/books/library', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const idx = bookIndex && JSON.stringify(bookIndex.folders) === JSON.stringify(bookFolders()) ? bookIndex : null;
  res.json({
    folders: bookFolders(), scanning: bookScan ? { found: bookScan.found } : null,
    books: idx ? idx.books : [], progress: state.bookProgress || {}, speed: state.bookSpeed || 1
  });
});
app.post('/api/books/folders', (req, res) => {
  const list = Array.isArray(req.body && req.body.folders) ? req.body.folders : [];
  const clean = [];
  for (const f of list) {
    const norm = String(f || '').split('/').filter(Boolean).join('/');
    if (!norm || clean.includes(norm)) continue;
    try { if (fs.statSync(safeResolve(norm)).isDirectory()) clean.push(norm); } catch {}
  }
  state.bookFolders = clean;
  saveState(state);
  if (!clean.length) { bookIndex = null; try { fs.unlinkSync(BOOK_INDEX_FILE); } catch {} }
  else bookRunScan();
  res.json({ ok: true, folders: clean });
});
app.post('/api/books/rescan', (req, res) => { bookRunScan(); res.json({ ok: true }); });
// Kaldığı yer: bölüm, saniye, hız (her kitap ayrı)
app.post('/api/books/progress', (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '');
  if (!/^[0-9a-f]{16}$/.test(id)) return res.status(400).json({ error: 'id?' });
  const speed = Math.min(3, Math.max(0.5, Math.round((Number(b.speed) || 1) * 10) / 10));
  state.bookProgress = state.bookProgress || {};
  state.bookProgress[id] = {
    track: Math.max(0, parseInt(b.track, 10) || 0),
    position: Math.max(0, Number(b.position) || 0),
    speed, done: !!b.done, updated: Date.now()
  };
  state.bookSpeed = speed;
  saveState(state);
  res.json({ ok: true });
});
// Kapak: klasördeki resim, yoksa dosyalara gömülü kapak (bir kez çıkarılır, saklanır)
app.get('/api/books/cover', async (req, res) => {
  try {
    const b = bookFind(String(req.query.id || ''));
    if (!b) return res.status(404).end();
    // "Yok" cevabı tarayıcıda saklanmasın: kapak sonradan dosyaya eklenebilir (Dedplay Stüdyo kapak ekliyor)
    res.setHeader('Cache-Control', 'no-cache');
    if (b.cover) return res.sendFile(safeResolve(b.dir + '/' + b.cover));
    // Saklanan kapak dosyanın değiştirilme zamanına bağlı: dosyaya kapak gömülünce yeniden okunur
    let ver = '';
    try { const st = fs.statSync(safeResolve(b.dir + '/' + b.tracks[0])); ver = '-' + Math.floor(st.mtimeMs).toString(36) + st.size.toString(36); } catch {}
    const key = 'bk-' + b.id + ver;
    fs.mkdirSync(COVER_DIR, { recursive: true });
    for (const [ext, m] of [['jpg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp'], ['gif', 'image/gif']]) {
      const f = path.join(COVER_DIR, key + '.' + ext);
      if (fs.existsSync(f)) { res.setHeader('Content-Type', m); return res.sendFile(f); }
    }
    if (fs.existsSync(path.join(COVER_DIR, key + '.none'))) return res.status(404).end();
    for (const t of b.tracks.slice(0, 3)) {
      let file;
      try { file = safeResolve(b.dir + '/' + t); } catch { continue; }
      const c = await extractCover(file).catch(() => null);
      if (c) {
        const ext = c.mime === 'image/png' ? 'png' : c.mime === 'image/webp' ? 'webp' : c.mime === 'image/gif' ? 'gif' : 'jpg';
        const out = path.join(COVER_DIR, key + '.' + ext);
        fs.writeFileSync(out, c.data);
        res.setHeader('Content-Type', c.mime);
        return res.sendFile(out);
      }
    }
    fs.writeFileSync(path.join(COVER_DIR, key + '.none'), '');
    res.status(404).end();
  } catch { res.status(404).end(); }
});
// Tek dosyalık kitabın (.m4b) içindeki bölümler
const bookChapterCache = new Map();
app.get('/api/books/chapters', (req, res) => {
  const b = bookFind(String(req.query.id || ''));
  if (!b || b.tracks.length !== 1) return res.json({ chapters: [] });
  if (bookChapterCache.has(b.id)) return res.json(bookChapterCache.get(b.id));
  if (!HAS_FFMPEG) return res.json({ chapters: [] });
  let file;
  try { file = safeResolve(b.dir + '/' + b.tracks[0]); } catch { return res.json({ chapters: [] }); }
  const p = ffSpawn(FFPROBE_BIN, ['-v', 'error', '-show_chapters', '-show_entries', 'format=duration', '-of', 'json', file]);
  let o = '';
  p.stdout.on('data', d => { o += d; });
  const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 20000);
  p.on('error', () => {});
  p.on('close', () => {
    clearTimeout(timer);
    let j = {};
    try { j = JSON.parse(o); } catch {}
    const chapters = (j.chapters || []).map((c, i) => ({
      start: parseFloat(c.start_time) || 0, end: parseFloat(c.end_time) || 0,
      title: (c.tags && (c.tags.title || c.tags.TITLE)) || 'Bölüm ' + (i + 1)
    }));
    const r = { chapters, duration: parseFloat(j.format && j.format.duration) || 0 };
    bookChapterCache.set(b.id, r);
    res.json(r);
  });
});

// ---- İnternet radyosu (radio.js) ----
require('./radio')(app, { getState: () => state, saveState: () => saveState(state), newId, DATA_DIR });

// ---- Dosyalar: uzak kaynaklar (dedplay, SMB, Google Drive), kopyalama, yükleme ----
const srcCtx = { DATA_DIR, safeResolve, mime, isBox: BOX, mediaRoots: boxMediaRoots, dashcam,
  // Kutu: uzaktan erişim sunucusu (dedplay) dosya gönderme hedefi olarak
  tunnelTarget: () => { if (!BOX) return null; const c = readBoxConfig(); return c.TUNNEL_URL && c.TUNNEL_KEY ? { id: 'tunnel', type: 'tp', name: 'dedplay', url: c.TUNNEL_URL, boxKey: c.TUNNEL_KEY } : null; } };
// Kutu: yeni/değişen dosyaları Android'in dosya dizinine (MediaStore) kaydet, diğer uygulamaların dosya seçicisi görsün
if (BOX) srcCtx.mediaScan = paths => {
  const body = Buffer.from(JSON.stringify({ paths }));
  const r = require('http').request({ host: '127.0.0.1', port: parseInt(process.env.BOX_DEVICE_PORT || '8081', 10), path: '/media/scan',
    method: 'POST', timeout: 5000, headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, up => up.resume());
  r.on('error', () => {}); r.on('timeout', () => r.destroy());
  r.end(body);
};
let musicRescanTimer = null, bookRescanTimer = null;
// Kopyalama/yükleme/silmeden sonra: müzik klasörlerinden birini etkilediyse kütüphaneyi yenile
srcCtx.onCopied = dest => {
  const d = String(dest || '').split('/').filter(Boolean).join('/');
  const hit = list => list.some(f => d === f || d.startsWith(f + '/') || f.startsWith(d + '/'));
  if (hit(bookFolders())) { clearTimeout(bookRescanTimer); bookRescanTimer = setTimeout(bookRunScan, 3000); }
  if (!hit(musicFolders())) return;
  clearTimeout(musicRescanTimer);
  musicRescanTimer = setTimeout(musicRunScan, 3000);
};
require(path.join(__dirname, 'sources.js'))(app, srcCtx);

// ---- Dashcam: "Kaydet" (kameranın son döngü kaydı kutuya) ve kaydedilenler ----
// Kamera 1 dakikalık dosyalar yazıyor; en yenisi henüz yazılıyor. Kaydet: bir önceki (tamamlanmış) dosya hemen,
// yazılmakta olan dosya da bitince (yeni dosya başlayınca) kutudaki "Dashcam" klasörüne kopyalanır.
const dashcamSaveDir = () => BOX && !process.env.MEDIA_ROOT
  ? ((boxMediaRoots()[0] || {}).name || 'Dahili Hafıza') + '/Dashcam'
  : 'Dashcam';
function dashcamQueue(name, folder) {
  const dest = dashcamSaveDir();
  const dir = safeResolve(dest);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(path.join(dir, name))) return null;   // zaten kayıtlı
  if (srcCtx.jobList().some(j => j.name === name && j.dest === dest && (j.status === 'queued' || j.status === 'running'))) return null;
  return srcCtx.queueCopy('@dashcam/' + (folder || dashcam.FOLDERS[0]).name + '/' + name, dest, name);
}
const dashcamWaiting = new Set();
app.post('/api/dashcam/save', async (req, res) => {
  if (!dashcam.enabled()) return res.status(503).json({ error: 'Kamera anahtarı ayarlı değil' });
  const b = req.body || {};
  // Listeden seçilen tek dosya: { type: record|event|bt_video, name }
  if (b.name) {
    const folder = dashcam.FOLDERS.find(f => f.type === b.type) || dashcam.FOLDERS[0];
    if (!/^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i.test(String(b.name))) return res.status(400).json({ error: 'Dosya adı hatalı' });
    try {
      const j = dashcamQueue(String(b.name), folder);
      return res.json({ ok: true, folder: dashcamSaveDir(), queued: j ? [b.name] : [], waiting: null, already: !j });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }
  try {
    dashcam.pauseFor(20000);   // canlı görüntüyü kapat: kamera canlı yayın sırasında dosya vermekte zorlanıyor
    await new Promise(r => setTimeout(r, 1500));
    const list = await dashcam.listFiles('record', 3);
    if (!list.length) return res.status(404).json({ error: 'Kamerada kayıt yok' });
    const [cur, prev] = list;
    const queued = [];
    if (prev && dashcamQueue(prev.name)) queued.push(prev.name);
    // Yazılmakta olan dosya: yenisi başlayınca kopyala (en çok ~3 dk bekle)
    if (cur && !dashcamWaiting.has(cur.name)) {
      dashcamWaiting.add(cur.name);
      const until = Date.now() + 3 * 60 * 1000;
      const check = async () => {
        try {
          const l = await dashcam.listFiles('record', 3);
          if (l.length && l[0].name !== cur.name) { dashcamWaiting.delete(cur.name); dashcamQueue(cur.name); return; }
        } catch (e) { console.log('Dashcam kaydet: ' + e.message); }
        if (Date.now() < until) setTimeout(check, 15000);
        else { dashcamWaiting.delete(cur.name); dashcamQueue(cur.name); }   // bitmediyse olduğu kadarıyla
      };
      setTimeout(check, 15000);
    }
    res.json({ ok: true, folder: dashcamSaveDir(), queued, waiting: cur ? cur.name : null });
  } catch (e) { res.status(503).json({ error: e.message }); }
});
// Kutuya kaydedilen kaydı dedplay sunucusuna gönder (kutuda "Tesla Player sunucusu" kaynağı ekli olmalı)
const dashcamUploadDest = () => { const t = (srcCtx.uploadTargets ? srcCtx.uploadTargets() : [])[0]; return t ? '@' + t.id + '/Dashcam' : null; };
app.post('/api/dashcam/upload', (req, res) => {
  const name = String((req.body || {}).name || '');
  if (!/^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i.test(name)) return res.status(400).json({ error: 'Dosya adı hatalı' });
  const dest = dashcamUploadDest();
  if (!dest) return res.status(400).json({ error: 'Kutunun uzaktan erişimi (dedplay sunucusu) ayarlı değil' });
  const src = dashcamSaveDir() + '/' + name;
  try { safeResolve(src); if (!fs.existsSync(safeResolve(src))) throw new Error('Kayıt kutuda yok'); } catch (e) { return res.status(404).json({ error: e.message }); }
  if (srcCtx.jobList().some(j => j.src === src && j.dest === dest && (j.status === 'queued' || j.status === 'running'))) return res.json({ ok: true, already: true });
  srcCtx.queueCopy(src, dest, name, false, 'up');
  res.json({ ok: true });
});
// Kutuya kaydedilen kaydı sil
app.post('/api/dashcam/delete', async (req, res) => {
  const name = String((req.body || {}).name || '');
  if (!/^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i.test(name)) return res.status(400).json({ error: 'Dosya adı hatalı' });
  const src = dashcamSaveDir() + '/' + name;
  if (srcCtx.jobList().some(j => (j.src === src || (j.name === name && j.dest === dashcamSaveDir())) && (j.status === 'queued' || j.status === 'running')))
    return res.status(409).json({ error: 'Bu kayıt şu an iniyor ya da sunucuya gidiyor' });
  try { await fs.promises.unlink(safeResolve(src)); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.code === 'ENOENT' ? 'Kayıt zaten yok' : e.message }); }
});
// Kameradaki kayıtlar (seçip kutuya kaydetmek için)
app.get('/api/dashcam/files', async (req, res) => {
  if (!dashcam.enabled()) return res.status(503).json({ error: 'Kamera anahtarı ayarlı değil' });
  const folder = dashcam.FOLDERS.find(f => f.type === req.query.type) || dashcam.FOLDERS[0];
  try {
    const list = await dashcam.listFiles(folder.type, Math.min(200, Number(req.query.limit) || 40));
    res.json({ type: folder.type, name: folder.name, items: list.map(f => ({ name: f.name, size: f.size, time: f.time, ts: f.ts, reso: f.reso })) });
  } catch (e) { res.status(503).json({ error: e.message }); }
});
// ---- Dashcam oto kayıt: açıkken her biten dakika kutuya iner (istenirse sunucuya da gider), kapatınca durur ----
// Açılınca kamera 1080P'ye alınır (4K dakikası ~244 MB, indirme ~1,5 MB/sn: yetişmez), kapatınca eski çözünürlüğe döner.
// Geride kalınırsa en eski bekleyen dakikalar atlanır (en yeniler önemli). Kutuda yer azalırsa en eski oto kayıtlar silinir.
const DC_AUTO_FILE = path.join(DATA_DIR, 'dashcam-auto.json');
let dcAuto = { on: false, upload: true, since: '', prevRes: '', seen: [], files: [], uploaded: [], skipped: 0, lastError: '', startedAt: 0 };
try { Object.assign(dcAuto, JSON.parse(fs.readFileSync(DC_AUTO_FILE, 'utf-8'))); } catch {}
const dcAutoSave = () => { try { fs.writeFileSync(DC_AUTO_FILE, JSON.stringify(dcAuto)); } catch {} };
const DC_AUTO_MAX_BEHIND = 3;              // en fazla bu kadar dakika bekler; fazlası atlanır
const DC_AUTO_MIN_FREE = 3 * 1024 ** 3;     // kutuda en az 3 GB boş kalsın
let dcAutoBusy = false, dcAutoTimer = null;
let dcAutoDraining = false;
let dcAutoNewest = { name: '', at: Date.now(), kick: 0 };
// Çözünürlük değişince kamera kaydı durduruyor: birkaç saniye sonra kaydı başlat
// (Kayıt başlat komutu 513 doğrulanmadığı için otomatik gönderilmiyor; yalnızca ⚙'deki düğmeyle)
const dcKickRecord = () => {};   // kapatıldıktan sonra: inenler bitip sunucuya gidene kadar döngü sürer
function dcAutoActiveJobs(lane) {
  const dest = dashcamSaveDir();
  return srcCtx.jobList().filter(j => (j.status === 'queued' || j.status === 'running') &&
    (lane === 'up' ? j.src.startsWith(dest + '/') && j.dest.startsWith('@') : j.dest === dest));
}
async function dcAutoTick() {
  if ((!dcAuto.on && !dcAutoDraining) || dcAutoBusy || !dashcam.enabled()) return;
  dcAutoBusy = true;
  try {
    const l = dcAuto.on ? await dashcam.listFiles('record', 6) : [];
    // Kamera kaydı durduysa (en yeni dosya 100 sn'dir değişmiyor) kaydı yeniden başlat (en çok dakikada bir)
    if (dcAuto.on && l.length) {
      if (l[0].name !== dcAutoNewest.name) dcAutoNewest = { name: l[0].name, at: Date.now() };
      else if (Date.now() - dcAutoNewest.at > 150000) dcAuto.lastError = 'Kamera 2,5 dakikadır yeni kayıt yazmıyor (kayıt durmuş olabilir). Oto kaydı kapatıp kamerayı kontrol et.';
    }
    if (!dcAuto.since && l.length) { dcAuto.since = l[0].name; dcAutoSave(); }
    const done = l.slice(1).filter(f => f.name >= dcAuto.since && !dcAuto.seen.includes(f.name)).reverse();   // eskiden yeniye
    const room = Math.max(1, DC_AUTO_MAX_BEHIND - dcAutoActiveJobs('main').length);
    while (done.length > room) { const f = done.shift(); dcAuto.seen.push(f.name); dcAuto.skipped++; console.log('Dashcam oto kayıt: geride kalındı, atlandı: ' + f.name); }
    for (const f of done) {
      dcAuto.seen.push(f.name);
      if (!dcAuto.files.includes(f.name)) dcAuto.files.push(f.name);
      dashcamQueue(f.name);
    }
    // İnmiş olanları sunucuya gönder
    const up = dashcamUploadDest(), dir = safeResolve(dashcamSaveDir());
    const busyNames = new Set(dcAutoActiveJobs('main').map(j => j.name));
    if (dcAuto.upload && up) {
      for (const n of dcAuto.files) {
        if (dcAuto.uploaded.includes(n) || busyNames.has(n) || !fs.existsSync(path.join(dir, n))) continue;
        const src = dashcamSaveDir() + '/' + n;
        if (srcCtx.jobList().some(j => j.src === src && j.dest === up && j.status !== 'error' && j.status !== 'cancelled')) continue;
        srcCtx.queueCopy(src, up, n, false, 'up');
      }
      for (const j of srcCtx.jobList()) if (j.dest === up && j.status === 'done' && dcAuto.files.includes(j.name) && !dcAuto.uploaded.includes(j.name)) dcAuto.uploaded.push(j.name);
    }
    // Yer aç: en eski oto kayıtlar (sunucuya gitmişse ya da gönderme kapalıysa)
    let free = null; try { const st = await fs.promises.statfs(dir); free = st.bavail * st.bsize; } catch {}
    for (let i = 0; free != null && free < DC_AUTO_MIN_FREE && i < dcAuto.files.length; i++) {
      const n = dcAuto.files[i];
      if (busyNames.has(n) || (dcAuto.upload && up && !dcAuto.uploaded.includes(n))) continue;
      try { const fp = path.join(dir, n); const sz = fs.statSync(fp).size; fs.unlinkSync(fp); free += sz; console.log('Dashcam oto kayıt: yer açmak için silindi: ' + n); } catch {}
      dcAuto.files.splice(i, 1); i--;
    }
    dcAuto.seen = dcAuto.seen.slice(-500); dcAuto.files = dcAuto.files.slice(-2000); dcAuto.uploaded = dcAuto.uploaded.slice(-2000);
    dcAuto.lastError = '';
    if (!dcAuto.on) {
      const left = dcAutoActiveJobs('main').length + (dcAuto.upload && up ? dcAuto.files.filter(n => !dcAuto.uploaded.includes(n) && fs.existsSync(path.join(dir, n))).length : 0);
      if (!left) { dcAutoDraining = false; dcAutoLoop(false); }
    }
  } catch (e) { dcAuto.lastError = e.message; }
  dcAutoBusy = false;
  dcAutoSave();
}
// Liste isteği kameranın kaydını keser ve yeni dosya başlatır. Kamera da 60 sn'de bir kendisi yeni dosyaya geçer.
// İkisi çakışıp 2-3 sn'lik parçalar oluşmasın diye liste, bir öncekinden 56 sn sonra istenir: kesme her zaman
// kameranın kendi 60 sn'sinden önce gelir ve dosyalar ~56 sn'lik düzenli parçalar olur.
const DC_AUTO_PERIOD = 56000;
let dcAutoGen = 0;
function dcAutoLoop(on) {
  clearInterval(dcAutoTimer); clearTimeout(dcAutoTimer); dcAutoTimer = null;
  const gen = ++dcAutoGen;
  if (!on) return;
  const run = async () => {
    if (gen !== dcAutoGen) return;
    const t0 = Date.now();
    await dcAutoTick();
    if (gen !== dcAutoGen || (!dcAuto.on && !dcAutoDraining)) return;
    dcAutoTimer = setTimeout(run, Math.max(5000, DC_AUTO_PERIOD - (Date.now() - t0)));
  };
  dcAutoTimer = setTimeout(run, 1000);
}
if (dcAuto.on) setTimeout(() => dcAutoLoop(true), 20000);   // kutu yeniden başladıysa devam
function dcAutoStatus() {
  const dl = dcAutoActiveJobs('main').length, upl = dcAutoActiveJobs('up').length;
  return { on: dcAuto.on, upload: dcAuto.upload, canUpload: !!dashcamUploadDest(), saved: dcAuto.files.length, uploaded: dcAuto.uploaded.length,
    skipped: dcAuto.skipped, downloading: dl, uploading: upl, lastError: dcAuto.lastError, startedAt: dcAuto.startedAt, res: dcAuto.on ? dcAuto.res || '' : '',
    session: dashcam.sessionInfo() };
}
app.get('/api/dashcam/auto', (req, res) => res.json(dcAutoStatus()));
app.post('/api/dashcam/auto', async (req, res) => {
  const b = req.body || {};
  if (typeof b.upload === 'boolean') dcAuto.upload = b.upload;
  if (typeof b.on === 'boolean' && b.on !== dcAuto.on) {
    if (b.on) {
      if (!dashcam.enabled()) return res.status(503).json({ error: 'Kamera anahtarı ayarlı değil' });
      Object.assign(dcAuto, { on: true, since: '', seen: [], skipped: 0, lastError: '', startedAt: Date.now(), prevRes: '', res: '' });
      try {
        const cur = await dashcam.getSetting('dcr_video_resolution');
        dcAuto.res = cur || '';
        // Çözünürlük artık değiştirilmiyor: değişince kamera döngü kaydını durduruyor (2026-12-18'de görüldü)
        dcAutoNewest = { name: '', at: Date.now(), kick: 0 };
      } catch (e) { dcAuto.lastError = 'Kamera ayarı okunamadı: ' + e.message; }
      try { const l = await dashcam.listFiles('record', 2); dcAuto.since = l.length ? l[0].name : ''; } catch {}
      console.log('Dashcam oto kayıt açıldı (' + (dcAuto.res || '?') + ')');
    } else {
      // Kapat: hemen kaydet ve cevap ver (kamera cevap vermese bile oto kayıt durur); kalan işler arkada
      dcAuto.on = false;
      dcAutoSave();
      console.log('Dashcam oto kayıt kapatıldı');
      if (srcCtx.cancelJobs) srcCtx.cancelJobs(j => j.dest === dashcamSaveDir() && j.status === 'queued');   // bekleyen indirmeler iptal
      const prev = dcAuto.prevRes;
      if (prev) {
        dashcam.setSetting('dcr_video_resolution', prev)
          .then(() => { dcAuto.prevRes = ''; dcAutoSave(); console.log('Dashcam: çözünürlük geri alındı: ' + prev); })
          .catch(e => { dcAuto.lastError = 'Çözünürlük geri alınamadı (' + prev + '): ' + e.message; dcAutoSave(); });
      }
      dcAutoDraining = !!(dcAuto.upload && dashcamUploadDest());   // inmiş olanlar sunucuya gitsin
    }
    dcAutoLoop(dcAuto.on || dcAutoDraining);
  }
  dcAutoSave();
  res.json(dcAutoStatus());
});
app.get('/api/dashcam/saved', (req, res) => {
  const dest = dashcamSaveDir();
  let items = [];
  try {
    const dir = safeResolve(dest);
    items = fs.readdirSync(dir).filter(n => !n.startsWith('.') && /\.(mp4|mov|ts|jpe?g)$/i.test(n)).map(n => {
      const st = fs.statSync(path.join(dir, n));
      return { name: n, path: dest + '/' + n, size: st.size, mtime: st.mtimeMs };
    }).sort((a, b) => b.name.localeCompare(a.name));
  } catch {}
  const jobs = srcCtx.jobList().filter(j => j.dest === dest && (j.status === 'queued' || j.status === 'running' || j.status === 'error'))
    .map(j => ({ name: j.name, status: j.status, done: j.done, total: j.total, speed: j.speed, error: j.error }));
  const up = dashcamUploadDest();
  const uploads = up ? srcCtx.jobList().filter(j => j.dest === up && j.src.startsWith(dest + '/'))
    .map(j => ({ name: j.name, status: j.status, done: j.done, total: j.total, speed: j.speed, error: j.error })) : [];
  res.json({ folder: dest, items, jobs, uploads, canUpload: !!up, waiting: [...dashcamWaiting], livePaused: dashcam.livePaused(), auto: dcAutoStatus() });
});

// ---- Dosya yöneticisi (/dosya): kutunun dahili hafızası ve SD kart; boyut, tarih, boş alan, indirme ----
const FM_ALWAYS_HIDE = /^(Android|LOST\.DIR|System Volume Information|\$RECYCLE\.BIN|MIUI|Tencent|backups?|com\..+)$/i;
const FM_STD_DIRS = /^(Alarms|Audiobooks|DCIM|Documents|Download|Movies|Music|Notifications|Pictures|Podcasts|Recordings|Ringtones|Screenshots)$/i;
// Klasörde (alt klasörleri dahil, en fazla `depth` seviye) gizli olmayan bir dosya var mı
async function fmHasFiles(dir, depth) {
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of ents) if (!e.name.startsWith('.') && e.isFile()) return true;
  if (depth <= 1) return false;
  for (const e of ents) if (!e.name.startsWith('.') && e.isDirectory() && await fmHasFiles(path.join(dir, e.name), depth - 1)) return true;
  return false;
}
function fmSpace(dir) {
  try { const st = fs.statfsSync(dir); return { free: st.bavail * st.bsize, total: st.blocks * st.bsize }; } catch { return {}; }
}
app.get('/api/fm/list', async (req, res) => {
  try {
    const rel = String(req.query.path || '');
    const parts = rel.split('/').filter(Boolean);
    if (!parts.length) {
      const roots = BOX && !process.env.MEDIA_ROOT ? boxMediaRoots() : [{ name: 'Medya', dir: MEDIA_ROOT }];
      return res.json({ path: '', roots: true, items: roots.map(r => ({ name: r.name, type: 'root', path: r.name, writable: true, ...fmSpace(r.dir) }))
        .concat(srcCtx.sourceList().map(x => ({ name: x.name, type: 'source', source: x.type, id: x.id, path: '@' + x.id, writable: x.type === 'smb' }))) });
    }
    if (srcCtx.isRemote(rel)) {
      const list = await srcCtx.listRemote(rel);
      return res.json({ path: rel, remote: true, writable: srcCtx.isWritable(rel),
        items: list.map(i => ({ name: i.name, type: i.type === 'folder' ? 'folder' : 'file', path: i.path, size: i.size != null ? Number(i.size) : null, mtime: null })) });
    }
    const dir = safeResolve(rel);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const items = [];
    // Depolamanın en üstünde Android'in kendi klasörleri gizlenir (Android, LOST.DIR her zaman; Alarms, DCIM,
    // Download, Movies, Music gibi standart klasörler içinde dosya yoksa). ?all=1 hepsini gösterir.
    const atRoot = parts.length === 1 && BOX && !process.env.MEDIA_ROOT;
    const showAll = req.query.all === '1';
    let hidden = 0;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (atRoot && !showAll && e.isDirectory() && (FM_ALWAYS_HIDE.test(e.name) || (FM_STD_DIRS.test(e.name) && !(await fmHasFiles(path.join(dir, e.name), 3))))) {
        hidden++;
        continue;
      }
      const full = path.join(dir, e.name);
      let st = null;
      try { st = await fs.promises.stat(full); } catch {}
      const isDir = st ? st.isDirectory() : e.isDirectory();
      items.push({ name: e.name, type: isDir ? 'folder' : 'file', path: parts.concat(e.name).join('/'),
        size: isDir || !st ? null : st.size, mtime: st ? st.mtimeMs : null });
    }
    items.sort((a, b) => (a.type === 'folder') !== (b.type === 'folder') ? (a.type === 'folder' ? -1 : 1) : a.name.localeCompare(b.name, 'tr', { numeric: true }));
    res.json({ path: rel, writable: true, items, hidden, ...fmSpace(dir) });
  } catch (e) {
    res.status(400).json({ error: e.code === 'ENOENT' ? 'Klasör bulunamadı' : e.code === 'EACCES' ? 'Bu klasör okunamıyor (izin yok)' : e.message });
  }
});
// İndir: tarayıcı dosyayı kaydeder (Türkçe adlar korunur)
const fmDisposition = name => {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};
app.get('/api/fm/download', async (req, res) => {
  const p = String(req.query.path || '');
  if (srcCtx.isRemote(p)) {
    try {
      const { stream, size } = await srcCtx.openRemoteFile(p);
      res.setHeader('Content-Disposition', fmDisposition(p.split('/').filter(Boolean).pop() || 'dosya'));
      res.setHeader('Content-Type', 'application/octet-stream');
      if (size) res.setHeader('Content-Length', size);
      res.setHeader('Cache-Control', 'no-store');
      stream.on('error', () => res.end());
      res.on('close', () => stream.destroy());
      return stream.pipe(res);
    } catch (e) { return res.status(502).send('İndirilemedi: ' + e.message); }
  }
  try {
    const f = safeResolve(p);
    const st = fs.statSync(f);
    if (!st.isFile()) throw new Error('Dosya değil');
    res.setHeader('Content-Disposition', fmDisposition(path.basename(f)));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', st.size);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(f).on('error', () => res.end()).pipe(res);
  } catch (e) { res.status(404).send('Dosya bulunamadı'); }
});
app.get('/dosya', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'dosya.html'));
});

// ---- Media Player: dosya listeleme ----
app.get('/api/files', async (req, res) => {
  try {
    const relPath = req.query.path || '';
    if (srcCtx.isRemote(relPath)) {
      try { return res.json({ path: relPath, remote: true, items: await srcCtx.listRemote(relPath) }); }
      catch (e) { return res.status(400).json({ path: relPath, remote: true, items: [], error: e.message }); }
    }
    if (BOX && !process.env.MEDIA_ROOT && !String(relPath).split('/').filter(Boolean).length) {
      const roots = boxMediaRoots();
      return res.json({
        path: '',
        items: roots.map(r => ({ name: r.name, type: 'folder', path: r.name, local: true })).concat(srcCtx.rootSources()),
        ...(roots.length ? {} : { error: 'Depolama izni yok: kutudaki Tesla Player uygulamasında "Dosya erişimi" iznini verin.' })
      });
    }
    const dirPath = safeResolve(relPath);
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const videoExt = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts'];
    const audioExt = ['.mp3', '.flac', '.wav', '.aac', '.m4a', '.m4b', '.ogg', '.oga', '.opus'];

    const items = entries
      .filter(e => !e.name.startsWith('.'))
      .map(e => {
        const ext = path.extname(e.name).toLowerCase();
        let type = 'other';
        if (e.isDirectory()) type = 'folder';
        else if (videoExt.includes(ext)) type = 'video';
        else if (audioExt.includes(ext)) type = 'audio';
        const it = { name: e.name, type, path: path.posix.join(relPath, e.name) };
        // Klasörün kapağı var mı (poster.jpg vb. ya da içinde tek film): ızgara görünümüne geçmek için
        if (type === 'folder' && relPath) { try { const fi = folderInfo(path.join(dirPath, e.name)); if (fi && (fi.image || fi.videos.length)) it.poster = true; } catch {} }
        return it;
      })
      .sort((a, b) => {
        if (a.type === 'folder' && b.type !== 'folder') return -1;
        if (a.type !== 'folder' && b.type === 'folder') return 1;
        return a.name.localeCompare(b.name, 'tr');
      });

    res.json({ path: relPath, items: String(relPath).split('/').filter(Boolean).length ? items : srcCtx.rootSources().concat(items) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/stream', async (req, res) => {
  if (srcCtx.isRemote(req.query.path)) {
    try { return await srcCtx.streamRemote(String(req.query.path), req, res); }
    catch (e) { if (!res.headersSent) return res.status(503).send(e.message); return res.end(); }
  }
  try {
    const relPath = req.query.path || '';
    const filePath = safeResolve(relPath);
    const ext = path.extname(filePath).slice(1).toLowerCase();

    if (NEEDS_REMUX.has(ext) && HAS_FFMPEG) {
      remuxStream(filePath, req, res);
      return;
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;
    // ffmpeg yokken MKV doğrudan verilir: Chromium (Tesla tarayıcısı) H.264/VP9 + AAC/Opus içeren
    // MKV'yi "video/webm" olarak açabiliyor (Matroska ile WebM aynı kap).
    const contentType = ext === 'mkv' ? 'video/webm' : ext === 'm4b' ? 'audio/mp4' : (mime.lookup(filePath) || 'application/octet-stream');

    if (range && /^bytes=\d*-\d*$/.test(range.trim()) && range.trim() !== 'bytes=-') {
      const parts = range.trim().replace(/bytes=/, '').split('-');
      let start, end;
      if (parts[0] === '') { // "bytes=-500": son 500 bayt
        start = Math.max(0, fileSize - parseInt(parts[1], 10));
        end = fileSize - 1;
      } else {
        start = parseInt(parts[0], 10);
        end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;
      }
      if (start >= fileSize || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        return res.end();
      }
      const chunkSize = (end - start) + 1;
      const stream = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType
      });
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      });
      fs.createReadStream(filePath).pipe(res);
    }
  } catch (err) {
    res.status(404).send('Dosya bulunamadı');
  }
});

// ---- Xtream Codes proxy ----
function xtreamCheck(res) {
  if (!XTREAM_SERVER || !XTREAM_USERNAME || !XTREAM_PASSWORD) {
    res.status(400).json({ error: 'Xtream ayarları tanımlı değil' });
    return false;
  }
  return true;
}

// Kanal/kategori listelerini sakla: sağlayıcı bazen 4+ sn'de cevap veriyor.
// Saklanan liste anında döner, 10 dk'dan eskiyse arka planda yenilenir.
const xtreamCache = new Map();
const XTREAM_CACHE_FRESH_MS = 10 * 60 * 1000;
async function xtreamApi(action, extraParams) {
  const cacheKey = action + '|' + JSON.stringify(extraParams || {});
  const hit = xtreamCache.get(cacheKey);
  if (hit) {
    if (Date.now() - hit.at > XTREAM_CACHE_FRESH_MS && !hit.refreshing) {
      hit.refreshing = true;
      xtreamApiFetch(action, extraParams)
        .then(data => xtreamCache.set(cacheKey, { data, at: Date.now() }))
        .catch(() => { hit.refreshing = false; });
    }
    return hit.data;
  }
  const data = await xtreamApiFetch(action, extraParams);
  xtreamCache.set(cacheKey, { data, at: Date.now() });
  return data;
}

async function xtreamApiFetch(action, extraParams) {
  const params = new URLSearchParams({
    username: XTREAM_USERNAME,
    password: XTREAM_PASSWORD,
    action
  });
  if (extraParams) {
    Object.keys(extraParams).forEach(k => params.append(k, extraParams[k]));
  }
  const url = `${XTREAM_SERVER}/player_api.php?${params.toString()}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error('Xtream sunucusu yanıt vermedi: ' + r.status);
  return r.json();
}

function buildProxiedUrl(rawUrl, needsRemux) {
  return `/api/xtream-stream?url=${encodeURIComponent(rawUrl)}` + (needsRemux ? '&remux=1' : '');
}

app.get('/api/xtream/categories', async (req, res) => {
  if (!xtreamCheck(res)) return;
  try {
    const type = req.query.type;
    const actionMap = {
      live: 'get_live_categories',
      vod: 'get_vod_categories',
      series: 'get_series_categories'
    };
    const action = actionMap[type];
    if (!action) return res.status(400).json({ error: 'Geçersiz tip' });
    const data = await xtreamApi(action);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/xtream/streams', async (req, res) => {
  if (!xtreamCheck(res)) return;
  try {
    const type = req.query.type;
    const categoryId = req.query.category_id;
    const actionMap = { live: 'get_live_streams', vod: 'get_vod_streams' };
    const action = actionMap[type];
    if (!action) return res.status(400).json({ error: 'Geçersiz tip' });
    const data = await xtreamApi(action, { category_id: categoryId });

    const items = data.map(item => {
      let rawUrl = '';
      let ext = '';
      if (type === 'live') {
        rawUrl = `${XTREAM_SERVER}/live/${XTREAM_USERNAME}/${XTREAM_PASSWORD}/${item.stream_id}.m3u8`;
      } else {
        ext = (item.container_extension || 'mp4').toLowerCase();
        rawUrl = `${XTREAM_SERVER}/movie/${XTREAM_USERNAME}/${XTREAM_PASSWORD}/${item.stream_id}.${ext}`;
      }
      const needsRemux = NEEDS_REMUX.has(ext);
      const out = {
        id: item.stream_id,
        num: Number(item.num) || null,
        group: String(item.category_id || categoryId || ''),
        name: item.name,
        icon: item.stream_icon || '',
        remux: type === 'vod' ? needsRemux : false,
        url: (type === 'vod' && needsRemux) ? rawUrl : buildProxiedUrl(rawUrl, false)
      };
      if (type === 'live') {
        out.key = 'xt-live-' + item.stream_id;
        out.tsUrl = buildProxiedUrl(`${XTREAM_SERVER}/live/${XTREAM_USERNAME}/${XTREAM_PASSWORD}/${item.stream_id}.ts`, false);
      }
      return out;
    });
    // Numarası/grubu kayıtlı olmayan eski favorileri tamamla
    if (type === 'live' && Array.isArray(state.favorites)) {
      let changed = false;
      let info;
      for (const f of state.favorites) {
        if (f.kind !== 'xtream' || !favVisible(f)) continue;
        const m = items.find(i => i.key === f.id);
        if (!m) continue;
        if (!f.num && m.num) { f.num = m.num; changed = true; }
        if (!f.group && categoryId) {
          if (info === undefined) info = await xtreamCategoryInfo(categoryId);
          f.group = String(categoryId);
          if (info) { f.groupName = info.name; f.groupPos = info.pos; }
          changed = true;
        }
      }
      if (changed) saveState(state);
    }
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/xtream/series', async (req, res) => {
  if (!xtreamCheck(res)) return;
  try {
    const categoryId = req.query.category_id;
    const data = await xtreamApi('get_series', { category_id: categoryId });
    const items = data.map(item => ({
      id: item.series_id,
      name: item.name,
      icon: item.cover || ''
    }));
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/xtream/series-info', async (req, res) => {
  if (!xtreamCheck(res)) return;
  try {
    const seriesId = req.query.series_id;
    const data = await xtreamApi('get_series_info', { series_id: seriesId });
    const episodes = [];
    const seasons = data.episodes || {};
    Object.keys(seasons).forEach(seasonNum => {
      seasons[seasonNum].forEach(ep => {
        const ext = (ep.container_extension || 'mp4').toLowerCase();
        const rawUrl = `${XTREAM_SERVER}/series/${XTREAM_USERNAME}/${XTREAM_PASSWORD}/${ep.id}.${ext}`;
        const needsRemux = NEEDS_REMUX.has(ext);
        episodes.push({
          season: seasonNum,
          episodeNum: ep.episode_num,
          title: ep.title || `Bölüm ${ep.episode_num}`,
          remux: needsRemux,
          url: needsRemux ? rawUrl : buildProxiedUrl(rawUrl, false)
        });
      });
    });
    res.json({ info: data.info || {}, episodes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Xtream/canlı akış proxy'si (HTTPS mixed-content çözümü + gerekirse remux) ----
// Node'un temel http modülüyle: fetch (undici), kaynak bağlantıyı kapatınca tüm uygulamayı çökertebiliyordu
const http = require('http');
const https = require('https');
// Jellyfin'e konteynerden ulaşılan adres (ev ağı, ör. http://192.168.1.10:8096). Yoksa JELLYFIN_URL kullanılır.
const JF_UPSTREAM = (process.env.JELLYFIN_INTERNAL_URL || process.env.JELLYFIN_URL || '').replace(/\/+$/, '');
const JF_PROXY = !!JF_UPSTREAM && process.env.JELLYFIN_PROXY !== '0';
let JF_PUBLIC_HOST = '';
try { JF_PUBLIC_HOST = process.env.JELLYFIN_URL ? new URL(process.env.JELLYFIN_URL).host : ''; } catch {}
// Sağlayıcı tek bağlantıya izin veriyor: boşta açık bağlantı bırakma
const keepAliveHttp = new http.Agent({ keepAlive: false });
const keepAliveHttps = new https.Agent({ keepAlive: false });

function upstreamGet(url, headers, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const agent = u.protocol === 'https:' ? keepAliveHttps : keepAliveHttp;
    const r = mod.get(u, { headers, agent, timeout: 20000 }, up => {
      if ([301, 302, 303, 307, 308].includes(up.statusCode) && up.headers.location && redirectsLeft > 0) {
        up.resume();
        const next = new URL(up.headers.location, u).href;
        return upstreamGet(next, headers, redirectsLeft - 1).then(resolve, reject);
      }
      up.finalUrl = u.href;
      resolve(up);
    });
    r.on('timeout', () => r.destroy(new Error('Kaynak zaman aşımı')));
    r.on('error', reject);
  });
}

app.get('/api/xtream-stream', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).send('url parametresi gerekli');
  if (req.query.remux === '1' && HAS_FFMPEG) return remuxStream(targetUrl, req, res);
  // Kutuda ffmpeg yok: film (MKV vb.) dönüştürülmeden olduğu gibi aktarılır; tarayıcı H.264/AAC içeren
  // MKV'yi "video/webm" olarak açabiliyor (yerel filmlerdeki gibi). Sarma için Range olduğu gibi iletilir.
  const directVod = req.query.remux === '1' && !HAS_FFMPEG;

  const headers = { 'User-Agent': uaFor(targetUrl) };
  // "bytes=0-" (ffmpeg ve tarayıcılar baştan isterken gönderir) aslında dosyanın tamamı demek
  const partial = req.headers.range && !/^bytes=0-\s*$/.test(req.headers.range);
  if (partial) headers['Range'] = req.headers.range;

  let up;
  try {
    up = await upstreamGet(targetUrl, headers);
    if (up.statusCode === 403 && headers['User-Agent'] !== BROWSER_UA) {
      up.resume();
      headers['User-Agent'] = BROWSER_UA;
      up = await upstreamGet(targetUrl, headers);
      if (up.statusCode < 400) rememberBrowserHost(targetUrl);
    }
  } catch (err) {
    if (!res.headersSent) res.status(502).send('Hata: ' + err.message);
    return;
  }
  // İstemci ayrılırsa sağlayıcı bağlantısını hemen bırak (tek bağlantı limiti)
  res.on('close', () => { if (!up.complete) up.destroy(); });
  up.on('error', () => { try { res.end(); } catch {} });
  if (directVod) {
    const ext = (String(targetUrl).split('?')[0].match(/\.([a-z0-9]+)$/i) || [])[1] || '';
    const h = { 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
    for (const k of ['content-length', 'content-range']) if (up.headers[k]) h[k] = up.headers[k];
    h['Content-Type'] = /^mkv$/i.test(ext) ? 'video/webm' : (up.headers['content-type'] || mime.lookup(ext) || 'application/octet-stream');
    res.writeHead(up.statusCode, h);
    up.pipe(res);
    return;
  }

  const contentType = String(up.headers['content-type'] || '');
  const isM3U8 = up.finalUrl.toLowerCase().includes('.m3u8') || contentType.toLowerCase().includes('mpegurl');

  // Bozuk/garip satırda (geçersiz adres) tüm sunucu çökmesin: o satır olduğu gibi kalır
  const absUrl = u => { try { return new URL(u, up.finalUrl).href; } catch { return null; } };
  const sendPlaylist = text => {
    const rewritten = text.split('\n').map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      // Etiket içindeki adresler de (şifre anahtarı, başlangıç parçası, ses/altyazı listeleri) sunucu üzerinden
      if (trimmed.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, u) => { const h = absUrl(u); return h ? `URI="/api/xtream-stream?url=${encodeURIComponent(h)}"` : m; });
      const absolute = absUrl(trimmed);
      if (!absolute) return line;
      // Resim gibi adlandırılmış parça (.png/.jpg/.gif): ffmpeg adından resim sanmasın
      const hint = /\.(png|jpe?g|gif|webp|bmp|ico)(\?|#|$)/i.test(absolute) && !/^#/.test(trimmed) ? '&as=.ts' : '';
      return '/api/xtream-stream?url=' + encodeURIComponent(absolute) + hint;
    }).join('\n');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-store');
    res.send(rewritten);
  };

  if (isM3U8 && up.statusCode < 400) {
    let text = '';
    up.setEncoding('utf8');
    up.on('data', c => { text += c; });
    up.on('end', () => sendPlaylist(text));
    return;
  }

  // Bazı film siteleri listeleri ve parçaları resim dosyası gibi gösteriyor (.gif/.png, başında sahte
  // resim baytları). Safari bunu tolere ediyor, hls.js ve ffmpeg etmiyor. İlk baytlara bak:
  // liste ise liste gibi yeniden yaz; sahte resim başlığı varsa MPEG-TS başlangıcına kadar at.
  if (!partial && up.statusCode < 400) {
    const chunks = [];
    let len = 0;
    let mode = null; // 'playlist' | 'pass' | sayı (atılacak bayt)
    const isImageMagic = b => (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E)
      || (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) || (b[0] === 0x42 && b[1] === 0x4D) || /^image\//i.test(contentType);
    const findTs = buf => {
      for (let i = 0; i + 188 * 4 < buf.length; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47 && buf[i + 564] === 0x47 && buf[i + 752] === 0x47) return i;
      }
      return -1;
    };
    const decide = final => {
      const buf = Buffer.concat(chunks, len);
      if (buf.length < 16 && !final) return null;
      const head = buf.slice(0, 32).toString('latin1').replace(/^\uFEFF/, '').trimStart();
      if (head.startsWith('#EXTM3U')) return 'playlist';
      if (buf[0] === 0x47 || !isImageMagic(buf)) return 'pass';
      const k = findTs(buf);
      if (k > 0) return k;
      if (final || len > 2 * 1024 * 1024) return 'pass';
      return null;
    };
    const act = () => {
      const buf = Buffer.concat(chunks, len);
      up.removeAllListeners('data');
      if (mode === 'playlist') {
        let text = buf.toString('utf8');
        up.setEncoding('utf8');
        up.on('data', c => { text += c; });
        up.on('end', () => sendPlaylist(text));
        if (up.complete) sendPlaylist(text);
        return;
      }
      res.status(up.statusCode);
      res.setHeader('Cache-Control', 'no-store');
      if (typeof mode === 'number') {
        res.setHeader('Content-Type', 'video/mp2t');
        res.write(buf.slice(mode));
      } else {
        ['content-type', 'content-length', 'accept-ranges'].forEach(h => { if (up.headers[h]) res.setHeader(h, up.headers[h]); });
        res.write(buf);
      }
      if (up.complete) return res.end();
      up.pipe(res);
    };
    up.on('data', c => {
      chunks.push(c); len += c.length;
      if (mode !== null) return;
      mode = decide(false);
      if (mode !== null) act();
    });
    up.on('end', () => {
      if (mode !== null) return;
      mode = decide(true);
      act();
      res.end();
    });
    return;
  }

  res.status(up.statusCode);
  ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(h => {
    if (up.headers[h]) res.setHeader(h, up.headers[h]);
  });
  res.setHeader('Cache-Control', 'no-store');
  up.pipe(res);
});

// ---- M3U URL proxy (CORS bypass) ----
app.get('/api/m3u-proxy', async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).send('url parametresi gerekli');
    const r = await fetch(url);
    if (!r.ok) return res.status(502).send('Kaynak sunucu hata döndürdü: ' + r.status);
    const text = await r.text();
    res.set('Content-Type', 'text/plain');
    res.send(text);
  } catch (err) {
    res.status(500).send('Hata: ' + err.message);
  }
});

// ---- ffmpeg oturumları: remux (kopya) veya transcode (4K/HEVC -> H.264) ----
// Canlı kanallarda tarayıcının çözemediği HEVC/4K akışlarını H.264 1080p'ye çevirir.
// Intel GPU (/dev/dri) varsa VAAPI donanım hızlandırma, yoksa yazılım (libx264) kullanılır.
const crypto = require('crypto');
const os = require('os');
// Android'de /tmp yok ve Node orada TMPDIR'i güvenlik gereği yok sayıyor: kutuda TP_TMPDIR kullanılır
let HLS_TMP_ROOT = path.join(process.env.TP_TMPDIR || os.tmpdir(), 'tesla-player-hls');
try {
  fs.rmSync(HLS_TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(HLS_TMP_ROOT, { recursive: true });
} catch (e) {
  // Geçici klasör yazılamıyorsa sunucu yine açılsın: veri klasörünün altını kullan
  console.error('Geçici klasör kullanılamıyor (' + e.message + '), veri klasörü kullanılacak');
  HLS_TMP_ROOT = path.join(DATA_DIR, 'tmp-hls');
  try { fs.rmSync(HLS_TMP_ROOT, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(HLS_TMP_ROOT, { recursive: true });
}

const FF_UA = 'VLC/3.0.18 LibVLC/3.0.18';
// Bazı siteler (ör. Cloudflare arkasındaki film kaynakları) VLC kimliğini reddediyor (403), tarayıcıyı
// kabul ediyor. Reddedince tarayıcı kimliğiyle tekrar dene ve o siteyi hatırla.
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const browserUaHosts = new Set();
function hostOf(u) { try { return new URL(u).hostname; } catch { return ''; } }
function uaFor(u) { return browserUaHosts.has(hostOf(u)) ? BROWSER_UA : FF_UA; }
// Uzantısı olmayan film adresi HLS mi? (Yeni ffmpeg, uzantısız + standart dışı içerik türünü tanımıyor:
// böyle kaynaklar kendi aracımız üzerinden, doğru içerik türüyle verilir)
const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|mov|avi|webm|wmv|flv|mpg|mpeg|m2ts|ts|vob|divx|3gp)(\?|#|$)/i;
async function sniffHls(url) {
  if (VIDEO_EXT_RE.test(url) || /\.m3u8(\?|$)/i.test(url)) return false;
  try {
    let up = await upstreamGet(url, { 'User-Agent': uaFor(url) });
    if (up.statusCode === 403 && uaFor(url) !== BROWSER_UA) {
      up.resume();
      up = await upstreamGet(url, { 'User-Agent': BROWSER_UA });
      if (up.statusCode < 400) rememberBrowserHost(url);
    }
    const ct = String(up.headers['content-type'] || '');
    up.destroy();
    return up.statusCode < 400 && /mpegurl/i.test(ct);
  } catch { return false; }
}
function rememberBrowserHost(u) {
  const h = hostOf(u);
  if (h && !browserUaHosts.has(h)) { browserUaHosts.add(h); console.log(`Kaynak tarayıcı kimliği istiyor, hatırlandı: ${h}`); }
}
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';
// Dönüştürülen kanallar (4K/UHD HEVC) her cihazda 720p: parçalar yarı boyutta -> daha hızlı açılış,
// mobil bağlantıda (Tesla) daha az takılma, 1080p çözemeyen tabletlerde de çalışır.
const TRANSCODE_MAX_HEIGHT = parseInt(process.env.TRANSCODE_MAX_HEIGHT || '720', 10);
const sessions = new Map();

// ffmpeg canlı yayını gerçek zamanlı okuyabiliyor mu (sağlayıcının ani patlamalarını yumuşatmak için)
let readrateOk = false;
let readrateCatchupOk = false;
(function testReadrate() {
  const t = ffSpawn(FFMPEG_BIN, ['-hide_banner', '-h', 'full']);
  let out = '';
  t.stdout.on('data', d => { out += d; });
  t.on('exit', () => {
    readrateOk = out.includes('readrate_initial_burst');
    readrateCatchupOk = out.includes('readrate_catchup');
  });
  t.on('error', () => {});
})();

// Yeni ffmpeg sürümleri uzantısı olmayan parça adreslerini reddediyor (extension_picky)
let hlsPickyOpt = false;
(function testHlsOpts() {
  const t = ffSpawn(FFMPEG_BIN, ['-hide_banner', '-h', 'demuxer=hls']);
  let out = '';
  t.stdout.on('data', d => { out += d; });
  t.on('exit', () => { hlsPickyOpt = out.includes('extension_picky'); });
  t.on('error', () => {});
})();

// Açılışta VAAPI gerçekten çalışıyor mu test et
let vaapiOk = false;
(function testVaapi() {
  if (process.env.DISABLE_VAAPI === '1' || !fs.existsSync(VAAPI_DEVICE)) {
    console.log('Transcode: yazılım (libx264) kullanılacak');
    return;
  }
  const t = ffSpawn(FFMPEG_BIN, ['-loglevel', 'error', '-init_hw_device', `vaapi=va:${VAAPI_DEVICE}`,
    '-filter_hw_device', 'va', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-t', '1',
    '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-']);
  t.on('exit', code => {
    vaapiOk = code === 0;
    console.log('Transcode: ' + (vaapiOk ? 'VAAPI donanım hızlandırma aktif' : 'VAAPI yok, yazılım (libx264) kullanılacak'));
  });
  t.on('error', () => {});
})();

// İstemciden gelen /api/xtream-stream?url=... adresini gerçek kaynak URL'ye çevir
function resolveRemoteSrc(src) {
  // Media Player kaynağındaki dosya (ör. "@dashcam/Döngü kayıtları/x.MP4"): ffmpeg kendi /stream adresimizden okur
  if (src && src.startsWith('@')) return `http://127.0.0.1:${PORT}/stream?path=${encodeURIComponent(src)}`;
  if (src && src.startsWith('/api/xtream-stream')) {
    const u = new URL(src, 'http://localhost');
    return u.searchParams.get('url');
  }
  return src;
}

async function probeAny(input, isRemote) {
  let r = await probe(input, isRemote);
  if (!r && isRemote && uaFor(input) !== BROWSER_UA) {
    r = await probe(input, isRemote, BROWSER_UA);
    if (r) rememberBrowserHost(input);
  }
  return r;
}
function probe(input, isRemote, ua) {
  return new Promise(resolve => {
    const args = ['-v', 'error'];
    if (isRemote) args.push('-user_agent', ua || uaFor(input), '-rw_timeout', '10000000');
    args.push('-analyzeduration', '3000000', '-probesize', '3000000',
      '-show_entries', 'stream=codec_type,codec_name,height', '-of', 'json', '-i', input);
    const p = ffSpawn(FFPROBE_BIN, args);
    let out = '';
    p.stdout.on('data', d => { out += d; });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 12000);
    p.on('exit', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out).streams || []); } catch { resolve(null); }
    });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function needsTranscode(streams) {
  if (!streams) return true; // bilinmiyorsa güvenli taraf
  const v = streams.find(s => s.codec_type === 'video');
  if (!v) return false; // sadece ses (radyo)
  if (v.codec_name !== 'h264') return true; // hevc, mpeg2 vs.
  return (v.height || 0) > TRANSCODE_MAX_HEIGHT;
}

function buildArgs({ input, ua, isRemote, live, transcode, hw, dir, lowres, start, audio, subs, hlsInput, fmp4, hvc1 }) {
  // 720p ve altı: Main profil, seviye 3.1 (en eski cihazların bile çözebildiği biçim)
  const H = lowres ? Math.min(720, TRANSCODE_MAX_HEIGHT) : TRANSCODE_MAX_HEIGHT;
  lowres = H <= 720;
  const args = ['-hide_banner', '-loglevel', 'warning', '-fflags', '+genpts+discardcorrupt'];
  const remoteOpts = isRemote ? ['-user_agent', ua || uaFor(input), '-reconnect', '1', '-reconnect_streamed', '1',
    '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5'] : [];
  args.push(...remoteOpts);
  if (transcode && hw) {
    args.push('-init_hw_device', `vaapi=va:${VAAPI_DEVICE}`, '-filter_hw_device', 'va',
      '-hwaccel', 'vaapi', '-hwaccel_device', 'va', '-hwaccel_output_format', 'vaapi');
  }
  if (live && isRemote && /\.m3u8(\?|$)/i.test(input)) {
    // Sağlayıcının HLS listesinden oku: parçalar sıra numaralı gelir (tekrar/döngü olmaz).
    // ffmpeg listenin birkaç parça gerisinden başlar; gerçek zamanlı okuyunca elimizde
    // her zaman 20-30 sn'lik kaynak tamponu olur ve çıktı düzenli akar.
    // Sağlayıcı tek bağlantıya izin veriyor: ffmpeg'in ikinci (ön-indirme) bağlantısını kapat,
    // yoksa liste yenilemesi "HTTP 509" ile reddediliyor ve yayın ~30 sn sonra kesiliyor
    args.push('-live_start_index', '-3', '-seg_max_retry', '5', '-http_multiple', '0',
      '-allowed_extensions', 'ALL');
    if (hlsPickyOpt) args.push('-extension_picky', '0');
    // Sağlayıcı yayını gerçek zamandan ~2 kat hızlı veriyor; gerçek zamanlı okumazsak oynatıcı
    // geride kalıp ileri atlıyor. Açılış hızlı olsun diye ilk 10 sn'yi bir anda işle,
    // ilk parça geç gelirse (sağlayıcı kanal değişiminde ~2-8 sn bekletiyor) 4 kat hızla yetiş.
    if (readrateOk) {
      args.push('-readrate', '1', '-readrate_initial_burst', '10');
      if (readrateCatchupOk) args.push('-readrate_catchup', '4');
    } else {
      args.push('-re');
    }
  }
  // Film: istenen saniyeden başla (ileri/geri sarma) ve seçilen ses dilini al
  // -copyts: altyazılar filmin gerçek saatiyle yazılır (atlanan kısmın altyazıları yanlış yere düşmesin)
  // Görüntü kopyalanırken (dönüştürmeden) atlama ancak bir ana kareden başlayabilir; ses ise tam istenen saniyeden
  // başlıyordu: aradaki fark (MKV'lerde 2-10 sn) ses-görüntü kayması olarak kalıyordu. -noaccurate_seek ile ses de
  // aynı ana kareden başlar.
  if (!live && start > 0) { if (!transcode) args.push('-noaccurate_seek'); args.push('-ss', String(start), '-copyts'); }
  const aIdx = Number.isInteger(audio) && audio >= 0 ? audio : 0;
  const quickProbe = ['-analyzeduration', '2000000'];
  // Film HLS'i kendi aracımız üzerinden: parça adreslerinin uzantısı yok
  if (hlsInput && !live) { args.push('-allowed_extensions', 'ALL'); if (hlsPickyOpt) args.push('-extension_picky', '0'); }
  // Kutuda film: ilk 30 sn hemen, sonra izleme hızının 2 katı (filmi boşuna son hızla paketleyip işlemciyi doldurmasın)
  if (BOX && !live && readrateOk) args.push('-readrate', '2', '-readrate_initial_burst', '30');
  args.push(...quickProbe, '-i', input);
  args.push('-map', '0:v:0?', '-map', `0:a:${aIdx}?`);

  if (!transcode) {
    args.push('-c:v', 'copy');
  } else if (hw) {
    // Not: scale_vaapi ifade (min(...)) kabul etmiyor; sabit yükseklik kullan (sunucuda test edildi)
    args.push('-vf', `format=nv12|vaapi,hwupload,scale_vaapi=w=-2:h=${H}:format=nv12`,
      '-c:v', 'h264_vaapi', '-b:v', lowres ? '3M' : '6M', '-maxrate', lowres ? '4M' : '8M', '-bufsize', lowres ? '6M' : '12M',
      '-g', '50', '-bf', '0', '-force_key_frames', 'expr:gte(t,n_forced*1)');
    if (lowres) args.push('-profile:v', 'main', '-level', '31');
  } else {
    args.push('-vf', `scale=-2:'min(${H},ih)'`, '-pix_fmt', 'yuv420p',
      '-c:v', 'libx264', '-preset', 'superfast', '-crf', '22', '-maxrate', lowres ? '4M' : '6M', '-bufsize', lowres ? '6M' : '12M',
      '-g', '50', '-keyint_min', '25', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*1)');
    if (lowres) args.push('-profile:v', 'main', '-level', '3.1');
  }
  if (!transcode && hvc1) args.push('-tag:v', 'hvc1');
  args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-f', 'hls');
  if (fmp4) args.push('-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4');
  if (live) {
    // Dönüştürmede her 1 sn'de anahtar kare var: 1 sn'lik parçalar -> oynatıcı 2-3 sn'de başlar
    // (Safari/hls.js canlıda ~3 parça bekliyor; 6 sn'lik parçalarda bu ~18 sn ediyordu)
    // Kopyalamada da (Dolby sesli kanallar: görüntü kopya, ses AAC) aynı sorun vardı: 6 sn'lik parçalarla
    // Safari ~18 sn bekliyor, kullanıcı kanalı "açılmıyor" sanıyordu. Parça ana karede kesilir;
    // IPTV yayınlarında ana kare 1-2 sn'de bir geldiği için 2 sn'lik parçalar mümkün.
    args.push('-hls_time', transcode ? '1' : '2', '-hls_list_size', transcode ? '40' : '30', '-hls_delete_threshold', '10',
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist');
  } else {
    args.push('-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments');
  }
  args.push(path.join(dir, 'index.m3u8'));
  // Altyazılar: her metin altyazısı ayrı bir WebVTT dosyasına (film ilerledikçe dolar)
  if (!live) for (const n of subs || []) {
    args.push('-map', `0:s:${n}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', path.join(dir, `sub_${n}.vtt`));
  }
  return args;
}

function stopSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  try { s.proc.kill('SIGKILL'); } catch {}
  try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch {}
  sessions.delete(id);
}

// Oturumu başlat, ilk segment hazır olana kadar bekle. false dönerse ffmpeg erken öldü.
// Loglarda sağlayıcı kullanıcı adı/şifresi görünmesin
function redact(line) {
  let out = String(line);
  for (const secret of [XTREAM_PASSWORD, XTREAM_USERNAME]) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('***').split(encodeURIComponent(secret)).join('***');
  }
  return out;
}

async function runFfmpeg(session, opts) {
  const ff = ffSpawn(FFMPEG_BIN, buildArgs(opts));
  const tag = `ffmpeg [${session.id.slice(0, 8)}${opts.hw ? ' vaapi' : ''}]`;
  const started = Date.now();
  session.proc = ff;
  session.exited = false;
  // ffmpeg mesajlarını sakla; sadece sorun olunca loga yaz (her kare uyarısıyla log dolmasın)
  const tail = [];
  ff.stderr.on('data', d => {
    d.toString().split(/\r?\n/).filter(Boolean).forEach(l => { tail.push(l); if (tail.length > 12) tail.shift(); });
  });
  ff.on('exit', (code, signal) => {
    session.exited = true;
    if (signal !== 'SIGKILL' && (code !== 0 || !session.ready)) {
      console.error(`${tag} kapandı: kod=${code} sinyal=${signal} süre=${((Date.now() - started) / 1000).toFixed(1)}sn`);
      tail.forEach(l => console.error(`${tag}   ${redact(l)}`));
    }
    // Sağlayıcı yayını hiç vermediyse (ör. tek bağlantı limiti dolu: 4XX / 509) bunu işaretle
    session.sourceRejected = !session.ready && tail.some(l => /Server returned|HTTP error|Error opening input/i.test(l));
    session.forbidden = !session.ready && tail.some(l => /403 Forbidden/i.test(l));
  });
  ff.on('error', err => { session.exited = true; console.error(`${tag} başlatılamadı: ${err.message}`); });
  session.dumpTail = (why) => {
    console.error(`${tag} ${why} (süre=${((Date.now() - started) / 1000).toFixed(1)}sn)`);
    tail.forEach(l => console.error(`${tag}   ${redact(l)}`));
  };

  const playlistPath = path.join(session.dir, 'index.m3u8');
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (fs.existsSync(playlistPath)) {
      // Canlıda birkaç parça hazır olsun ki oynatıcı yayının hemen ucunda takılmasın
      // Parça sayısı değil, hazır yayın süresi önemli (kopyalamada parça boyu kaynağa bağlı)
      const pl = fs.readFileSync(playlistPath, 'utf-8');
      const secs = (pl.match(/#EXTINF:([\d.]+)/g) || []).reduce((a, x) => a + parseFloat(x.slice(8)), 0);
      const need = opts.live ? (opts.transcode ? 3 : 5) : 0;
      if ((pl.includes('.ts') || pl.includes('.m4s')) && secs >= need) {
        session.ready = true;
        console.log(`${tag} hazır: ${((Date.now() - started) / 1000).toFixed(1)}sn (${secs.toFixed(0)} sn yayın)`);
        return true;
      }
    }
    if (session.exited) return false;
    if (session.cancelled) return false;
    await new Promise(r => setTimeout(r, 200));
  }
  session.dumpTail('zaman aşımı: yeterli çıktı üretilemedi');
  return false;
}

// ---- Film bilgisi: süre, ses dilleri, altyazılar ----
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const mediaInfoCache = new Map();
// ---- Film kapakları (Media Player ızgarası) ----
// Sıra: filmin yanındaki resim (poster.jpg, folder.jpg, <ad>.jpg …) → dosyaya gömülü kapak →
// internetten film afişi (TMDB anahtarı varsa TMDB, yoksa Apple iTunes araması; anahtar gerekmez) → filmden bir kare.
// Sonuçlar data/posters altında saklanır; internet yokken kare gösterilir, internet gelince afiş yeniden aranır.
// Ağ kaynaklarında (@…) kapak yok (404).
const POSTER_DIR = path.join(DATA_DIR, 'posters');
const IMG_EXT = ['.jpg', '.jpeg', '.png', '.webp'];
const VIDEO_EXT_P = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts'];
const POSTER_NAMES = ['poster', 'folder', 'cover', 'movie', 'default'];
const TMDB_BASE = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const TMDB_IMG = process.env.TMDB_IMG || 'https://image.tmdb.org/t/p/w342';
const ITUNES_BASE = process.env.ITUNES_BASE || 'https://itunes.apple.com';
const sha1 = x => require('crypto').createHash('sha1').update(x).digest('hex');
const fileOk = f => { try { return fs.statSync(f).size > 500; } catch { return false; } };

// İş kuyruğu (aynı anda en fazla n iş)
function makeQueue(n, gapMs) {
  const q = []; let running = 0;
  const pump = () => {
    while (running < n && q.length) {
      const { job, resolve } = q.shift();
      running++;
      job().catch(() => null).then(r => { resolve(r); setTimeout(() => { running--; pump(); }, gapMs || 0); });
    }
  };
  return job => new Promise(resolve => { q.push({ job, resolve }); pump(); });
}
const ffQueue = makeQueue(1);          // ffmpeg: kutunun işlemcisi için tek iş
const netQueue = makeQueue(1, 300);    // afiş araması: sırayla (iTunes dakikada ~20 istek kabul ediyor)
const inflight = new Map();
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
function ffRun(args, ms) {
  return new Promise(resolve => {
    let done = false;
    const p = ffSpawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, ms);
    const fin = code => { if (done) return; done = true; clearTimeout(t); resolve(code); };
    p.on('exit', fin); p.on('error', () => fin(-1));
  });
}

// Dosya / klasör adından film adı ve yılı: "The.Matrix.1999.1080p.BluRay.x264.mkv" → { title: 'The Matrix', year: 1999 }
const JUNK = /^(2160p|1080p|1080i|720p|576p|480p|4k|uhd|fhd|hd|sd|hdr|hdr10|hdr10\+|dv|dovi|sdr|x264|x265|h264|h265|h\.264|h\.265|hevc|avc|xvid|divx|av1|10bit|8bit|web|web-?dl|webrip|web-?rip|bluray|blu-ray|brrip|bdrip|bdremux|remux|dvdrip|dvd|hdtv|hdrip|tvrip|cam|ts|aac|aac2|ac3|eac3|dts|dts-hd|truehd|atmos|ddp|ddp5|dd5|5\.1|7\.1|2\.0|proper|repack|extended|unrated|uncut|remastered|imax|internal|limited|tr|eng|en|turkce|türkçe|dublaj|dublajli|dublajlı|altyazi|altyazı|altyazili|altyazılı|dual|multi|subbed|nf|amzn|dsnp|hmax|blutv|exxen|gain|yify|yts|rarbg|psa|ettv|eztv|nl|nlsub)$/i;
function movieQuery(name) {
  let s = String(name).replace(/\.[a-z0-9]{2,4}$/i, '');
  s = s.replace(/^\s*(tr|en)\s*[|:-]\s*/i, '');
  let tv = false, m;
  if ((m = s.match(/^(.*?)[\s._-]*(?:s(\d{1,2})[\s._-]*e\d{1,3}|(\d{1,2})x\d{2}\b|sezon[\s._-]*\d+|season[\s._-]*\d+|\d+\.?\s*sezon|\d+\.?\s*bölüm)/i))) { tv = true; s = m[1]; }
  s = s.replace(/[._]+/g, ' ').replace(/\[\s*((?:19|20)\d\d)\s*\]/g, ' $1 ').replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ');
  let year = null;
  const words = s.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i].replace(/^[(\[-]+|[)\]-]+$/g, '');
    if (/^(19[2-9]\d|20[0-4]\d)$/.test(w) && out.length) { year = +w; break; }   // yıl: ardından gelenler çöp
    if (JUNK.test(w) && out.length) break;
    if (/^\(.*\)$/.test(words[i])) continue;
    out.push(words[i]);
  }
  const title = out.join(' ').replace(/[()]/g, ' ').replace(/\s+-\s*$/, '').replace(/\s+/g, ' ').trim();
  return { title, year, tv };
}

async function httpBuf(url, opts) {
  const r = await fetch(url, { ...(opts || {}), signal: AbortSignal.timeout(12000) });
  if (r.status === 429 || r.status === 403) { const e = new Error('yoğun'); e.busy = true; throw e; }
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return Buffer.from(await r.arrayBuffer());
}
async function lookupTmdb(q) {
  const key = String(process.env.TMDB_API_KEY || '').trim();
  const bearer = key.length > 40;                          // v4 "okuma erişim belirteci"
  const auth = bearer ? { headers: { Authorization: 'Bearer ' + key, accept: 'application/json' } } : {};
  const ak = bearer ? '' : '&api_key=' + encodeURIComponent(key);
  const kinds = q.tv ? ['tv', 'movie'] : ['movie', 'tv'];
  for (const kind of kinds) {
    for (const withYear of q.year ? [true, false] : [false]) {
      const yp = withYear ? (kind === 'movie' ? '&primary_release_year=' : '&first_air_date_year=') + q.year : '';
      const u = `${TMDB_BASE}/search/${kind}?query=${encodeURIComponent(q.title)}&language=tr-TR&include_adult=false${yp}${ak}`;
      const j = JSON.parse((await httpBuf(u, auth)).toString());
      const hit = (j.results || []).find(r => r.poster_path);
      if (hit) return TMDB_IMG + hit.poster_path;
    }
  }
  return null;
}
async function lookupItunes(q) {
  const media = q.tv ? 'tvShow' : 'movie', entity = q.tv ? 'tvSeason' : 'movie';
  for (const country of ['tr', 'us', 'nl']) {
    const u = `${ITUNES_BASE}/search?term=${encodeURIComponent(q.title)}&media=${media}&entity=${entity}&country=${country}&limit=10`;
    const j = JSON.parse((await httpBuf(u)).toString());
    const rs = (j.results || []).filter(r => r.artworkUrl100);
    // Kutunun Node'unda tam Unicode (ICU) yok: \p{L} kullanılamaz, harfler açıkça yazıldı
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9çğıöşüâîûéèêëáàäãóòôõúùûñßæøå]+/g, ' ').trim();
    const t = norm(q.title);
    const nameOf = r => r.trackName || r.collectionName || r.artistName;
    const hit = rs.find(r => norm(nameOf(r)).startsWith(t) && (!q.year || String(r.releaseDate || '').startsWith(String(q.year))))
      || rs.find(r => norm(nameOf(r)).startsWith(t))
      || (q.year ? rs.find(r => String(r.releaseDate || '').startsWith(String(q.year))) : null);
    if (hit) return hit.artworkUrl100.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/400x600bb.jpg');
  }
  return null;
}
// İnternetten afiş: başarılıysa dosya yolu; bulunamadıysa null (3 gün sonra yeniden denenir);
// internet yoksa / servis yoğunsa null ama işaret bırakılmaz (sonra yeniden denenir)
const netFailUntil = new Map();
async function posterOnline(q) {
  if (!q || !q.title || q.title.length < 2) return null;
  const key = sha1('online|' + q.title.toLowerCase() + '|' + (q.year || '') + '|' + (q.tv ? 'tv' : 'm') + '|' + (process.env.TMDB_API_KEY ? 't' : 'i'));
  const out = path.join(POSTER_DIR, 'o-' + key + '.jpg'), none = path.join(POSTER_DIR, 'o-' + key + '.none');
  if (fileOk(out)) return out;
  try { if (Date.now() - fs.statSync(none).mtimeMs < 3 * 86400e3) return null; } catch {}
  if ((netFailUntil.get('all') || 0) > Date.now()) return null;
  return once(key, () => netQueue(async () => {
    try {
      let url = null;
      if (process.env.TMDB_API_KEY) { try { url = await lookupTmdb(q); } catch (e) { if (e.status !== 401) throw e; } }
      if (!url) url = await lookupItunes(q);
      fs.mkdirSync(POSTER_DIR, { recursive: true });
      if (!url) { fs.writeFileSync(none, ''); return null; }
      const img = await httpBuf(url);
      if (img.length < 500) { fs.writeFileSync(none, ''); return null; }
      fs.writeFileSync(out, img);
      return out;
    } catch (e) {
      // İnternet yok / servis yoğun: bir süre deneme
      netFailUntil.set('all', Date.now() + (e.busy ? 60e3 : 5 * 60e3));
      return null;
    }
  }));
}

// Filmin yanındaki resim
function posterBeside(file) {
  const dir = path.dirname(file), base = path.basename(file, path.extname(file)).toLowerCase();
  let names; try { names = fs.readdirSync(dir); } catch { return null; }
  const imgs = names.filter(n => IMG_EXT.includes(path.extname(n).toLowerCase()));
  const pick = want => imgs.find(n => want.includes(path.basename(n, path.extname(n)).toLowerCase()));
  // <ad>.jpg, <ad>-poster.jpg önce; klasörde tek film varsa poster/folder/cover da olur
  let n = pick([base, base + '-poster', base + '.poster', base + '-cover']);
  if (!n) {
    const vids = names.filter(x => VIDEO_EXT_P.includes(path.extname(x).toLowerCase()));
    if (vids.length <= 1) n = pick(POSTER_NAMES);
  }
  return n ? path.join(dir, n) : null;
}
// Klasörün içeriği: kapak resmi, filmler
function folderInfo(dir) {
  let names; try { names = fs.readdirSync(dir); } catch { return null; }
  const img = names.find(x => IMG_EXT.includes(path.extname(x).toLowerCase()) && POSTER_NAMES.includes(path.basename(x, path.extname(x)).toLowerCase()));
  const vids = names.filter(x => VIDEO_EXT_P.includes(path.extname(x).toLowerCase()) && !x.startsWith('.'));
  return { image: img ? path.join(dir, img) : null, videos: vids.map(v => path.join(dir, v)) };
}
// Gömülü kapak ya da filmden kare (ffmpeg); kind: 'embed' | 'frame'
async function posterFfmpeg(file, st, kind, alive) {
  if (!HAS_FFMPEG) return null;
  // Kare/küçük resim çıkarmak ağır: yayın oynarken yapma (kayıt bırakılmaz, sonra yeniden denenir)
  const heavy = kind !== 'embed';
  if (heavy && Date.now() < mediaBusyUntil) return null;
  const key = sha1(kind + '|' + file + '|' + st.size + '|' + st.mtimeMs);
  const out = path.join(POSTER_DIR, kind[0] + '-' + key + '.jpg'), none = path.join(POSTER_DIR, kind[0] + '-' + key + '.none');
  if (fileOk(out)) return out;
  if (fs.existsSync(none)) return null;
  if (kind === 'embed' && !/\.(mp4|m4v|mov|mkv)$/i.test(file)) return null;
  return once(key, () => ffQueue(async () => {
    // Sıra gelene kadar istek bırakıldıysa (sayfa değişti) ya da yayın başladıysa: boşuna çalışma
    if ((alive && !alive()) || (heavy && Date.now() < mediaBusyUntil)) return null;
    fs.mkdirSync(POSTER_DIR, { recursive: true });
    const tmp = out + '.tmp.jpg';
    try { fs.rmSync(tmp, { force: true }); } catch {}
    if (kind === 'embed') {
      // MP4'te kapak resmi, MKV'de resim eki: ffmpeg ikisini de "attached_pic" görüntü akışı olarak verir
      await ffRun(['-v', 'error', '-y', '-i', file, '-map', '0:v', '-map', '-0:V', '-frames:v', '1', '-c', 'copy', '-f', 'image2', tmp], 20000);
      if (!fileOk(tmp) && /\.mkv$/i.test(file)) {
        await ffRun(['-v', 'error', '-y', '-dump_attachment:m:mimetype:image/jpeg', tmp, '-i', file, '-t', '0', '-f', 'null', '-'], 20000);
      }
    } else if (kind === 'thumb') {
      // Resim önizlemesi (Dosyalar): küçült
      await ffRun(['-v', 'error', '-y', '-i', file, '-frames:v', '1', '-vf', "scale='min(360,iw)':-2,format=yuvj420p", '-q:v', '5', '-f', 'image2', tmp], 30000);
    } else {
      // Başı jenerik/siyah olmasın diye ilerden; kısa videoda baştan
      for (const at of ['420', '60', '3']) {
        await ffRun(['-v', 'error', '-y', '-ss', at, '-i', file, '-map', '0:V:0', '-frames:v', '1', '-an', '-sn',
          '-vf', 'scale=400:-2,format=yuvj420p', '-q:v', '5', '-f', 'image2', tmp], 45000);
        if (fileOk(tmp)) break;
      }
    }
    if (fileOk(tmp)) { fs.renameSync(tmp, out); return out; }
    try { fs.rmSync(tmp, { force: true }); fs.writeFileSync(none, ''); } catch {}
    return null;
  }));
}
// Film dosyasının kapağı; q: internette aranacak ad (yoksa dosya adından)
// Telefon/kamera kaydı gibi adlar (VID_20240101…, IMG_…, WhatsApp Video …) film değildir: internette aranmaz
const CAMERA_NAME = /^(vid|img|pxl|mvimg|mov|dsc|dji|gopr|gx|screen[ _-]?record\w*|screenrecorder|record|whatsapp|signal|telegram|snapchat|video)[ _-]?\d|^\d[\d _.-]{5,}$/i;
async function videoPoster(file, q, alive) {
  const st = fs.statSync(file);
  const camera = CAMERA_NAME.test(path.basename(file, path.extname(file)));
  return posterBeside(file)
    || await posterFfmpeg(file, st, 'embed', alive)
    || (camera ? null : await posterOnline(q || movieQuery(path.basename(file))));
  // Filmden kare çıkarma kaldırıldı: kutunun işlemcisini ve kartını yorup kanal/filmleri yavaşlatıyordu
}
app.get('/api/media/poster', async (req, res) => {
  const alive = () => !req.socket.destroyed;
  try {
    const rel = String(req.query.path || '');
    if (!rel || srcCtx.isRemote(rel)) return res.status(404).end();
    const full = safeResolve(rel);
    const st = fs.statSync(full);
    let img = null;
    if (st.isDirectory()) {
      const fi = folderInfo(full);
      const q = movieQuery(path.basename(full));
      if (fi && fi.image) img = fi.image;
      else if (fi && fi.videos.length === 1) img = posterBeside(fi.videos[0]) || await posterOnline(q) || await videoPoster(fi.videos[0], q, alive);
      else if (fi && fi.videos.length > 1) img = await posterOnline({ ...q, tv: true }) || await posterOnline(q);
    } else if (VIDEO_EXT_P.includes(path.extname(full).toLowerCase())) {
      // Klasörde tek film varsa klasörün adı genelde daha temizdir ("Film Adı (2010)/film.mkv")
      const parent = path.basename(path.dirname(full));
      const fq = movieQuery(path.basename(full));
      const fi = folderInfo(path.dirname(full));
      const pq = movieQuery(parent);
      const generic = /^(film|movie|video|main|feature|sample|\d+)$/i.test(fq.title) || fq.title.length < 2;
      const q = fi && fi.videos.length === 1 && (generic || (!fq.year && pq.year)) ? pq : fq;
      img = await videoPoster(full, q, alive);
    }
    if (!img) return res.status(404).end();
    // Tarayıcı her seferinde sorsun (değişmediyse kısa "304" döner): afiş sonradan bulunursa/değişirse hemen görünür
    res.set('Cache-Control', 'private, no-cache');
    res.sendFile(img, { lastModified: true, etag: true });
  } catch {
    if (!res.headersSent) res.status(404).end();
  }
});

// ---- Dosyalar: küçük resimler ve kategoriler ----
const FM_KIND_EXT = {
  video: /\.(mp4|mkv|avi|mov|webm|m4v|ts|wmv|flv|3gp)$/i,
  audio: /\.(mp3|flac|wav|aac|m4a|m4b|ogg|oga|opus|wma)$/i,
  image: /\.(jpe?g|png|gif|webp|heic|bmp)$/i,
  doc: /\.(pdf|epub|mobi|azw3|docx?|xlsx?|pptx?|odt|txt|md|csv|json|zip|rar|7z|apk|srt|m3u8?)$/i
};
// Küçük resim: film → kapak/kare, resim → küçültülmüş, müzik → gömülü kapak, klasör → içindeki kapak
app.get('/api/fm/thumb', async (req, res) => {
  const alive = () => !req.socket.destroyed;
  try {
    const rel = String(req.query.path || '');
    if (!rel || srcCtx.isRemote(rel)) return res.status(404).end();
    const full = safeResolve(rel);
    const st = fs.statSync(full);
    let img = null;
    if (st.isDirectory()) {
      const fi = folderInfo(full);
      if (fi && fi.image) img = fi.image;
      else if (fi && fi.videos.length === 1) img = posterBeside(fi.videos[0]) || await posterFfmpeg(fi.videos[0], fs.statSync(fi.videos[0]), 'embed');
    } else if (FM_KIND_EXT.video.test(full)) {
      img = await videoPoster(full, null, alive);
    } else if (FM_KIND_EXT.image.test(full)) {
      // Küçükse olduğu gibi; büyükse ffmpeg ile küçült (ffmpeg yoksa 3 MB'a kadar olduğu gibi)
      if (st.size < 300 * 1024 || /\.gif$/i.test(full)) img = full;
      else img = await posterFfmpeg(full, st, 'thumb', alive) || (st.size < 3 * 1024 * 1024 ? full : null);
    } else if (FM_KIND_EXT.audio.test(full)) {
      const c = await extractCover(full).catch(() => null);
      if (c && c.data) { res.set('Cache-Control', 'private, max-age=86400'); return res.type(c.mime || 'image/jpeg').send(c.data); }
    }
    if (!img) return res.status(404).end();
    res.set('Cache-Control', 'private, no-cache');
    res.sendFile(img, { lastModified: true, etag: true });
  } catch {
    if (!res.headersSent) res.status(404).end();
  }
});
// Kategori: tüm yerel depolamada bu türdeki dosyalar (en yeniler önce). Android'in kendi klasörleri ve gizli klasörler atlanır.
app.get('/api/fm/find', async (req, res) => {
  const kind = String(req.query.kind || '');
  const re = FM_KIND_EXT[kind];
  if (!re) return res.status(400).json({ error: 'Bilinmeyen tür' });
  const roots = BOX && !process.env.MEDIA_ROOT ? boxMediaRoots() : [{ name: 'Medya', dir: MEDIA_ROOT }];
  const out = [], t0 = Date.now();
  let dirs = 0, truncated = false;
  const walk = async (dir, relParts, depth) => {
    if (out.length >= 3000 || dirs > 20000 || Date.now() - t0 > 10000) { truncated = true; return; }
    dirs++;
    let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth >= 9 || FM_ALWAYS_HIDE.test(e.name) || e.name === 'node_modules') continue;
        await walk(full, relParts.concat(e.name), depth + 1);
      } else if (re.test(e.name)) {
        let st; try { st = await fs.promises.stat(full); } catch { continue; }
        out.push({ name: e.name, type: 'file', path: relParts.concat(e.name).join('/'), size: st.size, mtime: st.mtimeMs, folder: relParts.join('/') });
        if (out.length >= 3000) { truncated = true; return; }
      }
    }
  };
  try {
    // MEDIA_ROOT'lu kurulumda yollar kökten başlar (safeResolve ile aynı)
    for (const r of roots) if (fs.existsSync(r.dir)) await walk(r.dir, BOX && !process.env.MEDIA_ROOT ? [r.name] : [], 0);
    out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    res.json({ kind, items: out, truncated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/media/info', async (req, res) => {
  const isLocal = req.query.local === '1';
  let input;
  try { input = isLocal ? safeResolve(req.query.src || '') : resolveRemoteSrc(req.query.src); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  if (!input) return res.status(400).json({ error: 'src gerekli' });
  if (mediaInfoCache.has(input)) return res.json(mediaInfoCache.get(input));
  const cacheKey = input;
  let viaProxy = false;
  if (!isLocal && await sniffHls(input)) { input = `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(input)}`; viaProxy = true; }
  const runInfo = ua => {
  const args = ['-v', 'error'];
  if (!isLocal && !viaProxy) args.push('-user_agent', ua, '-rw_timeout', '15000000');
  if (viaProxy) { args.push('-allowed_extensions', 'ALL'); if (hlsPickyOpt) args.push('-extension_picky', '0'); }
  args.push('-analyzeduration', '5000000', '-probesize', '5000000',
    '-show_entries', 'format=duration,format_name:stream=index,codec_type,codec_name,height,channels:stream_tags=language,title',
    '-of', 'json', '-i', input);
  return new Promise(resolve => {
    const p = ffSpawn(FFPROBE_BIN, args);
    let o = '';
    p.stdout.on('data', d => { o += d; });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 20000);
    p.on('exit', () => { clearTimeout(timer); try { resolve(JSON.parse(o)); } catch { resolve(null); } });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
  });
  };
  let out = await runInfo(isLocal ? '' : uaFor(input));
  if (!out && !isLocal && !viaProxy && uaFor(input) !== BROWSER_UA) {
    out = await runInfo(BROWSER_UA);
    if (out) rememberBrowserHost(input);
  }
  if (!out) return res.status(502).json({ error: 'Dosya bilgisi alınamadı' });
  const streams = out.streams || [];
  const tag = (st, k) => (st.tags && (st.tags[k] || st.tags[k.toUpperCase()])) || '';
  const v = streams.find(st => st.codec_type === 'video');
  const info = {
    duration: parseFloat(out.format && out.format.duration) || 0,
    container: (out.format && out.format.format_name) || '',
    video: v ? { codec: v.codec_name, height: v.height || 0 } : null,
    audio: streams.filter(st => st.codec_type === 'audio').map((st, n) => ({
      n, codec: st.codec_name, channels: st.channels || 0, lang: tag(st, 'language'), title: tag(st, 'title')
    })),
    subs: streams.filter(st => st.codec_type === 'subtitle').map((st, n) => ({
      n, codec: st.codec_name, lang: tag(st, 'language'), title: tag(st, 'title'), text: TEXT_SUBS.has(st.codec_name)
    }))
  };
  mediaInfoCache.set(cacheKey, info);
  if (mediaInfoCache.size > 300) mediaInfoCache.delete(mediaInfoCache.keys().next().value);
  res.json(info);
});

// GET /api/session/start?src=...&local=0|1&live=0|1&mode=auto|transcode|copy
app.get('/api/session/start', async (req, res) => {
  const reqStart = Date.now();
  const isLocal = req.query.local === '1';
  const mode = ['auto', 'transcode', 'copy'].includes(req.query.mode) ? req.query.mode : 'copy';
  const lowres = req.query.q === '720';
  const start = Math.max(0, parseFloat(req.query.start) || 0);
  const audio = req.query.audio != null && req.query.audio !== '' ? parseInt(req.query.audio, 10) : 0;
  const subs = String(req.query.subs || '').split(',').filter(x => /^\d+$/.test(x)).map(Number).slice(0, 12);
  let input;
  const live = req.query.live === '1';
  try {
    input = isLocal ? safeResolve(req.query.src || '') : resolveRemoteSrc(req.query.src);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!input) return res.status(400).json({ error: 'src gerekli' });
  let hlsInput = false;
  if (!live && !isLocal && await sniffHls(input)) {
    input = `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(input)}`;
    hlsInput = true;
  }

  // Aynı anda tek canlı oturum: yeni kanal açılınca eskisini kapat (sağlayıcı bağlantı limiti)
  if (live) for (const [id, s] of sessions) if (s.live) stopSession(id);
  // Kutu: tek kullanıcılı, zayıf işlemci. Film sarılınca/yeniden açılınca eski film oturumu kapatılsın
  // (yoksa her biri filmi sonuna kadar paketlemeye devam ediyor, birkaç tanesi işlemciyi dolduruyordu)
  if (!live && BOX) for (const [id, s] of sessions) if (!s.live) stopSession(id);

  // Canlı HLS'yi ffmpeg'e kendi aracı bağlantımız üzerinden ver: sağlayıcı ffmpeg'in doğrudan
  // liste yenilemesini "HTTP 509" ile reddediyor, tarayıcıların kullandığı bu yol ise sorunsuz
  if (live && !isLocal && /\.m3u8(\?|$)/i.test(input)) {
    input = `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(input)}`;
  }

  let transcode = mode === 'transcode';
  if (mode === 'auto') transcode = needsTranscode(await probeAny(input, !isLocal));

  const id = crypto.randomUUID();
  const dir = path.join(HLS_TMP_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const session = { id, dir, live, started: reqStart, lastAccess: Date.now(), idleLimit: live ? 45000 : 20 * 60000 };
  sessions.set(id, session);
  res.on('close', () => { if (!res.writableEnded) session.cancelled = true; });

  if (lowres) transcode = true;
  // Kutu: görüntü hiç kodlanmaz. Film parçaları fMP4 (Safari HEVC'yi yalnızca fMP4 HLS'te oynatıyor;
  // HEVC'de "hvc1" etiketi gerekli). Canlı kanalları istemci zaten doğrudan oynatıyor.
  let fmp4 = false, hvc1 = false;
  if (NO_VIDEO_ENCODE) {
    transcode = false;
    if (!live) {
      fmp4 = true;
      const st = await probeAny(input, !isLocal && !hlsInput).catch(() => null);
      const v = st && st.find(x => x.codec_type === 'video');
      hvc1 = !!(v && /hevc|h265/i.test(v.codec_name || ''));
    }
  }
  const base = { input, isRemote: !isLocal && !hlsInput, live, transcode, dir, lowres, start, audio, subs, hlsInput, fmp4, hvc1 };
  const resetDir = () => {
    try { session.proc.kill('SIGKILL'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  };
  let ok = await runFfmpeg(session, { ...base, hw: transcode && vaapiOk });
  // Sağlayıcı reddettiyse (önceki kanalın oturumu henüz kapanmadı): biraz bekleyip tekrar dene
  // Kaynak VLC kimliğini reddetti (403): beklemeden tarayıcı kimliğiyle dene
  if (!ok && session.forbidden && base.isRemote && uaFor(input) !== BROWSER_UA && !session.cancelled) {
    console.error('Kaynak 403 verdi, tarayıcı kimliğiyle tekrar deneniyor');
    base.ua = BROWSER_UA;
    resetDir();
    session.sourceRejected = false; session.forbidden = false;
    ok = await runFfmpeg(session, { ...base, hw: transcode && vaapiOk });
    if (ok) rememberBrowserHost(input);
  }
  for (let attempt = 1; !ok && session.sourceRejected && !session.forbidden && !session.cancelled && attempt <= 2; attempt++) {
    console.error(`Sağlayıcı yayını vermedi, ${attempt * 1.5} sn sonra tekrar deneniyor (${attempt}/2)`);
    await new Promise(r => setTimeout(r, attempt * 1500));
    if (session.cancelled) break;
    resetDir();
    session.sourceRejected = false;
    ok = await runFfmpeg(session, { ...base, hw: transcode && vaapiOk });
  }
  if (!ok && transcode && vaapiOk && !session.cancelled && !session.sourceRejected) {
    console.error('VAAPI başarısız, yazılım transcode deneniyor');
    try { session.proc.kill('SIGKILL'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    ok = await runFfmpeg(session, { ...base, hw: false });
  }
  if (!ok) {
    stopSession(id);
    if (session.cancelled) return;
    return res.status(500).json({ error: 'Akış dönüştürülemedi (kaynak yanıt vermedi veya zaman aşımı)' });
  }
  session.lastAccess = Date.now();
  res.json({ id, playlist: `/api/session/${id}/index.m3u8`, transcoded: transcode, start: live ? 0 : start,
    subs: live ? [] : subs.map(n => ({ n, url: `/api/session/${id}/sub_${n}.vtt` })) });
});

app.get('/api/session/:id/:file', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).send('Bulunamadı');
  s.lastAccess = Date.now();
  const filePath = path.join(s.dir, path.basename(req.params.file));
  if (!fs.existsSync(filePath)) {
    // Altyazı henüz yazılmadıysa boş WebVTT ver
    if (/\.vtt$/.test(filePath)) { res.setHeader('Content-Type', 'text/vtt'); res.setHeader('Cache-Control', 'no-store'); return res.send('WEBVTT\n\n'); }
    return res.status(404).send('Segment bulunamadı');
  }
  res.setHeader('Cache-Control', 'no-store');
  if (!s.live && /\.m3u8$/.test(filePath)) {
    const pl = fs.readFileSync(filePath, 'utf-8');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    return res.send(pl.includes('#EXT-X-START') ? pl : pl.replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'));
  }
  res.sendFile(filePath);
});

app.post('/api/session/stop', (req, res) => {
  stopSession(req.body && req.body.id);
  res.json({ ok: true });
});

// ---- Canlı kanal, yalnızca ses (iPhone ekranı kilitliyken) ----
// Kilit ekranında görüntü gösterilmiyor ama yayın adresi çalınırsa görüntü de indiriliyor (UHD'de saatte GB'larca
// mobil veri, boşuna pil). Burada kanalın sadece sesi ~96 kbps AAC olarak akıtılır.
app.get('/api/live-audio', (req, res) => {
  if (!HAS_FFMPEG) return res.status(501).send('ffmpeg yok');
  let src = String(req.query.src || '');
  if (src.startsWith('/') && !src.startsWith('//')) src = `http://127.0.0.1:${PORT}${src}`;   // kendi oturumumuz / aracımız
  else if (/^https?:\/\//i.test(src)) src = `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(src)}`;
  else return res.status(400).send('Adres geçersiz');
  const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-rw_timeout', '15000000'];
  if (/\.m3u8(\?|$)|m3u8/i.test(src)) {
    args.push('-live_start_index', '-2', '-http_multiple', '0', '-allowed_extensions', 'ALL');
    if (hlsPickyOpt) args.push('-extension_picky', '0');
  }
  args.push('-analyzeduration', '2000000', '-i', src, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
    '-f', 'adts', 'pipe:1');
  const ff = ffSpawn(FFMPEG_BIN, args);
  let started = false;
  const kill = () => { try { ff.kill('SIGKILL'); } catch {} };
  req.on('close', kill);
  ff.stdout.on('data', d => {
    if (!started) {
      started = true;
      res.writeHead(200, { 'Content-Type': 'audio/aac', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    }
    res.write(d);
  });
  let err = '';
  ff.stderr.on('data', d => { if (err.length < 2000) err += d; });
  ff.on('exit', code => {
    if (code && err) console.error('canlı ses ffmpeg:', redact(err.trim().split('\n').slice(-2).join(' | ')));
    if (!started && !res.headersSent) res.status(502).send('Ses alınamadı'); else res.end();
  });
  ff.on('error', () => { if (!res.headersSent) res.status(500).send('ffmpeg başlatılamadı'); });
});

// ---- Sürüş modu (Tesla): araç hareket halindeyken Tesla tarayıcısı <video> öğesini donduruyor.
// Görüntü <canvas>'a JSMpeg ile çizilirse etkilenmiyor. Burada kanal/film ffmpeg ile MPEG-1 + MP2
// olarak MPEG-TS'e çevrilip HTTP üzerinden akıtılır (gerçek zamanlı). Diğer cihazlar bu ucu kullanmaz.
// Kutuda da çalışır (kutunun ffmpeg'inde MPEG-1 kodlayıcı varsa); kutuda varsayılan 480p.
let driveOk = false;
(function testDrive() {
  if (!HAS_FFMPEG) return;
  const t = ffSpawn(FFMPEG_BIN, ['-hide_banner', '-encoders']);
  let out = '';
  t.stdout.on('data', d => { out += d; });
  t.on('exit', () => {
    driveOk = /\bmpeg1video\b/.test(out) && /\bmp2\b/.test(out);
    console.log('Sürüş modu: ' + (driveOk ? 'hazır' : 'yok (ffmpeg MPEG-1 kodlayamıyor)'));
  });
  t.on('error', () => {});
})();
const DRIVE_DEFAULT_H = BOX ? 480 : 720;
let driveProc = null;
const driveSubFile = id => path.join(HLS_TMP_ROOT, 'drive-' + id + '.vtt');
app.get('/api/drive', (req, res) => {
  if (!driveOk) return res.status(501).json({ error: 'Bu sunucuda sürüş modu yok' });
  const live = req.query.live !== '0';
  const isLocal = req.query.local === '1';
  let input;
  try {
    input = isLocal ? safeResolve(String(req.query.src || '')) : resolveRemoteSrc(String(req.query.src || ''));
  } catch (e) { return res.status(400).json({ error: e.message }); }
  if (input && !isLocal && input.startsWith('/')) input = `http://127.0.0.1:${PORT}${input}`;
  if (!input || (!isLocal && !/^https?:\/\//i.test(input))) return res.status(400).json({ error: 'src gerekli' });
  const reqH = parseInt(req.query.h, 10);
  const H = [360, 480, 540, 720].includes(reqH) ? reqH : DRIVE_DEFAULT_H;
  const vb = H >= 720 ? '2500k' : H >= 540 ? '1800k' : '1200k';
  const start = live ? 0 : Math.max(0, parseFloat(req.query.start) || 0);
  const audio = Math.max(0, parseInt(req.query.audio, 10) || 0);
  const sub = /^\d+$/.test(String(req.query.sub || '')) ? parseInt(req.query.sub, 10) : null;
  const id = /^[a-z0-9]{6,32}$/i.test(String(req.query.id || '')) ? String(req.query.id) : null;

  // Sağlayıcı tek bağlantıya izin veriyor: önceki sürüş akışını ve canlı oturumları kapat
  if (driveProc) { driveProc.superseded = true; try { driveProc.kill('SIGKILL'); } catch {} driveProc = null; }
  for (const [sid, s] of sessions) if (s.live) stopSession(sid);

  const args = ['-hide_banner', '-loglevel', 'warning', '-fflags', '+genpts+discardcorrupt'];
  const isHls = !isLocal && /\.m3u8(\?|$)/i.test(input);
  if (isHls) {
    // HLS kendi aracımız üzerinden (sağlayıcı ffmpeg'in doğrudan liste yenilemesini reddediyor)
    input = `http://127.0.0.1:${PORT}/api/xtream-stream?url=${encodeURIComponent(input)}`;
    if (live) args.push('-live_start_index', '-3', '-seg_max_retry', '5', '-http_multiple', '0');
    args.push('-allowed_extensions', 'ALL');
    if (hlsPickyOpt) args.push('-extension_picky', '0');
  } else if (!isLocal) {
    args.push('-user_agent', uaFor(input), '-reconnect', '1', '-reconnect_streamed', '1',
      '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5');
  }
  // Gerçek zamanlı oku: JSMpeg gelen her şeyi hemen oynatır, hızlı gelirse görüntü koşar
  if (readrateOk) args.push('-readrate', '1', '-readrate_initial_burst', '3');
  else args.push('-re');
  // Donanımla çöz (4K/HEVC kanallarda işlemciyi rahatlatır). Bazı HD kanallarda (1080i) donanım çözücü
  // hiç görüntü vermeden kapanabiliyor; o zaman aşağıda aynı kanal donanımsız yeniden açılır.
  const HW_AT = args.length;
  if (vaapiOk) args.push('-hwaccel', 'vaapi', '-hwaccel_device', VAAPI_DEVICE);
  // Kutu: telefon işlemcisi H.264/HEVC'yi yazılımla çözüyor. Döngü filtresini anahtar kareler dışında atlamak
  // çözmeyi belirgin hızlandırır (480p'ye küçültülünce farkı görünmez); küçültme de en hızlı yöntemle.
  if (BOX) args.push('-skip_loop_filter', 'nokey');
  if (start > 0) args.push('-ss', String(start));
  args.push('-analyzeduration', '2000000', '-i', input,
    '-map', '0:v:0?', '-map', `0:a:${audio}?`,
    // HD yayınların çoğu geçmeli (1080i): yalnız geçmeli karelerde ayıkla, yoksa hareketli sahnede tırtıklı görünür
    '-vf', `${BOX ? '' : 'yadif=mode=0:deint=1,'}scale=-2:min(${H}\\,ih)${BOX ? ':flags=fast_bilinear' : ''},format=yuv420p`, '-r', '25',
    '-c:v', 'mpeg1video', '-b:v', vb, '-maxrate', vb, '-bufsize', '1000k', '-bf', '0', '-g', '25',
    // Sesteki boşlukları doldur / taşmaları kırp: ses örnek sayısı zamanla birebir kalsın (istemci görüntüyü sese kilitliyor)
    '-af', 'aresample=async=1000', '-c:a', 'mp2', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-f', 'mpegts', '-muxdelay', '0.001', 'pipe:1');
  // Film altyazısı (dosyanın içindeki yazı altyazı): akışla birlikte dosyaya yazılır, istemci okur
  // (zamanlar akışın başından itibaren; istemci başlangıç saniyesini ekler)
  let subPath = null;
  if (!live && sub != null && id) {
    subPath = driveSubFile(id);
    try { fs.mkdirSync(HLS_TMP_ROOT, { recursive: true }); fs.rmSync(subPath, { force: true }); } catch {}
    args.push('-map', `0:s:${sub}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', subPath);
  }

  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const cleanSub = () => { if (subPath) setTimeout(() => { try { fs.rmSync(subPath, { force: true }); } catch {} }, 60000); };
  let closed = false, ff = null;
  const run = (hw) => {
    const a = hw ? args : args.filter((x, i) => i < HW_AT || i >= HW_AT + (vaapiOk ? 4 : 0));
    const p = ffSpawn(FFMPEG_BIN, a);
    ff = p; driveProc = p;
    console.log(`Sürüş modu akışı başladı (${live ? 'canlı' : 'film ' + Math.round(start) + ' sn'}, ${H}p${hw && vaapiOk ? ', donanım' : ''})`);
    let bytes = 0;
    p.stdout.on('data', d => { bytes += d.length; if (!closed && !res.write(d)) { p.stdout.pause(); res.once('drain', () => p.stdout.resume()); } });
    p.stderr.on('data', d => { const s = redact(d).trim(); if (s) console.log('sürüş ffmpeg: ' + s.slice(0, 300)); });
    p.on('exit', code => {
      if (driveProc === p) driveProc = null;
      if (closed || p.superseded) { try { res.end(); } catch {} return cleanSub(); }
      // Hiç veri çıkmadan kapandıysa ve donanım kullanıldıysa: donanımsız bir kez daha dene
      if (bytes < 4096 && hw && vaapiOk) { console.log(`sürüş: donanımla açılamadı (kod ${code}), yazılımla deneniyor`); return run(false); }
      if (bytes < 4096) console.log(`sürüş: kanal açılamadı (ffmpeg kod ${code})`);
      try { res.end(); } catch {}
      cleanSub();
    });
    p.on('error', () => { try { res.end(); } catch {} });
  };
  run(true);
  const stop = () => { closed = true; try { ff && ff.kill('SIGKILL'); } catch {} if (driveProc === ff) driveProc = null; };
  req.on('close', stop);
  res.on('close', stop);
});
app.get('/api/drive/sub/:id', (req, res) => {
  if (!/^[a-z0-9]{6,32}$/i.test(req.params.id)) return res.status(400).end();
  res.set('Cache-Control', 'no-store');
  fs.readFile(driveSubFile(req.params.id), 'utf-8', (err, text) => res.type('text/vtt').send(err ? '' : text));
});

// Kimse izlemiyorsa ffmpeg'i kapat (bağlantı ve CPU sızıntısını önler)
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastAccess > s.idleLimit) stopSession(id);
}, 10000);

// Eski istemciler için uyumluluk
app.get('/api/remux/start', (req, res) => {
  const q = new URLSearchParams({ src: req.query.src || '', local: req.query.type === 'local' ? '1' : '0', live: '0', mode: 'copy' });
  res.redirect(307, '/api/session/start?' + q.toString());
});

// ---- Transcode gerektiren kanalları hatırla ----
app.post('/api/state/transcode-key', (req, res) => {
  const key = req.body && req.body.key;
  if (key && !state.transcodeKeys.includes(key)) {
    state.transcodeKeys.push(key);
    if (state.transcodeKeys.length > 500) state.transcodeKeys.shift();
    saveState(state);
  }
  res.json({ ok: true });
});

// ---- Jellyfin: aynı adres üzerinden (player.dedplay.nl/web/...) ----
// Jellyfin başka bir adresten iframe ile açılınca tarayıcı (özellikle iPhone/Safari ve Tesla)
// girişi saklamıyordu. Aynı adresten açılınca Jellyfin'in kendi girişi ("Beni Hatırla") kalıcı olur.
// Kalan bütün istekler (/web, /Users, /Items, /socket ...) Jellyfin'e aktarılır
function jfTarget(url) { return new URL(JF_UPSTREAM + url); }
app.use((req, res, next) => {
  if (!JF_PROXY || req.path.startsWith('/api/')) return next();
  const u = jfTarget(req.originalUrl);
  const mod = u.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: u.host };
  Object.keys(headers).forEach(k => { if (k.startsWith('cf-') || k === 'cdn-loop') delete headers[k]; });
  const up = mod.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers }, upRes => {
    const h = { ...upRes.headers };
    if (h.location) {
      try {
        const loc = new URL(h.location, JF_UPSTREAM + '/');
        if (loc.host === u.host || (JF_PUBLIC_HOST && loc.host === JF_PUBLIC_HOST)) h.location = loc.pathname + loc.search;
      } catch {}
    }
    delete h['x-frame-options'];
    res.writeHead(upRes.statusCode, h);
    upRes.pipe(res);
  });
  up.on('error', e => { if (!res.headersSent) res.status(502).send('Jellyfin\'e ulaşılamadı: ' + e.message); else res.end(); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
});

let lanOpen = 0, lanLastAt = Date.now();
const server = app.listen(PORT, () => {
  console.log(`Tesla Player ${PORT} portunda çalışıyor, medya kökü: ${BOX && !process.env.MEDIA_ROOT ? boxMediaRoots().map(r => r.dir).join(', ') || '(depolama izni yok)' : MEDIA_ROOT}`);
  if (JF_PROXY) console.log(`Jellyfin bu adres üzerinden açılıyor (kaynak: ${JF_UPSTREAM})`);
  if (BOX) {
    const c = readBoxConfig();
    if (c.TUNNEL_URL && c.TUNNEL_KEY) {
      boxTunnel = tunnel.startBoxClient({ url: c.TUNNEL_URL, key: c.TUNNEL_KEY, localPort: PORT, name: 'Tesla Player Box' });
    }
  }
});
if (BOX) server.on('connection', s => {
  if (/^(::ffff:)?127\.|^::1$/.test(s.remoteAddress || '')) return;
  lanOpen++;
  s.on('close', () => { lanOpen--; lanLastAt = Date.now(); });
});
// Jellyfin ve PlayStation canlı bağlantısı (websocket) aktarımı
server.on('upgrade', (req, socket, head) => {
  // Kutunun tünel bağlantısı
  if (req.url.startsWith('/api/box-tunnel')) {
    if (boxHub && !isBoxHost(req)) return boxHub.acceptBox(req, socket, head);
    return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  }
  if (boxHub && isBoxHost(req)) return socket.destroy();   // tünelden websocket geçmiyor (gerek de yok)
  if (!BOX && isLiveHost(req)) return socket.destroy();
  const ps = PS_UPSTREAM && /^\/hubs\//i.test(req.url);   // PlayStation kolu ve yayın bağlantısı
  if (!ps && (!JF_PROXY || req.url.startsWith('/api/'))) return socket.destroy();
  const u = ps ? null : jfTarget(req.url);
  const mod = u && u.protocol === 'https:' ? https : http;
  const up = ps ? psRequest(req) : mod.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: { ...req.headers, host: u.host } });
  up.on('upgrade', (upRes, upSocket, upHead) => {
    let raw = 'HTTP/1.1 101 Switching Protocols\r\n';
    for (const [k, v] of Object.entries(upRes.headers)) (Array.isArray(v) ? v : [v]).forEach(x => { raw += `${k}: ${x}\r\n`; });
    socket.write(raw + '\r\n');
    if (upHead && upHead.length) socket.write(upHead);
    if (head && head.length) upSocket.write(head);
    upSocket.pipe(socket).pipe(upSocket);
    const kill = () => { socket.destroy(); upSocket.destroy(); };
    socket.on('error', kill); upSocket.on('error', kill);
    socket.on('close', kill); upSocket.on('close', kill);
  });
  up.on('response', r => { socket.end(`HTTP/1.1 ${r.statusCode} Error\r\n\r\n`); });
  up.on('error', () => socket.destroy());
  up.end();
});
