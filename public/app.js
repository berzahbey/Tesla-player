function supportsNativeHls() {
  const testVideo = document.createElement('video');
  return testVideo.canPlayType('application/vnd.apple.mpegurl') !== '';
}

function detectPlatform() {
  const ua = navigator.userAgent || "";
  let platform;
  // ?tesla=1 bu tarayıcıyı kalıcı olarak Tesla say (araç tarayıcısının kimliği tanınmazsa); ?tesla=0 geri alır.
  // Hem tarayıcı deposuna hem çereze yazılır (biri silinse de diğeri kalsın).
  const forceQ = new URLSearchParams(location.search).get('tesla');
  const ck = v => { try { document.cookie = 'tp-force-tesla=' + v + ';path=/;max-age=' + (v ? 315360000 : 0) + ';SameSite=Lax'; } catch {} };
  try { if (forceQ === '1') { localStorage.setItem('tp-force-tesla', '1'); ck('1'); } else if (forceQ === '0') { localStorage.removeItem('tp-force-tesla'); ck(''); } } catch {}
  let forced = false;
  try { forced = localStorage.getItem('tp-force-tesla') === '1' || /(?:^|;\s*)tp-force-tesla=1/.test(document.cookie); } catch {}
  if (forced && forceQ !== '0') { try { localStorage.setItem('tp-force-tesla', '1'); } catch {} ck('1'); }
  // Tesla tarayıcısı: kimlikte "Tesla/…" ya da "QtCarBrowser"; yoksa "(X11; GNU/Linux)" (yalnızca Tesla böyle yazar)
  // ya da dokunmatik ekranlı (Android olmayan) Linux tarayıcısı
  const linuxTouch = /X11|Linux/i.test(ua) && !/Android|CrOS/i.test(ua) && (navigator.maxTouchPoints || 0) > 0;
  const teslaUa = (/Tesla|QtCarBrowser/i.test(ua) || /X11; GNU\/Linux/i.test(ua) || linuxTouch) && !/TeslaPlayerTV/.test(ua);
  // Mac / Windows / iPhone / Android / TV: /arac ya da ?tesla=1 açılmış olsa da Tesla sayılmaz (sürüş/park modu çıkmaz)
  const otherDevice = /iPhone|iPad|iPod|Macintosh|Mac OS X|Windows|Android|CrOS|TeslaPlayerTV/i.test(ua);
  if (!otherDevice && (window.TP_CAR || (forced && forceQ !== '0') || teslaUa)) {
    platform = "tesla";
  } else if (/TeslaPlayerTV/.test(ua) || (/Android/i.test(ua) && /\bTV\b|AFT|BRAVIA|MiBOX|MIBOX|Google ?TV|SMART-TV|AndroidTV|Chromecast/i.test(ua))) {
    platform = "tv";
  } else if (/iPhone|iPad|iPod|Android/i.test(ua)) {
    platform = "mobile";
  } else {
    platform = "desktop";
  }
  // Önizleme (⚙ Ayarlar): Mac/PC'de yalnızca Tesla görünümü (büyük düğmeler, alttaki oynatıcı); sürüş modu ve direksiyon kapalı kalır
  let preview = false;
  try { preview = platform === 'desktop' && localStorage.getItem('tp-tesla-preview') === '1'; } catch {}
  document.body.classList.add("platform-" + (preview ? 'tesla' : platform));
  if (preview) document.body.classList.add('tesla-preview');
  return platform;
}
const currentPlatform = detectPlatform();

let appState = {};
let xtreamEnabled = false;

async function fetchState() {
  const r = await fetch('/api/state');
  appState = await r.json();
}

async function postJson(endpoint, body) {
  try {
    const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: j.error || ('Hata ' + r.status) };
    return j;
  } catch (e) { return { ok: false, error: e.message }; }
}

function saveStateField(endpoint, body) {
  fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).catch(() => {});
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
    // Son açık sekme sunucuda: sayfa yeniden açılınca oradan devam
    if (!restoringTab) saveStateField('/api/state/ui', { tab: btn.dataset.tab });
  });
});
let restoringTab = false;
function restoreTab() {
  const t = startTab();
  const btn = t && document.querySelector(`.tab-btn[data-tab="${t}"]`);
  if (!btn || btn.style.display === 'none' || btn.classList.contains('active')) return;
  restoringTab = true; btn.click(); restoringTab = false;
}
function startTab() { return (appState.ui && appState.ui.tab) || 'iptv'; }

// ===== Kutu: Canlı TV kaynağı "Sunucu" (dedplay) =====
// Kutunun IPTV / M3U sekmesi kanal listelerini, favorileri ve yayını dedplay'in canlı TV kapısından
// (https://live.<alan>/k/<anahtar>) alır: görüntü kutunun aracı sunucusundan geçmez, dönüştürme dedplay'de.
// Listeler/Xtream hesapları yalnızca dedplay'de tutulur. Sunucuya ulaşılamazsa kutunun kendi listeleri kullanılır.
// Kutuda yerel dosyalar (filmler, müzik, kitaplar) her zaman kutudan gelir.
var liveApi = '';        // kutu: dedplay'in canlı TV kapısı
var liveOn = false;      // canlı TV şu an sunucudan mı
const liveRemoteSess = new Set();
const LIVE_STATE_KEYS = ['m3uLists', 'm3uSource', 'activeM3u', 'iptvMode', 'xtreamAccounts', 'activeXtream', 'xtreamSection',
  'xtreamCategory', 'lastChannel', 'resumeXtream', 'transcodeKeys', 'favorites', 'favoritesManualOrder'];
const LIVE_STATE_POST = /^\/api\/state\/(m3u-mode|m3u-select|xtream-select|last-channel|favorite-toggle|m3u-fav-fix|favorites-order|xtream-category|xtream-section|resume-xtream|transcode-key)$/;
function liveSrcRemote(v, isLocal) { v = String(v || ''); return !isLocal && (/^https?:/i.test(v) || v.startsWith('/api/xtream-stream')); }
function liveWants(u, body) {
  if (!liveOn || typeof u !== 'string' || u[0] !== '/') return false;
  const path = u.split('?')[0];
  if (/^\/api\/(xtream\/|xtream-stream$|m3u-proxy$|m3u-file-content$|live-audio$|remux\/start$)/.test(path)) return true;
  if (LIVE_STATE_POST.test(path)) return true;
  if (/^\/api\/(session\/start|drive|media\/info)$/.test(path)) {
    const q = new URLSearchParams(u.split('?')[1] || '');
    return liveSrcRemote(q.get('src'), q.get('local') === '1');
  }
  if (path === '/api/session/stop') { try { return liveRemoteSess.has(JSON.parse(body).id); } catch { return false; } }
  return false;
}
// Sunucuya giden isteklerde kapının tam adresini kökten adrese çevir (sunucunun durumuna anahtarlı adres yazılmasın)
function liveStrip(x) { return liveApi && typeof x === 'string' ? x.split(encodeURIComponent(liveApi)).join('').split(liveApi).join('') : x; }
function liveUrl(u) { return liveWants(u) ? liveApi + liveStrip(u) : u; }
const fetch0 = window.fetch.bind(window);
window.fetch = function (u, o) {
  if (typeof u === 'string' && liveWants(u, o && o.body)) {
    if (o && typeof o.body === 'string') o = Object.assign({}, o, { body: liveStrip(o.body) });
    const p = fetch0(liveApi + liveStrip(u), o);
    if (u.startsWith('/api/session/start')) p.then(r => r.clone().json().then(d => { if (d && d.id) liveRemoteSess.add(d.id); })).catch(() => {});
    return p;
  }
  return fetch0(u, o);
};
function liveTimeoutFetch(u, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch0(u, { cache: 'no-store', signal: ctrl.signal }).then(r => { clearTimeout(t); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
}
function livePref() { return lsGet('tp-live-src', 'server'); }
// Sunucudan listeleri al; olmazsa kutunun kendi listeleri kalır. Dönüş: sunucunun ayarları ya da null
async function liveLoad() {
  try {
    const [cfg, st] = await Promise.all([liveTimeoutFetch(liveApi + '/api/config', 5000), liveTimeoutFetch(liveApi + '/api/state', 8000)]);
    for (const k of LIVE_STATE_KEYS) if (k in st) appState[k] = st[k];
    liveOn = true;
    document.body.classList.add('live-server');   // listeler dedplay'de yönetilir: burada yalnızca seçim
    dbg('canlı TV kaynağı: sunucu');
    return cfg;
  } catch (e) {
    dbg('canlı TV: sunucuya ulaşılamadı (' + e.message + ') -> kutunun listeleri');
    return null;
  }
}
function liveSourceUi(state) {
  const panel = document.getElementById('iptv-side-panel');
  if (!panel || document.getElementById('live-src')) return;
  const box = document.createElement('div');
  box.id = 'live-src';
  box.className = 'mode-switch';
  const pref = livePref();
  box.innerHTML = '<button class="mode-btn" data-src="server">🏠 Sunucu</button><button class="mode-btn" data-src="box">📦 Kutu</button>';
  box.querySelectorAll('button').forEach(b => {
    b.classList.toggle('active', b.dataset.src === (state === 'server' ? 'server' : 'box'));
    b.title = b.dataset.src === 'server' ? 'Canlı TV ev sunucusundan (dedplay): listeler orada, hızlı' : 'Canlı TV kutunun kendisinden (sunucu kapalıyken)';
    b.addEventListener('click', () => { if (b.dataset.src !== pref || state === 'down') { lsSet('tp-live-src', b.dataset.src); location.reload(); } });
  });
  panel.insertBefore(box, panel.firstChild);
  if (state === 'down') {
    const n = document.createElement('div');
    n.className = 'live-src-note';
    n.textContent = 'Ev sunucusuna ulaşılamadı: kutudaki listeler gösteriliyor.';
    panel.insertBefore(n, box.nextSibling);
  }
}

document.querySelectorAll('.drawer-toggle').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.target;
    const panel = document.getElementById(target === 'iptv' ? 'iptv-side-panel' : 'mp-side-panel');
    panel.classList.toggle('open');
  });
});

// Tam ekran: sadece oynatıcıyı değil bütün sekmeyi (liste + oynatıcı) tam ekrana al ki dokununca liste gelebilsin.
// iPhone Safari'de öğe tam ekranı yok -> sayfa içi tam ekran (sekme çubuğu gizlenir, oynatıcı ekranı kaplar).
function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
document.querySelectorAll('.fullscreen-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.closest('.tab-content') || document.getElementById(btn.dataset.target);
    const req = target.requestFullscreen || target.webkitRequestFullscreen;
    if (document.body.classList.contains('pseudo-fs')) {
      document.body.classList.remove('pseudo-fs');
    } else if (fsElement()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (req) {
      const r = req.call(target);
      if (r && r.catch) r.catch(() => document.body.classList.add('pseudo-fs'));
    } else {
      document.body.classList.add('pseudo-fs');
    }
  });
});
// body.fs-on: gerçek tam ekran, sayfa içi tam ekran ya da iPhone yan çevrilmiş
const landscapeMq = window.matchMedia('(orientation: landscape) and (max-height: 540px)');
function syncFs() {
  const on = !!fsElement() || document.body.classList.contains('pseudo-fs') ||
    (currentPlatform === 'mobile' && landscapeMq.matches);
  if (on === document.body.classList.contains('fs-on')) return;
  document.body.classList.toggle('fs-on', on);
  // Tam ekrana girince/çıkınca liste kapalı başlasın (dokununca açılır)
  document.querySelectorAll('.side-panel, .mp-browser').forEach(p => p.classList.remove('open'));
}
['fullscreenchange', 'webkitfullscreenchange'].forEach(ev => document.addEventListener(ev, () => {
  const el = fsElement();
  dbg(`tam ekran: ${el ? (el.id || el.tagName) : 'kapalı'}`);
  // Videonun kendi tam ekran düğmesi (ya da çift tık) sadece videoyu büyütür, liste gelemez:
  // çık ve bütün sekmeyi tam ekrana al
  if (el && el.tagName === 'VIDEO') {
    const tab = el.closest('.tab-content');
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    const req = tab && (tab.requestFullscreen || tab.webkitRequestFullscreen);
    if (tab && exit && req) {
      Promise.resolve(exit.call(document)).then(() => req.call(tab)).then(() => {}, e => dbg('sekme tam ekranı reddedildi: ' + (e && e.message)));
    }
  }
  syncFs();
}));
if (landscapeMq.addEventListener) landscapeMq.addEventListener('change', syncFs); else landscapeMq.addListener(syncFs);
new MutationObserver(syncFs).observe(document.body, { attributes: true, attributeFilter: ['class'] });
syncFs();

document.getElementById('mode-m3u-btn').addEventListener('click', () => setIptvMode('m3u'));
document.getElementById('mode-xtream-btn').addEventListener('click', () => setIptvMode('xtream'));

function setIptvMode(mode) {
  document.getElementById('mode-m3u-btn').classList.toggle('active', mode === 'm3u');
  document.getElementById('mode-xtream-btn').classList.toggle('active', mode === 'xtream');
  document.getElementById('m3u-mode').style.display = mode === 'm3u' ? 'block' : 'none';
  document.getElementById('xtream-mode').style.display = mode === 'xtream' ? 'block' : 'none';
  saveStateField('/api/state/m3u-mode', { mode });

  if (mode === 'xtream') {
    renderXtreamAccounts();
    if (!xtreamEnabled) {
      document.getElementById('xt-main').style.display = 'none';
      document.getElementById('xt-acc-form').style.display = 'block';
      return;
    }
    const lastCat = appState.xtreamCategory;
    if (currentXtSection === 'fav' || (!lastCat && favList('xtream').length && !setIptvMode.opened)) showXtreamFavorites();
    else if (lastCat && lastCat.section === currentXtSection) loadXtreamItems(currentXtSection, lastCat.id, lastCat.name);
    else loadXtreamCategories(currentXtSection);
    setIptvMode.opened = true;
  }
}

const iptvVideo = document.getElementById('iptv-video');
let hls = null;

function parseM3U(text) {
  const lines = text.split(/\r?\n/);
  const channels = [];
  let name = '';
  let group = '';
  let logo = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const gm = line.match(/group-title="([^"]*)"/i);
      const lm = line.match(/tvg-logo="([^"]*)"/i);
      group = gm ? gm[1].trim() : '';
      logo = lm ? lm[1].trim() : '';
      const idx = line.lastIndexOf(',');
      name = idx >= 0 ? line.slice(idx + 1).trim() : '';
    } else if (line.startsWith('#EXTGRP:')) {
      if (!group) group = line.slice(8).trim();
    } else if (!line.startsWith('#')) {
      channels.push({ name: name || line, url: line, group: group || 'Diğer', logo: logo });
      name = ''; group = ''; logo = '';
    }
  }
  return channels;
}

// ===== Oynatıcı motoru =====
let tsPlayer = null;          // mpegts.js oynatıcı
let liveSessionId = null;     // sunucudaki ffmpeg oturumu
let playToken = 0;            // kanal değişince eski işlemleri iptal etmek için
let watchdogTimer = null;
const statusEl = document.getElementById('iptv-status');

// ===== Teşhis kaydı: oynatıcı olayları sunucu loguna gider (docker logs tesla-player | grep cihaz) =====
const DEV = (() => {
  const ua = navigator.userAgent;
  const kind = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Tesla|QtCarBrowser|GNU\/Linux/.test(ua) ? 'Tesla' : /Mac/.test(ua) ? 'Mac' : 'PC';
  const br = /SamsungBrowser\/[\d.]+/.exec(ua) || /CriOS\/[\d]+|Chrome\/[\d]+|Version\/[\d.]+ (Mobile\/\w+ )?Safari|Firefox\/[\d]+/.exec(ua);
  return kind + ' ' + (br ? br[0].replace(/ Mobile\/\w+/, '') : '?') + ' #' + Math.random().toString(36).slice(2, 6);
})();
let dbgQueue = [], dbgT0 = performance.now(), dbgTimer = null;
function dbg(msg) {
  const line = `${((performance.now() - dbgT0) / 1000).toFixed(1)}s ${msg}`;
  dbgQueue.push(line);
  if (!dbgTimer) dbgTimer = setTimeout(flushDbg, 1500);
}
function flushDbg() {
  dbgTimer = null;
  if (!dbgQueue.length) return;
  const lines = dbgQueue.splice(0, 100);
  fetch('/api/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dev: DEV, lines }), keepalive: true }).catch(() => {});
}
// Hangi cihaz ne olarak algılandı (sunucu günlüğünde görünür; Tesla tanınmazsa buradan bakılır)
setTimeout(() => dbg(`cihaz: ${currentPlatform} | ${navigator.userAgent} | dokunma=${navigator.maxTouchPoints || 0} | ekran ${screen.width}x${screen.height}`), 0);

// Direksiyon / Tesla medya kartı teşhisi: Tesla hangi düğmeyi gönderiyor? (docker logs tesla-player | grep medya)
// ?tus=1 ile ekranda da yazılır.
if ('mediaSession' in navigator && navigator.mediaSession.setActionHandler) {
  const orig = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
  const showKeys = /[?&]tus=1/.test(location.search);
  navigator.mediaSession.setActionHandler = (action, fn) => orig(action, !fn ? fn : d => {
    dbg('medya kartı/direksiyon: ' + action);
    if (showKeys) try { showToast('medya: ' + action); } catch {}
    return fn(d);
  });
}
function dbgHls(h, label) {
  h.on(Hls.Events.MANIFEST_PARSED, (_, d) => dbg(`${label} hls: liste tamam (${d.levels.length} seviye)`));
  h.on(Hls.Events.BUFFER_CODECS, (_, d) => dbg(`${label} hls: kodekler ses=${d.audio ? d.audio.codec : '-'} görüntü=${d.video ? d.video.codec : 'YOK'}`));
  h.on(Hls.Events.FRAG_LOADED, (_, d) => { if (d.frag.sn !== 'initSegment' && !h.__fl) { h.__fl = 1; dbg(`${label} hls: ilk parça indi ${Math.round(d.frag.stats.loaded / 1024)}KB`); } });
  h.on(Hls.Events.ERROR, (_, d) => dbg(`${label} hls HATA: ${d.details} fatal=${d.fatal} ${d.reason || (d.error && d.error.message) || ''} ${d.response ? 'http=' + d.response.code : ''}`));
}
(function dbgVideo() {
  const v = document.getElementById('iptv-video');
  ['loadedmetadata', 'playing', 'waiting', 'stalled', 'error', 'pause'].forEach(ev => v.addEventListener(ev, () => {
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : {};
    dbg(`video ${ev} t=${v.currentTime.toFixed(1)} ${v.videoWidth}x${v.videoHeight} kare=${q.totalVideoFrames ?? '?'}${v.error ? ' hata=' + v.error.code + ' ' + (v.error.message || '') : ''}`);
  }));
  dbg(`açıldı: ${navigator.userAgent}`);
  const MS = window.ManagedMediaSource || window.MediaSource;
  dbg(`destek: nativeHLS=${!!document.createElement('video').canPlayType('application/vnd.apple.mpegurl')} hls.js=${typeof Hls !== 'undefined' && Hls.isSupported()} MSE=${!!MS} h264=${MS ? MS.isTypeSupported('video/mp4; codecs="avc1.640028"') : '-'} hevc=${MS ? MS.isTypeSupported('video/mp4; codecs="hvc1.1.6.L153.B0"') : '-'}`);
})();

function setStatus(text) {
  // Ekranda yazı gösterilmiyor (kullanıcı istemedi); mesaj sadece sunucu loguna gider
  if (text) dbg(`ekran yazısı (gösterilmedi): "${text}"`);
  statusEl.textContent = '';
  statusEl.classList.remove('show');
}

function isAppleNative() {
  // iPhone/iPad ve Safari: HLS'i kendisi oynatır
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Safari/.test(ua) && !/Chrome|Chromium|CriOS|Edg|Android/.test(ua));
}

function canUseMpegts() {
  return typeof mpegts !== 'undefined' && mpegts.getFeatureList().mseLivePlayback && !isAppleNative();
}

function stopPlayback() {
  playToken++;
  if (typeof bgStop === 'function') bgStop();
  driveStop();
  if (movie.active && movie.ctx === iptvCtx) setMovieMode(false);
  clearTimeout(watchdogTimer);
  iptvVideo.ontimeupdate = null;
  iptvVideo.onplaying = null;
  iptvVideo.onended = null;
  onDecodeError = null;
  if (hls) { hls.destroy(); hls = null; }
  if (tsPlayer) {
    try { tsPlayer.pause(); tsPlayer.unload(); tsPlayer.detachMediaElement(); tsPlayer.destroy(); } catch {}
    tsPlayer = null;
  }
  if (liveSessionId) {
    saveStateField('/api/session/stop', { id: liveSessionId });
    liveSessionId = null;
  }
  iptvVideo.removeAttribute('src');
  iptvVideo.load();
  setStatus('');
}

function attachHls(url, opts = {}) {
  dbg(`oynatıcı: ${supportsNativeHls() && isAppleNative() ? 'tarayıcının kendi HLS' : Hls.isSupported() ? 'hls.js' : 'doğrudan'} ${opts.session ? '(sunucu akışı)' : ''}`);
  if (supportsNativeHls() && isAppleNative()) {
    iptvVideo.src = url;
  } else if (Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      startFragPrefetch: true,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 10,
      maxLiveSyncPlaybackRate: 1,
      maxBufferLength: 30,
      maxBufferHole: 1,
      nudgeMaxRetry: 10,
      backBufferLength: 30
    });
    dbgHls(hls, opts.session ? 'sunucu-akışı' : 'hls');
    hls.on(Hls.Events.BUFFER_CODECS, (_, data) => {
      // Video izi yoksa (HEVC/4K desteklenmiyor) -> ses gelir, ekran siyah kalır
      if (!data.video && opts.onNoVideo) opts.onNoVideo('codec');
    });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal && opts.onFatal) opts.onFatal(data.details);
    });
    hls.loadSource(url);
    hls.attachMedia(iptvVideo);
  } else {
    iptvVideo.src = url;
  }
  iptvVideo.play().catch(() => {});
}

function attachMpegts(url, opts = {}) {
  tsPlayer = mpegts.createPlayer(
    { type: 'mpegts', isLive: true, url: new URL(url, location.href).href },
    {
      enableWorker: true,
      lazyLoad: false,
      enableStashBuffer: true,
      stashInitialSize: 1024 * 1024,
      liveBufferLatencyChasing: false,
      autoCleanupSourceBuffer: true
    }
  );
  tsPlayer.on(mpegts.Events.ERROR, (type, detail) => {
    if (opts.onFatal) opts.onFatal(type + ':' + detail);
  });
  tsPlayer.on(mpegts.Events.MEDIA_INFO, info => {
    if (!info || !opts.onNoVideo) return;
    if (info.hasVideo === false) return opts.onNoVideo();
    const vc = info.videoCodec || '';
    const MS = window.ManagedMediaSource || window.MediaSource;
    if (vc && MS && !MS.isTypeSupported(`video/mp4; codecs="${vc}"`)) opts.onNoVideo('codec');
  });
  tsPlayer.attachMediaElement(iptvVideo);
  tsPlayer.load();
  iptvVideo.play().catch(() => {});
}

// Ses geliyor ama görüntü yok mu? (4K/HEVC belirtisi)
function startBlackScreenWatchdog(onBlack) {
  const token = playToken;
  let firedAt = null;
  iptvVideo.onplaying = () => { if (!firedAt) firedAt = Date.now(); };
  const check = () => {
    if (token !== playToken) return;
    if (firedAt && Date.now() - firedAt > 2500 && iptvVideo.currentTime > 1) {
      const q = iptvVideo.getVideoPlaybackQuality ? iptvVideo.getVideoPlaybackQuality() : null;
      const noFrames = q && q.totalVideoFrames === 0;
      if (iptvVideo.videoWidth === 0 || noFrames) onBlack();
      return;
    }
    watchdogTimer = setTimeout(check, 700);
  };
  watchdogTimer = setTimeout(check, 1500);
}

// Sunucuda ffmpeg ile oynat (mode: auto = gerekirse 4K/HEVC -> H.264)
async function playViaSession(src, { live, mode, key, label, retried, low }) {
  const token = playToken;
  if (live && noServerConvert('sunucu oturumu istendi', false)) return;
  if (!serverCanTranscode && mode === 'transcode') mode = 'copy';
  low = low || lowResDevice;
  setStatus('');
  try {
    const q = new URLSearchParams({ src, live: live ? '1' : '0', mode: mode || 'auto' });
    if (low) q.set('q', '720');
    const ts = performance.now();
    const r = await fetch('/api/session/start?' + q.toString());
    const data = await r.json();
    dbg(`sunucu oturumu: ${((performance.now() - ts) / 1000).toFixed(1)}sn ${data.playlist ? 'hazır, dönüştürüldü=' + data.transcoded : 'HATA ' + (data.error || r.status)}`);
    if (token !== playToken) {
      if (data.id) saveStateField('/api/session/stop', { id: data.id });
      return;
    }
    if (!data.playlist) {
      // Bir kere otomatik tekrar dene (sağlayıcı bazen ilk istekte geç yanıt veriyor)
      if (!retried) {
        setStatus('Tekrar deneniyor…');
        return playViaSession(src, { live, mode, key, label, retried: true, low });
      }
      setStatus('Kanal açılamadı: ' + (data.error || 'bilinmeyen hata'));
      return;
    }
    liveSessionId = data.id;
    // (720p cihaz moduyla açılan kanallar diğer cihazlar için işaretlenmez)
    if (data.transcoded && !low && key && !(appState.transcodeKeys || []).includes(key)) {
      appState.transcodeKeys = [...(appState.transcodeKeys || []), key];
      saveStateField('/api/state/transcode-key', { key });
    }
    setStatus('');
    if (data.transcoded) setTimeout(() => { if (token === playToken) setStatus(''); }, 4000);
    // 1080p çıktıyı bu cihaz çözemezse 720p ile tekrar aç
    if (!low) onDecodeError = () => {
      if (token !== playToken) return;
      markLowRes(key);
      stopPlayback();
      playViaSession(src, { live, mode: 'transcode', key, label, low: true });
    };
    attachHls(data.playlist, {
      session: true,
      onFatal: () => { if (token === playToken) setStatus('Akış kesildi, kanalı tekrar seçin'); }
    });
  } catch (e) {
    if (token === playToken) setStatus('Kanal açılamadı: ' + e.message);
  }
}

// M3U kanalları (değişmedi: doğrudan oynatılır)
function playChannel(name, url) {
  if (looksLikeMovie(url)) {
    playMovie(url, name);
    document.querySelectorAll('.channel-item, .xt-item').forEach(el => el.classList.remove('playing'));
    return;
  }
  stopPlayback();
  iptvVideo.dataset.title = name;
  lastLivePlay = () => playChannel(name, url);
  if (driveWanted()) {
    playDrive(url, name);
    saveStateField('/api/state/last-channel', { name, url, list: m3uView });
    document.querySelectorAll('.channel-item, .xt-item').forEach(el => el.classList.remove('playing'));
    return;
  }
  if (url.includes('.m3u8') && supportsNativeHls()) {
    iptvVideo.src = url;
  } else if (url.includes('.m3u8') && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(iptvVideo);
  } else {
    iptvVideo.src = url;
    // Adresinden film olduğu anlaşılmayanlar: süresi uzunsa ya da tarayıcı açamazsa (mkv vb.)
    // film oynatıcıya geç (sarma, ses dili, altyazı; açılamayanı sunucu çevirir)
    const token = playToken;
    iptvVideo.addEventListener('loadedmetadata', () => {
      if (token === playToken && isFinite(iptvVideo.duration) && iptvVideo.duration > 600) {
        dbg('uzun süreli dosya: film moduna alındı');
        playMovie(url, name, { adopt: true });
      }
    }, { once: true });
    iptvVideo.addEventListener('error', () => {
      if (token === playToken && iptvVideo.getAttribute('src')) {
        dbg('tarayıcı açamadı: akış olarak (hls.js) deneniyor');
        playMovie(url, name, { hlsFirst: true });
      }
    }, { once: true });
  }
  iptvVideo.play().catch(() => {});
  saveStateField('/api/state/last-channel', { name, url, list: m3uView });
  document.querySelectorAll('.channel-item, .xt-item').forEach(el => el.classList.remove('playing'));
}

// Xtream canlı kanal: .ts (hızlı açılış) -> .m3u8 -> sunucu dönüştürme
// 4K/UHD kanallar bu sağlayıcıda HEVC; tarayıcı HLS oynatıcısı TS içindeki HEVC'yi hiçbir cihazda
// oynatamıyor. Önce deneyip sonra dönüştürmek açılışı uzatıyordu: doğrudan sunucuda dönüştür.
function looksLike4K(name) {
  return /\b(4K|UHD|2160p?)\b/i.test(name || '');
}

function canDecodeHevc() {
  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS || !canUseMpegts()) return false;
  // Android Chrome "destekliyorum" diyor ama tablet/telefon donanımı 4K/UHD HEVC'yi çoğu zaman çözemiyor
  if (/Android/i.test(navigator.userAgent)) return false;
  return MS.isTypeSupported('video/mp4; codecs="hvc1.1.6.L153.B0"') || MS.isTypeSupported('video/mp4; codecs="hev1.1.6.L153.B0"');
}

// hls.js 1.6+ TS içindeki HEVC'yi açabiliyor (1.5 "Unsupported HEVC in M2TS" diyordu).
// Tarayıcı 4K HEVC çözebiliyorsa (Mac/iPhone Safari) 4K kanal sunucuda çevrilmeden oynar.
function hevcDirectOk() {
  if (typeof Hls === 'undefined' || !Hls.isSupported()) return false;
  // Android Chrome "destekliyorum" diyor ama tablet/telefon donanımı 4K HEVC'yi çoğu zaman çözemiyor
  if (/Android/i.test(navigator.userAgent)) return false;
  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS) return false;
  return MS.isTypeSupported('video/mp4; codecs="hvc1.1.6.L153.B0"') || MS.isTypeSupported('video/mp4; codecs="hev1.1.6.L153.B0"');
}

// 4K/HEVC kanalı doğrudan aç; görüntü çözülemezse sunucu dönüştürmesine geç ve bu cihazda hatırla
// Box'ta (ffmpeg yok) sunucu dönüştürmesi yapılamaz: canlı kanal hep doğrudan oynatılır.
// Yavaş açılış "çözemiyor" sayılmaz (beklenir); gerçek çözme hatasında anlaşılır bir mesaj gösterilir.
function noServerConvert(why, isTimeout) {
  if (serverCanTranscode) return false;
  // Kutuda ffmpeg var ama görüntü kodlayamıyor: görüntü olduğu gibi, ses AAC'ye çevrilerek yeniden paketlenir.
  // Çözme/ses hatalarını çoğunlukla bu düzeltir (yavaş açılış için değil: o zaman doğrudan beklemeye devam).
  if (serverHasFfmpeg && !isTimeout) { dbg(`${why}: kutuda yeniden paketleme (görüntü kopya, ses AAC)`); return false; }
  if (isTimeout) dbg(`${why}: kutuda dönüştürme yok, doğrudan beklemeye devam`);
  else {
    dbg(`${why}: kutuda dönüştürme yok -> mesaj`);
    setStatus('Bu cihaz bu yayını doğrudan oynatamıyor (ör. UHD/HEVC). Kutuda dönüştürme olmadığı için başka bir cihazda ya da FHD/4K sürümünü deneyin.');
  }
  return true;
}

// Kutu: tarayıcının çözemediği kanallar (ör. DMAX FHD) kutuda yeniden paketlenir (görüntü kopya, ses AAC).
// Yalnızca gerçekten çözülemeyen kanal hatırlanır; MPEG sesli kanalların çoğu doğrudan sorunsuz oynuyor.
const BOX_REMUX_KEYS = 'tp-box-remux-fail';
function rememberBoxRemux(key) {
  if (serverCanTranscode || !serverHasFfmpeg || !key) return;
  const list = lsGet(BOX_REMUX_KEYS, []);
  if (!list.includes(key)) { list.push(key); if (list.length > 500) list.shift(); lsSet(BOX_REMUX_KEYS, list); }
}

// Ses çözülemeyen kanal (Dolby AC-3 / E-AC-3, MP2): hls.js görüntüyü oynatıp sesi sessizce atıyor.
// Böyle kanallar sunucuda/kutuda yeniden paketlenir (görüntü kopya, ses AAC) ve bu cihazda hatırlanır.
const AUDIO_REMUX_KEYS = 'tp-audio-remux';
const AUDIO_UNSUPPORTED = /EC-?3|AC-?3|E-?AC|Dolby|MP2|MPEG.?audio|mp4a\.6[bB]|audio/i;
function audioRemuxKnown(key) { return !!key && serverHasFfmpeg && lsGet(AUDIO_REMUX_KEYS, []).includes(key); }
function rememberAudioRemux(key) {
  if (!key) return;
  const list = lsGet(AUDIO_REMUX_KEYS, []);
  if (!list.includes(key)) { list.push(key); if (list.length > 500) list.shift(); lsSet(AUDIO_REMUX_KEYS, list); }
}
// hls.js'e bağla: ses izi yoksa ya da "Unsupported EC-3" gibi ayrıştırma hatası gelirse onNoAudio() bir kez çağrılır
function watchAudio(h, onNoAudio) {
  let done = false;
  const fire = why => { if (done) return; done = true; onNoAudio(why); };
  // Gerçek yayınlarda ses izi "kodeği boş" olarak geliyor (AC-3/E-AC-3), bazen hiç gelmiyor: ikisi de sessiz demek
  h.on(Hls.Events.BUFFER_CODECS, (_, d) => { if (d.video && (!d.audio || !d.audio.codec)) fire('ses izi çözülemedi'); });
  h.on(Hls.Events.ERROR, (_, d) => {
    const why = String(d.reason || (d.error && d.error.message) || '');
    if (d.details === 'fragParsingError' && /Unsupported/i.test(why) && AUDIO_UNSUPPORTED.test(why)) fire(why);
  });
}
function playAudioRemux(item, key, why) {
  if (!serverHasFfmpeg) { dbg(`${why}: sesi çevirecek ffmpeg yok`); setStatus('Bu kanalın sesi bu cihazda çalınamıyor (Dolby ses).'); return false; }
  dbg(`${why} -> sunucuda yeniden paketleme (görüntü kopya, ses AAC)`);
  rememberAudioRemux(key);
  stopPlayback();
  playViaSession(item.url, { live: true, mode: 'copy', key, label: item.name });
  return true;
}

function playHevcDirect(item, key, attempt = 0) {
  const token = playToken;
  dbg(`oynatıcı: hls.js (4K/HEVC doğrudan)${attempt ? ' tekrar ' + attempt : ''}`);
  let fellBack = false;
  const fallback = (why, codec) => {
    if (fellBack || token !== playToken) return;
    if (noServerConvert('4K doğrudan: ' + why, /sn görüntü yok/.test(why))) {
      if (!/sn görüntü yok/.test(why)) fellBack = true;
      return;
    }
    fellBack = true;
    dbg(`4K doğrudan olmadı (${why}) -> sunucu dönüştürmesi`);
    rememberBoxRemux(key);
    if (codec) {
      const fails = lsGet('tp-hevc-fail', []);
      if (!fails.includes(key)) { fails.push(key); if (fails.length > 300) fails.shift(); lsSet('tp-hevc-fail', fails); }
    }
    stopPlayback();
    playViaSession(item.url, { live: true, mode: 'transcode', key, label: item.name });
  };
  hls = new Hls({ startFragPrefetch: true, maxBufferLength: 40, backBufferLength: 30 });
  dbgHls(hls, 'kanal-4k');
  hls.on(Hls.Events.BUFFER_CODECS, (_, data) => { if (!data.video) fallback('görüntü izi yok', true); });
  watchAudio(hls, why => { if (fellBack || token !== playToken) return; fellBack = true; playAudioRemux(item, key, '4K: ' + why); });
  let mediaRecovered = false;
  hls.on(Hls.Events.ERROR, (_, data) => {
    // Ölümcül medya hatasında bir kez hls.js'in kendi kurtarmasını dene (Safari ilk açılışta MediaSource'u kapatabiliyor)
    if (data.fatal && data.type === 'mediaError' && !mediaRecovered && hls && token === playToken && !fellBack) {
      mediaRecovered = true;
      dbg(`4K medya hatası (${data.details}) -> kurtarma deneniyor`);
      hls.recoverMediaError();
      return;
    }
    const codecErr = /codec|parsing/i.test(data.details || '') || data.type === 'mediaError';
    if (codecErr && (data.fatal || /Codec/.test(data.details || ''))) fallback(data.details, true);
    // Sağlayıcı kanal değişiminde eski oturumu birkaç sn bırakmıyor (tek bağlantı): bekle, doğrudan tekrar dene
    else if (data.fatal && data.type === 'networkError' && attempt < 2) {
      if (fellBack || token !== playToken) return;
      fellBack = true;
      dbg(`4K ağ hatası (${data.details}) -> ${attempt ? 3 : 1.5} sn sonra tekrar`);
      if (hls) { hls.destroy(); hls = null; }
      setTimeout(() => { if (token === playToken) playHevcDirect(item, key, attempt + 1); }, attempt ? 3000 : 1500);
    }
    else if (data.fatal) fallback(data.details, false);
  });
  const onDecode = () => {
    if (token !== playToken || fellBack) return;
    if (!mediaRecovered && hls) {
      mediaRecovered = true;
      dbg('4K çözme hatası -> kurtarma deneniyor');
      onDecodeError = onDecode;
      hls.recoverMediaError();
      return;
    }
    fallback('çözme hatası', true);
  };
  onDecodeError = onDecode;
  setTimeout(() => {
    if (token !== playToken || fellBack) return;
    const q = iptvVideo.getVideoPlaybackQuality ? iptvVideo.getVideoPlaybackQuality() : {};
    if (!(q.totalVideoFrames > 0) && iptvVideo.videoWidth === 0) fallback('12 sn görüntü yok', true);
  }, 12000);
  hls.loadSource(item.url);
  hls.attachMedia(iptvVideo);
  iptvVideo.play().catch(() => {});
}

let currentLiveItem = null;

// ===== Düşük çözünürlük cihazı: 1080p H.264'ü çözemeyen cihazlar (ör. Android 10 tablet) =====
// Bu cihaza özel (localStorage): bir kere çözme hatası görülünce 1080p kanallar sunucuda 720p'ye çevrilir.
function lsGet(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
// TV (Mi Box / Google TV) 1080p'yi çözebiliyor: eski donmalar sırasında konan "düşük çözünürlük"
// işaretini bir kere sil ve TV'de bu işareti kalıcı yapma (yoksa kanallar gereksiz yere sunucuda çevriliyordu)
if (currentPlatform === 'tv' && !lsGet('tp-tv-lowres-reset1', false)) {
  lsSet('tp-lowres', false); lsSet('tp-lowres-keys', []); lsSet('tp-tv-lowres-reset1', true);
}
let lowResDevice = currentPlatform === 'tv' ? false : lsGet('tp-lowres', false);
let lowResKeys = currentPlatform === 'tv' ? [] : lsGet('tp-lowres-keys', []);
const tvDecodeRetried = new Set();
function markLowRes(key) {
  if (currentPlatform === 'tv') { dbg('TV: çözme hatası (işaret kalıcı yapılmadı)'); return; }
  if (!lowResDevice) { lowResDevice = true; lsSet('tp-lowres', true); dbg('cihaz 1080p çözemiyor -> 720p moduna geçildi'); }
  if (key && !lowResKeys.includes(key)) { lowResKeys.push(key); if (lowResKeys.length > 300) lowResKeys.shift(); lsSet('tp-lowres-keys', lowResKeys); }
}
// Çözme hatası (MEDIA_ERR_DECODE = 3) gelince o anki oynatmanın yedeği çalışsın
let onDecodeError = null;
iptvVideo.addEventListener('error', () => {
  if (iptvVideo.error && iptvVideo.error.code === 3 && onDecodeError) { const f = onDecodeError; onDecodeError = null; f(); }
});

function playXtreamLive(item) {
  stopPlayback();
  iptvVideo.dataset.title = item.name || '';
  currentLiveItem = item;
  const token = playToken;
  const key = item.key || item.url;
  saveStateField('/api/state/last-channel', { name: item.name, url: item.url, tsUrl: item.tsUrl || '', key, xtream: true });
  lastLivePlay = () => playXtreamLive(item);
  if (driveWanted()) { playDrive(item.tsUrl || item.url, item.name || ''); return; }

  dbg(`kanal: "${item.name}"`);
  // Kutu: daha önce MPEG sesli görülen kanal -> doğrudan kutudaki yeniden paketlemeyle
  if (!serverCanTranscode && serverHasFfmpeg && lsGet(BOX_REMUX_KEYS, []).includes(key)) {
    dbg('kanal kutuda yeniden paketleniyor (bu cihazda doğrudan çözülemedi, hatırlanan)');
    playViaSession(item.url, { live: true, mode: 'copy', key, label: item.name });
    return;
  }
  // Sesi bu cihazda çalınamayan (Dolby) kanal: doğrudan yeniden paketlemeyle (sesli) aç
  if (audioRemuxKnown(key)) {
    dbg('kanal yeniden paketleniyor (sesi bu cihazda çalınamıyor, hatırlanan)');
    playViaSession(item.url, { live: true, mode: 'copy', key, label: item.name });
    return;
  }
  // 4K/UHD (HEVC): cihaz çözebiliyorsa doğrudan, tam kalitede (bu cihazda daha önce olmadıysa)
  // (Box'ta dönüştürme olmadığından daha önceki "olmadı" kayıtlarına bakılmaz: hep doğrudan denenir)
  if (looksLike4K(item.name) && hevcDirectOk() && (!serverCanTranscode || !lsGet('tp-hevc-fail', []).includes(key))) {
    playHevcDirect(item, key);
    return;
  }
  // 4K/UHD (HEVC) ama cihaz çözemiyor -> sunucuda dönüştür
  if (serverCanTranscode && ((appState.transcodeKeys || []).includes(key) || looksLike4K(item.name) || (lowResDevice && lowResKeys.includes(key)))) {
    playViaSession(item.url, { live: true, mode: 'transcode', key, label: item.name });
    return;
  }

  // Diğer kanallar: ilk sürümdeki oynatma. Tek fark: tarayıcının kendi HLS oynatıcısı sadece
  // iPhone/iPad/Safari'de. Güncel Chrome (Android tablet dahil) de HLS'i kendisi oynatıyor ama
  // HEVC kanalda hata vermeden donuk kalıyordu; hls.js ise HEVC'yi açıkça bildiriyor.
  const url = item.url;
  // Safari'nin kendi HLS'i kanal başına 2-5 sn bekletiyordu; hls.js varsa (güncel Mac/iPhone) onu kullan
  if (url.includes('.m3u8') && supportsNativeHls() && isAppleNative() && !Hls.isSupported()) {
    dbg('oynatıcı: tarayıcının kendi HLS (doğrudan kanal)');
    // Safari HEVC'li veya uyumsuz sesli (AC3/MP2) .ts parçalarını çözemiyor ve hls.js gibi
    // nedenini söylemiyor: "Media failed to decode" verip duruyor. O zaman sunucuya geç.
    let sentToServer = false;
    const toServer = (why, mode) => {
      if (sentToServer || token !== playToken) return;
      if (noServerConvert('Safari: ' + why, /sn görüntü yok/.test(why))) return;
      sentToServer = true;
      dbg(`Safari: ${why} -> sunucu akışına geçiliyor`);
      stopPlayback();
      playViaSession(item.url, { live: true, mode, key, label: item.name });
    };
    onDecodeError = () => toServer('çözme hatası', 'transcode');
    // Hata da vermeden 12 sn'de hiç kare gelmezse: sunucu bakıp gerekirse dönüştürsün
    setTimeout(() => {
      if (token !== playToken || sentToServer) return;
      const q = iptvVideo.getVideoPlaybackQuality ? iptvVideo.getVideoPlaybackQuality() : {};
      if (!(q.totalVideoFrames > 0) && iptvVideo.currentTime < 0.5) toServer('12 sn görüntü yok', 'auto');
    }, 12000);
    iptvVideo.src = url;
  } else if (url.includes('.m3u8') && Hls.isSupported()) {
    dbg('oynatıcı: hls.js (doğrudan kanal)');
    // TV kutuları (Mi Box) zayıf: daha az tampon, yayının birkaç parça gerisinden, ön indirme açık
    // FHD/UHD kanalların parçaları büyük (10 sn = 6–18 MB): bir sonrakini erkenden iste, tampon geniş olsun
    hls = new Hls(currentPlatform === 'tv' ? { startFragPrefetch: true, maxBufferLength: 20, backBufferLength: 10,
      liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 10, capLevelToPlayerSize: true, enableWorker: true }
      : { startFragPrefetch: true, maxBufferLength: 40, backBufferLength: 30 });
    dbgHls(hls, 'kanal');
    // Tek ek kural: görüntü izi hiç çözülemiyorsa (HEVC kanal) sunucuda dönüştür
    let sentToServer = false;
    const toServer = () => {
      if (sentToServer || token !== playToken) return;
      if (noServerConvert('HEVC/kodek', false)) { sentToServer = true; return; }
      dbg('HEVC görüldü -> sunucu dönüştürmesine geçiliyor');
      rememberBoxRemux(key);
      sentToServer = true;
      stopPlayback();
      playViaSession(item.url, { live: true, mode: 'transcode', key, label: item.name });
    };
    hls.on(Hls.Events.BUFFER_CODECS, (_, data) => { if (!data.video) toServer(); });
    watchAudio(hls, why => { if (sentToServer || token !== playToken) return; sentToServer = true; playAudioRemux(item, key, why); });
    // Cihaz bu kanalın görüntüsünü çözemiyor (ör. tablette 1080p) -> sunucuda 720p'ye çevir
    onDecodeError = () => {
      if (token !== playToken || sentToServer) return;
      // TV: tek seferlik bir çözme hatası (ör. yayındaki bozuk kare) için önce doğrudan bir kez daha dene
      if (currentPlatform === 'tv' && !tvDecodeRetried.has(key)) {
        tvDecodeRetried.add(key);
        dbg('TV: çözme hatası -> doğrudan bir kez daha');
        sentToServer = true;
        stopPlayback();
        playXtreamLive(item);
        return;
      }
      if (currentPlatform === 'tv') { dbg('TV: çözme hatası tekrarladı -> sunucu dönüştürmesi'); return toServer(); }
      // Mac/iPhone 1080p'yi çözebiliyor: hata yayının kendisinde (ör. bozuk H.264) -> sadece bu kanal sunucuda
      if (isAppleNative()) { dbg('çözme hatası (Safari) -> sunucu dönüştürmesi'); return toServer(); }
      if (noServerConvert('çözme hatası', false)) { sentToServer = true; return; }
      dbg('çözme hatası -> sunucuda 720p');
      markLowRes(key);
      sentToServer = true;
      stopPlayback();
      playViaSession(item.url, { live: true, mode: 'transcode', key, label: item.name, low: true });
    };
    // hls.js HEVC'li TS'yi açıkça reddediyor: "Unsupported HEVC in M2TS found"
    hls.on(Hls.Events.ERROR, (_, data) => {
      const why = String(data.reason || (data.error && data.error.message) || '');
      if (data.details === 'fragParsingError' && /HEVC|H\.?265/i.test(why)) toServer();
      // hls.js 1.6+ HEVC'yi ayrıştırıyor; cihaz çözemezse kodek/medya hatası olarak geliyor
      else if (/Codec/.test(data.details || '') || (data.fatal && data.type === 'mediaError')) toServer();
    });
    hls.loadSource(url);
    hls.attachMedia(iptvVideo);
  } else {
    iptvVideo.src = url;
  }
  iptvVideo.play().catch(() => {});
}

// ===== Favoriler =====
// Favoriler tek düz liste (başlık yok), ama eklendikleri grubun (Xtream kategorisi / M3U grubu)
// sağlayıcıdaki sırasına göre dizilir: TR grupları bir arada, sonra NL vb. Grubun içinde kanallar
// o gruptaki sırayla; bir grup elle sıralandıysa o grubun içi o sırayla.
function favGroups(kind) {
  const manual = appState.favoritesManualOrder || {};
  const groups = new Map();
  (appState.favorites || []).filter(f => f.kind === kind && f.acct === favScopeC(kind)).forEach((f, i) => {
    const g = f.group || '';
    if (!groups.has(g)) groups.set(g, { group: g, pos: f.groupPos, first: i, items: [] });
    const G = groups.get(g);
    if (G.pos == null && f.groupPos != null) G.pos = f.groupPos;
    G.items.push(f);
  });
  const out = [...groups.values()];
  out.forEach(G => { if (!manual[kind + '|' + G.group]) G.items.sort((a, b) => (a.num ?? 1e9) - (b.num ?? 1e9)); });
  // Grubu henüz bilinmeyenler en sonda
  return out.sort((a, b) => (a.group ? 0 : 1) - (b.group ? 0 : 1) || (a.pos ?? 1e9) - (b.pos ?? 1e9) || a.first - b.first);
}
// Favoriler her M3U listesine / Xtream hesabına ayrı: bu cihazda açık olan listeninkiler gösterilir
function favScopeC(kind) { return kind === 'm3u' ? appState.activeM3u : kind === 'xtream' ? appState.activeXtream : ''; }
function favList(kind) {
  return favGroups(kind).flatMap(G => G.items);
}

async function saveFavOrder(kind, group, ids) {
  const r = await fetch('/api/state/favorites-order', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, group, ids, acct: favScopeC(kind) })
  }).then(r => r.json()).catch(() => null);
  if (!r || !r.ok) { showToast('Sıra kaydedilemedi'); return; }
  appState.favorites = r.favorites;
  appState.favoritesManualOrder = r.favoritesManualOrder;
  showToast('Sıra kaydedildi');
}

// Favorilerde: kısa dokunuş = aç; ~0,8 sn basılı tut = kaldır (kanal "kalkar");
// kalkınca sürükle = sırasını değiştir; hiç kıpırdatmadan bırak = favorilerden çıkar.
// Mac/PC'de fareyle aynı; sağ tık = çıkar.
function bindFavItem(el, kind, id, onTap, onRemove, group) {
  group = group || '';
  el.dataset.favId = id;
  el.dataset.favKind = kind;
  el.dataset.favGroup = group;
  let timer = null, lifted = false, dragging = false, suppressClick = false;
  let sx = 0, sy = 0, lastType = 'mouse', scrollTimer = null;
  const container = () => el.parentElement;
  // Sürükleme sadece aynı grubun kanalları arasında (gruplar bir arada kalsın)
  const sameGroup = c => c.dataset && c.dataset.favKind === kind && (c.dataset.favGroup || '') === group;
  const siblings = () => [...container().children].filter(c => c.dataset.favId && sameGroup(c));
  const cancelTimer = () => { clearTimeout(timer); timer = null; el.classList.remove('pressing'); };

  // Kalktıktan sonra hareketleri tüm sayfadan izle (öğe listede taşınınca tarayıcı öğe takibini bırakıyor)
  const onMove = e => {
    if (!dragging && Math.abs(e.clientY - sy) > 8) { dragging = true; el.classList.add('dragging'); }
    if (!dragging) return;
    if (e.cancelable) e.preventDefault();
    const over = document.elementsFromPoint(e.clientX, e.clientY)
      .map(x => x.closest && x.closest('[data-fav-kind]'))
      .find(x => x && x !== el && sameGroup(x) && x.parentElement === container());
    if (over) {
      const r = over.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      const ref = before ? over : over.nextSibling;
      if (ref !== el && el.nextSibling !== ref) container().insertBefore(el, ref);
    }
    // Listenin kenarına gelince kaydır
    const scroller = el.closest('.side-panel, .mp-browser');
    clearInterval(scrollTimer); scrollTimer = null;
    if (scroller) {
      const pr = scroller.getBoundingClientRect();
      const dir = e.clientY < pr.top + 60 ? -1 : e.clientY > pr.bottom - 60 ? 1 : 0;
      if (dir) scrollTimer = setInterval(() => scroller.scrollBy(0, dir * 12), 16);
    }
  };
  const onTouchMove = e => { if (lifted) e.preventDefault(); };
  const onUp = async () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('touchmove', onTouchMove);
    clearInterval(scrollTimer); scrollTimer = null;
    el.classList.remove('lifted', 'dragging', 'pressing');
    document.body.classList.remove('fav-dragging');
    const wasDragging = dragging;
    lifted = false; dragging = false;
    suppressClick = true; setTimeout(() => { suppressClick = false; }, 400);
    if (wasDragging) await saveFavOrder(kind, group, siblings().map(c => c.dataset.favId));
    else onRemove();
  };
  const onCancel = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('touchmove', onTouchMove);
    clearInterval(scrollTimer); scrollTimer = null;
    el.classList.remove('lifted', 'dragging', 'pressing');
    document.body.classList.remove('fav-dragging');
    if (dragging) saveFavOrder(kind, group, siblings().map(c => c.dataset.favId));
    lifted = false; dragging = false;
  };

  el.addEventListener('pointerdown', e => {
    if (e.button && e.button !== 0) return;
    lastType = e.pointerType; sx = e.clientX; sy = e.clientY;
    el.classList.add('pressing');
    timer = setTimeout(() => {
      timer = null; lifted = true;
      el.classList.remove('pressing'); el.classList.add('lifted');
      document.body.classList.add('fav-dragging');
      if (navigator.vibrate) { try { navigator.vibrate(30); } catch {} }
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('touchmove', onTouchMove, { passive: false });
    }, LONG_PRESS_MS);
  });
  // Kalkmadan önce kaydırma/kıpırdatma = basılı tutmayı iptal et
  el.addEventListener('pointermove', e => {
    if (timer && (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10)) cancelTimer();
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => el.addEventListener(ev, () => { if (timer) cancelTimer(); }));
  // Dokunmatikte kalktıktan sonra sayfa kaymasın (ilk hareketten önce engellenmeli)
  el.addEventListener('touchmove', e => { if (lifted) e.preventDefault(); }, { passive: false });
  el.addEventListener('click', e => {
    if (suppressClick || lifted) { e.preventDefault(); e.stopPropagation(); return; }
    onTap();
  });
  el.addEventListener('contextmenu', e => {
    e.preventDefault();
    // Android'de uzun basma da contextmenu tetikler: sadece gerçek fare sağ tıkı çıkarır
    if (lastType === 'mouse' && !lifted) { cancelTimer(); onRemove(); }
  });
}
function isFav(kind, id) {
  return (appState.favorites || []).some(f => f.kind === kind && f.id === String(id) && f.acct === favScopeC(kind));
}
// Normal listede basılı tutmak sadece EKLER (kazara silinmesin); çıkarmak Favoriler sekmesinden.
async function addFav(item) {
  if (isFav(item.kind, item.id)) { showToast('★ Zaten favorilerde'); return false; }
  return toggleFav(item);
}
async function toggleFav(item) {
  const r = await fetch('/api/state/favorite-toggle', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { ...item, acct: item.acct || favScopeC(item.kind) } })
  }).then(r => r.json()).catch(() => null);
  if (!r || !r.ok) { showToast('Favori kaydedilemedi'); return false; }
  appState.favorites = r.favorites;
  showToast(r.added ? '★ Favorilere eklendi' : 'Favorilerden çıkarıldı');
  return r.added;
}

let toastTimer = null;
function showToast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

// Basılı tutma (dokunmatik + fare). Kısa dokunuş = onTap, ~0,8 sn basılı tutma = onLong.
// Mac/PC'de sağ tık da onLong.
const LONG_PRESS_MS = 800;
function bindPress(el, onTap, onLong) {
  let timer = null, fired = false, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(timer); timer = null; el.classList.remove('pressing'); };
  el.addEventListener('pointerdown', e => {
    if (e.button && e.button !== 0) return;
    fired = false; sx = e.clientX; sy = e.clientY;
    el.classList.add('pressing');
    timer = setTimeout(() => {
      timer = null; fired = true; el.classList.remove('pressing');
      if (navigator.vibrate) { try { navigator.vibrate(30); } catch {} }
      onLong();
    }, LONG_PRESS_MS);
  });
  el.addEventListener('pointermove', e => {
    if (timer && (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10)) cancel();
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => el.addEventListener(ev, cancel));
  el.addEventListener('click', e => {
    if (fired) { e.preventDefault(); e.stopPropagation(); fired = false; return; }
    onTap();
  });
  el.addEventListener('contextmenu', e => {
    e.preventDefault();
    if (!fired) { cancel(); onLong(); }
    fired = false;
  });
}

function itemHtml(icon, name, fav) {
  return (icon ? `<img src="${icon}">` : '') + `<span>${name}</span>` + (fav ? '<span class="fav-star">★</span>' : '');
}

// ===== Kanal değiştirme (zap): izlenen kanalın geldiği listede gezilir =====
// Kanal açılınca o listenin anlık kopyası alınır; ekranda başka grup/kategori açık olsa da
// sonraki/önceki kanal bu kopyadan seçilir.
let zapCtx = null;
function zapFromEl(el) {
  if (!el || !el._zap || !el.parentElement) return;
  const sibs = [...el.parentElement.children].filter(c => c._zap);
  zapCtx = { items: sibs.map(c => c._zap), idx: sibs.indexOf(el) };
}
function zapReady() {
  if (!zapCtx) zapFromEl(document.querySelector('#iptv-side-panel .channel-item.playing, #iptv-side-panel .xt-item.playing'));
  return !!(zapCtx && zapCtx.items.length > 1);
}
function zapMarkPlaying(z) {
  document.querySelectorAll('#iptv-side-panel .channel-item, #iptv-side-panel .xt-item').forEach(x => {
    x.classList.toggle('playing', !!(x._zap && x._zap.kind === z.kind && x._zap.key === z.key));
  });
}
function zapStep(step) {
  if (!zapReady()) return false;
  const n = zapCtx.items.length;
  zapCtx.idx = ((zapCtx.idx + step) % n + n) % n;     // sondan başa / baştan sona döner
  const z = zapCtx.items[zapCtx.idx];
  if (z.kind === 'm3u') {
    m3uSelectedUrl = z.url;
    playChannel(z.name, z.url);
  } else {
    xtPlayingFrom = z.from;
    playXtreamLive(z.item);
  }
  zapMarkPlaying(z);
  const pl = document.querySelector('#iptv-side-panel .playing');
  if (pl) pl.scrollIntoView({ block: 'center' });
  showToast((z.name || (z.item && z.item.name) || '').replace('★', '').trim());
  return true;
}

let lastM3UChannels = [];
let m3uAllChannels = [];
let m3uGroups = {};
let m3uSelectedUrl = null;

function m3uItem(text, onClick) {
  const el = document.createElement('div');
  el.className = 'channel-item';
  el.textContent = text;
  el.onclick = onClick;
  return el;
}

function m3uFavItemData(ch) {
  return { kind: 'm3u', id: ch.url, name: ch.name, url: ch.url, icon: ch.logo || '' };
}
function m3uMarkPlaying(el) {
  document.querySelectorAll('.channel-item').forEach(x => x.classList.remove('playing'));
  el.classList.add('playing');
}

// Açık liste: 'fav' | 'all' | 'g:<grup>' (kanal açılınca kaydedilir; yeniden açılınca o liste gösterilir)
let m3uView = null;
function showM3uGroups() {
  const list = document.getElementById('m3u-channel-list');
  list.innerHTML = '';
  list.appendChild(m3uItem('★ Favoriler (' + favList('m3u').length + ')', showM3uFavorites));
  list.appendChild(m3uItem('📺 Tüm Kanallar (' + m3uAllChannels.length + ')', () => { m3uView = 'all'; showM3uChannels(m3uAllChannels, true); }));
  Object.keys(m3uGroups).forEach(g => {
    list.appendChild(m3uItem('📁 ' + g + ' (' + m3uGroups[g].length + ')', () => { m3uView = 'g:' + g; showM3uChannels(m3uGroups[g], true); }));
  });
}

// Favoriler: dokun = oynat; basılı tut + sürükle = sırala; basılı tutup bırak (Mac'te sağ tık) = favoriden çıkar
function showM3uFavorites() {
  m3uView = 'fav';
  const list = document.getElementById('m3u-channel-list');
  list.innerHTML = '';
  list.appendChild(m3uItem('⬅ Gruplar', showM3uGroups));
  const favs = favList('m3u');
  if (!favs.length) {
    list.insertAdjacentHTML('beforeend', '<p class="hint">Bu listede henüz favori yok. Bir kanalın üzerine basılı tut (Mac/PC\'de sağ tıkla), favorilere eklensin.</p>');
    return;
  }
  list.insertAdjacentHTML('beforeend', '<p class="hint">Basılı tutup sürükle: sırala · Basılı tutup bırak: çıkar</p>');
  favs.forEach(f => {
    const el = document.createElement('div');
    el.className = 'channel-item';
    el.innerHTML = itemHtml('', String(f.name).replace(/</g, '&lt;'), false);
    if (m3uSelectedUrl && f.url === m3uSelectedUrl) el.classList.add('playing');
    el._zap = { kind: 'm3u', key: f.url, name: f.name, url: f.url };
    bindFavItem(el, 'm3u', f.id, () => {
      m3uSelectedUrl = f.url;
      playChannel(f.name, f.url);
      m3uMarkPlaying(el);
      zapFromEl(el);
    }, async () => {
      await toggleFav({ kind: 'm3u', id: f.id, name: f.name });
      showM3uFavorites();
    }, f.group);
    list.appendChild(el);
  });
}

function showM3uChannels(channels, withBack) {
  const list = document.getElementById('m3u-channel-list');
  list.innerHTML = '';
  if (withBack) {
    list.appendChild(m3uItem('⬅ Gruplar', showM3uGroups));
  }
  channels.forEach(ch => {
    const el = document.createElement('div');
    el.className = 'channel-item';
    el.innerHTML = itemHtml('', ch.name.replace(/</g, '&lt;'), isFav('m3u', ch.url));
    if (m3uSelectedUrl && ch.url === m3uSelectedUrl) el.classList.add('playing');
    el._zap = { kind: 'm3u', key: ch.url, name: ch.name, url: ch.url };
    bindPress(el, () => {
      m3uSelectedUrl = ch.url;
      playChannel(ch.name, ch.url);
      m3uMarkPlaying(el);
      zapFromEl(el);
    }, async () => {
      if (await addFav(m3uFavItemData(ch))) el.insertAdjacentHTML('beforeend', '<span class="fav-star">★</span>');
    });
    list.appendChild(el);
  });
}

// Başka listeye ait olduğu halde bu listeye yazılmış favorileri ayıkla, sahipsizleri yerine koy
async function fixM3uFavs(channels, listId) {
  if (!listId || listId !== appState.activeM3u || !channels.length) return;
  const urls = new Set(channels.map(c => c.url));
  const names = new Set(channels.map(c => c.name));
  const here = f => urls.has(f.url || f.id) || urls.has(f.id) || names.has(f.name);
  const known = new Set((appState.m3uLists || []).map(l => l.id));
  const favs = (appState.favorites || []).filter(f => f.kind === 'm3u');
  const release = favs.filter(f => f.acct === listId && !here(f)).map(f => f.id);
  const claim = favs.filter(f => (f.acct === '?' || !known.has(f.acct)) && here(f)).map(f => f.id);
  if (!release.length && !claim.length) return;
  const r = await postJson('/api/state/m3u-fav-fix', { list: listId, release, claim });
  if (!r.ok || listId !== appState.activeM3u) return;
  appState.favorites = r.favorites;
  dbg(`favoriler düzeltildi: ${release.length} başka listeye ait, ${claim.length} bu listeye alındı`);
  const first = document.querySelector('#m3u-channel-list .channel-item');
  if (first && first.textContent.startsWith('★ Favoriler')) showM3uGroups();
}

function renderChannels(channels, autoSelectUrl, listId) {
  m3uAllChannels = channels;
  m3uSelectedUrl = autoSelectUrl || null;
  m3uGroups = {};
  channels.forEach(ch => {
    if (!m3uGroups[ch.group]) m3uGroups[ch.group] = [];
    m3uGroups[ch.group].push(ch);
  });
  fixM3uFavs(channels, listId);
  const last = autoSelectUrl ? channels.find(c => c.url === autoSelectUrl) : null;
  // Son kanal hangi listeden izlendiyse o liste açılsın (favoriler / tüm kanallar / grup)
  const lv = appState.lastChannel && appState.lastChannel.url === autoSelectUrl ? appState.lastChannel.list : null;
  if (last && lv === 'fav' && favList('m3u').some(f => f.url === last.url)) showM3uFavorites();
  else if (last && lv === 'all') { m3uView = 'all'; showM3uChannels(m3uAllChannels, true); }
  else if (last) { m3uView = 'g:' + last.group; showM3uChannels(m3uGroups[last.group], true); }
  else showM3uGroups();
  if (last) setTimeout(() => { const el = document.querySelector('#m3u-channel-list .channel-item.playing'); if (el) el.scrollIntoView({ block: 'center' }); }, 50);
}

function loadM3UFromUrl(url, autoSelectUrl, listId) {
  fetch('/api/m3u-proxy?url=' + encodeURIComponent(url))
    .then(r => {
      return r.text();
    })
    .then(text => {
      const channels = parseM3U(text);
      if (channels.length === 0) {
        document.getElementById('m3u-channel-list').innerHTML = '<p style="color:#f66">Kanal bulunamadı, M3U formatı hatalı olabilir.</p>';
        return;
      }
      renderChannels(channels, autoSelectUrl, listId);
    })
    .catch(err => {
      document.getElementById('m3u-channel-list').innerHTML = '<p style="color:#f66">Hata: ' + err.message + '</p>';
    });
}

// ---- M3U listeleri (sunucuda kayıtlı, birden çok) ----
function renderM3uPicker() {
  const sel = document.getElementById('m3u-list-select');
  const lists = appState.m3uLists || [];
  sel.innerHTML = '';
  if (!lists.length) {
    const o = document.createElement('option');
    o.textContent = '(liste yok, aşağıdan ekleyin)';
    sel.appendChild(o);
    sel.disabled = true;
  } else {
    sel.disabled = false;
    lists.forEach(l => {
      const o = document.createElement('option');
      o.value = l.id;
      o.textContent = (l.type === 'file' ? '📄 ' : '🔗 ') + l.name;
      if (l.id === appState.activeM3u) o.selected = true;
      sel.appendChild(o);
    });
  }
  if (!lists.length) document.getElementById('m3u-add-form').style.display = 'block';
  document.getElementById('m3u-list-rename').disabled = !lists.length;
  document.getElementById('m3u-list-delete').disabled = !lists.length;
}

async function loadActiveM3u(autoSelectUrl) {
  const l = (appState.m3uLists || []).find(x => x.id === appState.activeM3u);
  const box = document.getElementById('m3u-channel-list');
  if (!l) { box.innerHTML = '<p style="color:#999">Henüz liste eklenmedi.</p>'; return; }
  box.innerHTML = '<p style="color:#999">Yükleniyor...</p>';
  if (l.type === 'file') {
    try {
      const r = await fetch('/api/m3u-file-content?id=' + encodeURIComponent(l.id));
      if (!r.ok) throw new Error('dosya bulunamadı');
      const channels = parseM3U(await r.text());
      if (!channels.length) { box.innerHTML = '<p style="color:#f66">Kanal bulunamadı, M3U formatı hatalı olabilir.</p>'; return; }
      renderChannels(channels, autoSelectUrl, l.id);
    } catch (e) { box.innerHTML = '<p style="color:#f66">Hata: ' + e.message + '</p>'; }
  } else {
    loadM3UFromUrl(l.value, autoSelectUrl, l.id);
  }
}

function applyM3uReply(r) {
  appState.m3uLists = r.m3uLists;
  appState.activeM3u = r.activeM3u;
  if (r.favorites) appState.favorites = r.favorites;
  if (r.favoritesManualOrder) appState.favoritesManualOrder = r.favoritesManualOrder;
  renderM3uPicker();
}

document.getElementById('m3u-list-select').addEventListener('change', async e => {
  const r = await postJson('/api/state/m3u-select', { id: e.target.value });
  if (!r.ok) return showToast(r.error || 'Liste açılamadı');
  applyM3uReply(r);
  loadActiveM3u();
});

document.getElementById('m3u-list-add').addEventListener('click', () => {
  const f = document.getElementById('m3u-add-form');
  f.style.display = f.style.display === 'none' ? 'block' : 'none';
  if (f.style.display === 'block') document.getElementById('m3u-url').focus();
});

document.getElementById('m3u-list-rename').addEventListener('click', async () => {
  const l = (appState.m3uLists || []).find(x => x.id === appState.activeM3u);
  if (!l) return;
  const name = prompt('Liste adı:', l.name);
  if (!name || !name.trim()) return;
  const r = await postJson('/api/state/m3u-rename', { id: l.id, name });
  if (r.ok) applyM3uReply(r); else showToast(r.error || 'Kaydedilemedi');
});

document.getElementById('m3u-list-delete').addEventListener('click', async () => {
  const l = (appState.m3uLists || []).find(x => x.id === appState.activeM3u);
  if (!l || !confirm('"' + l.name + '" listesi silinsin mi?')) return;
  const r = await postJson('/api/state/m3u-delete', { id: l.id });
  if (!r.ok) return showToast(r.error || 'Silinemedi');
  applyM3uReply(r);
  showToast('Liste silindi');
  loadActiveM3u();
});

document.getElementById('m3u-load-btn').addEventListener('click', async () => {
  const input = document.getElementById('m3u-url');
  const url = input.value.trim();
  if (!url) return;
  const r = await postJson('/api/state/m3u-url', { url });
  if (!r.ok) return showToast(r.error || 'Kaydedilemedi');
  input.value = '';
  applyM3uReply(r);
  showToast('Liste kaydedildi');
  document.getElementById('m3u-add-form').style.display = 'none';
  loadActiveM3u();
});

document.getElementById('m3u-file-load-btn').addEventListener('click', async () => {
  const fileInput = document.getElementById('m3u-file');
  const file = fileInput.files[0];
  if (!file) return;
  const formData = new FormData();
  formData.append('m3ufile', file);
  let r;
  try { r = await fetch('/api/state/m3u-file', { method: 'POST', body: formData }).then(x => x.json()); }
  catch (e) { return showToast('Yüklenemedi'); }
  if (!r.ok) return showToast(r.error || 'Yüklenemedi');
  fileInput.value = '';
  applyM3uReply(r);
  showToast('Liste kaydedildi');
  document.getElementById('m3u-add-form').style.display = 'none';
  loadActiveM3u();
});

// ---- Xtream hesapları (sunucuda kayıtlı, birden çok) ----
function renderXtreamAccounts() {
  const sel = document.getElementById('xt-account-select');
  const accs = appState.xtreamAccounts || [];
  sel.innerHTML = '';
  if (!accs.length) {
    const o = document.createElement('option');
    o.textContent = '(hesap yok, ＋ ile ekleyin)';
    sel.appendChild(o);
    sel.disabled = true;
  } else {
    sel.disabled = false;
    accs.forEach(a => {
      const o = document.createElement('option');
      o.value = a.id;
      o.textContent = a.name;
      if (a.id === appState.activeXtream) o.selected = true;
      sel.appendChild(o);
    });
  }
  document.getElementById('xt-acc-rename').disabled = !accs.length;
  document.getElementById('xt-acc-delete').disabled = !accs.length;
}

function applyXtreamReply(r) {
  appState.xtreamAccounts = r.xtreamAccounts;
  appState.activeXtream = r.activeXtream;
  appState.favorites = r.favorites;
  appState.xtreamCategory = null;
  xtreamEnabled = r.xtreamEnabled;
  renderXtreamAccounts();
  document.getElementById('xt-acc-form').style.display = xtreamEnabled ? 'none' : 'block';
  document.getElementById('xt-main').style.display = xtreamEnabled ? 'block' : 'none';
  if (xtreamEnabled) { setIptvMode.opened = true; loadXtreamCategories(currentXtSection === 'fav' ? 'live' : currentXtSection); }
}

document.getElementById('xt-account-select').addEventListener('change', async e => {
  const r = await postJson('/api/state/xtream-select', { id: e.target.value });
  if (!r.ok) return showToast(r.error || 'Hesap açılamadı');
  applyXtreamReply(r);
});

document.getElementById('xt-acc-add').addEventListener('click', () => {
  const f = document.getElementById('xt-acc-form');
  f.style.display = f.style.display === 'none' ? 'block' : 'none';
});

document.getElementById('xt-acc-save').addEventListener('click', async () => {
  const btn = document.getElementById('xt-acc-save');
  const body = {
    name: document.getElementById('xt-acc-name').value,
    server: document.getElementById('xt-acc-server').value,
    username: document.getElementById('xt-acc-user').value,
    password: document.getElementById('xt-acc-pass').value
  };
  btn.disabled = true; btn.textContent = 'Bağlanılıyor...';
  const r = await postJson('/api/state/xtream-add', body);
  btn.disabled = false; btn.textContent = 'Kaydet ve Bağlan';
  if (!r.ok) return showToast(r.error || 'Hesap eklenemedi');
  ['xt-acc-name', 'xt-acc-server', 'xt-acc-user', 'xt-acc-pass'].forEach(id => { document.getElementById(id).value = ''; });
  applyXtreamReply(r);
  showToast('Hesap kaydedildi');
});

document.getElementById('xt-acc-rename').addEventListener('click', async () => {
  const a = (appState.xtreamAccounts || []).find(x => x.id === appState.activeXtream);
  if (!a) return;
  const name = prompt('Hesap adı:', a.name);
  if (!name || !name.trim()) return;
  const r = await postJson('/api/state/xtream-rename', { id: a.id, name });
  if (r.ok) { appState.xtreamAccounts = r.xtreamAccounts; renderXtreamAccounts(); } else showToast(r.error || 'Kaydedilemedi');
});

document.getElementById('xt-acc-delete').addEventListener('click', async () => {
  const a = (appState.xtreamAccounts || []).find(x => x.id === appState.activeXtream);
  if (!a || !confirm('"' + a.name + '" hesabı ve favorileri silinsin mi?')) return;
  const r = await postJson('/api/state/xtream-delete', { id: a.id });
  if (!r.ok) return showToast(r.error || 'Silinemedi');
  applyXtreamReply(r);
  showToast('Hesap silindi');
});


let currentXtSection = 'live';

document.querySelectorAll('.xt-sec-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.xt-sec-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    if (btn.dataset.sec === 'fav') return showXtreamFavorites();
    currentXtSection = btn.dataset.sec;
    saveStateField('/api/state/xtream-section', { section: currentXtSection });
    loadXtreamCategories(currentXtSection);
  });
});

function xtBreadcrumb(text, onClick) {
  const bc = document.getElementById('xt-breadcrumb');
  bc.textContent = text;
  bc.onclick = onClick || null;
}

function loadXtreamCategories(section) {
  xtView = { kind: 'cats', section };
  xtBreadcrumb('Kategoriler yükleniyor...');
  const type = section === 'vod' ? 'vod' : section === 'series' ? 'series' : 'live';
  fetch(`/api/xtream/categories?type=${type}`)
    .then(r => r.json())
    .then(cats => {
      xtBreadcrumb('Kategoriler');
      const list = document.getElementById('xt-list');
      list.innerHTML = '';
      if (!Array.isArray(cats)) {
        list.innerHTML = '<p style="color:#f66">Hata: ' + (cats.error || 'bilinmeyen') + '</p>';
        return;
      }
      cats.forEach(cat => {
        const el = document.createElement('div');
        el.className = 'xt-item';
        el.textContent = cat.category_name;
        el.onclick = () => loadXtreamItems(section, cat.category_id, cat.category_name);
        list.appendChild(el);
      });
    });
}

function backToXtreamCategories(section) {
  saveStateField('/api/state/xtream-category', {});
  appState.xtreamCategory = null;
  loadXtreamCategories(section);
}

function addXtreamLiveItem(list, item, onToggled, inFavTab) {
  const el = document.createElement('div');
  el.className = 'xt-item';
  el.innerHTML = itemHtml(item.icon, item.name, isFav('xtream', item.key));
  if (currentLiveItem && currentLiveItem.key && currentLiveItem.key === item.key) el.classList.add('playing');
  const fromView = xtView;
  el._zap = { kind: 'xtream', key: item.key || item.url, item, from: fromView };
  const open = () => {
    xtPlayingFrom = fromView;
    playXtreamLive(item);
    document.querySelectorAll('.xt-item').forEach(x => x.classList.remove('playing'));
    el.classList.add('playing');
    zapFromEl(el);
  };
  if (inFavTab) {
    bindFavItem(el, 'xtream', item.key, open, async () => {
      await toggleFav({ kind: 'xtream', id: item.key, name: item.name });
      onToggled(el);
    }, item.group);
    list.appendChild(el);
    return;
  }
  bindPress(el, open, async () => {
    const fav = { kind: 'xtream', id: item.key, name: item.name, url: item.url, tsUrl: item.tsUrl, icon: item.icon, num: item.num,
      group: item.group || (xtCurrentCategory && xtCurrentCategory.id) || '', groupName: (xtCurrentCategory && xtCurrentCategory.name) || '' };
    if (inFavTab) { await toggleFav(fav); onToggled(el); }
    else if (await addFav(fav)) onToggled(el);
  });
  list.appendChild(el);
}

// Ekrandaki liste ve izlenen kanalın geldiği liste (tam ekranda o grubun listesi gösterilir)
let xtView = null;
let xtPlayingFrom = null;
function sameView(a, b) { return !!a && !!b && a.kind === b.kind && a.section === b.section && String(a.id) === String(b.id); }
function restorePlayingList() {
  if (!xtPlayingFrom || sameView(xtView, xtPlayingFrom) || document.getElementById('xtream-mode').style.display === 'none') return false;
  const v = xtPlayingFrom;
  if (v.kind === 'fav') showXtreamFavorites();
  else loadXtreamItems(v.section, v.id, v.name);
  return true;
}
function scrollToPlaying() {
  const el = document.querySelector('#iptv-side-panel .xt-item.playing, #iptv-side-panel .channel-item.playing');
  if (el) el.scrollIntoView({ block: 'center' });
}

function showXtreamFavorites() {
  xtView = { kind: 'fav' };
  currentXtSection = 'fav';
  saveStateField('/api/state/xtream-section', { section: 'fav' });
  document.querySelectorAll('.xt-sec-btn').forEach(b => b.classList.toggle('active', b.dataset.sec === 'fav'));
  xtBreadcrumb('Basılı tutup sürükle: sırala · Basılı tutup bırak: çıkar');
  const list = document.getElementById('xt-list');
  list.innerHTML = '';
  const favs = favList('xtream');
  if (!favs.length) {
    list.innerHTML = '<p class="hint">Henüz favori yok. Canlı TV\'de bir kanalın üzerine basılı tutarak (Mac/PC\'de sağ tıkla) favorilere ekleyebilirsin.</p>';
    return;
  }
  favs.forEach(f => addXtreamLiveItem(list, { name: f.name, url: f.url, tsUrl: f.tsUrl, key: f.id, icon: f.icon, num: f.num, group: f.group || '' }, () => showXtreamFavorites(), true));
}

let xtCurrentCategory = null;
function loadXtreamItems(section, categoryId, categoryName) {
  if (categoryId !== '__fav__') xtCurrentCategory = { id: String(categoryId), name: categoryName };
  if (categoryId === '__fav__') return showXtreamFavorites();
  xtView = { kind: 'cat', section, id: String(categoryId), name: categoryName };
  // Son açılan kategoriyi hatırla: sayfa açılınca doğrudan buraya gelinsin
  saveStateField('/api/state/xtream-category', { section, id: categoryId, name: categoryName });
  appState.xtreamCategory = { section, id: String(categoryId), name: categoryName };
  xtBreadcrumb('⬅ ' + categoryName, () => backToXtreamCategories(section));
  const list = document.getElementById('xt-list');
  list.innerHTML = 'Yükleniyor...';

  if (section === 'series') {
    fetch(`/api/xtream/series?category_id=${categoryId}`)
      .then(r => r.json())
      .then(items => {
        list.innerHTML = '';
        items.forEach(s => {
          const el = document.createElement('div');
          el.className = 'xt-item';
          el.innerHTML = (s.icon ? `<img src="${s.icon}">` : '') + `<span>${s.name}</span>`;
          el.onclick = () => loadXtreamSeriesEpisodes(s.id, s.name, section, categoryId, categoryName);
          list.appendChild(el);
        });
      });
  } else {
    const type = section === 'vod' ? 'vod' : 'live';
    fetch(`/api/xtream/streams?type=${type}&category_id=${categoryId}`)
      .then(r => r.json())
      .then(items => {
        list.innerHTML = '';
        setTimeout(() => { if (document.body.classList.contains('fs-on')) scrollToPlaying(); }, 0);
        items.forEach(item => {
          if (type === 'live') {
            addXtreamLiveItem(list, item, el => {
              el.querySelector('.fav-star') ? el.querySelector('.fav-star').remove()
                : el.insertAdjacentHTML('beforeend', '<span class="fav-star">★</span>');
            });
            return;
          }
          const el = document.createElement('div');
          el.className = 'xt-item';
          el.innerHTML = (item.icon ? `<img src="${item.icon}">` : '') + `<span>${item.name}</span>`;
          el.onclick = () => {
            if (type === 'live') {
              playXtreamLive(item);
            } else {
              playVodOrEpisode(item.url, item.name, item.remux);
            }
            document.querySelectorAll('.xt-item').forEach(x => x.classList.remove('playing'));
            el.classList.add('playing');
          };
          list.appendChild(el);
        });
      });
  }
}

function loadXtreamSeriesEpisodes(seriesId, seriesName, section, categoryId, categoryName) {
  xtBreadcrumb('⬅ ' + seriesName, () => loadXtreamItems(section, categoryId, categoryName));
  const list = document.getElementById('xt-list');
  list.innerHTML = 'Bölümler yükleniyor...';
  fetch(`/api/xtream/series-info?series_id=${seriesId}`)
    .then(r => r.json())
    .then(data => {
      list.innerHTML = '';
      data.episodes.forEach(ep => {
        const el = document.createElement('div');
        el.className = 'xt-item';
        el.textContent = `S${ep.season} B${ep.episodeNum} — ${ep.title}`;
        el.onclick = () => {
          playVodOrEpisode(ep.url, `${seriesName} - S${ep.season}B${ep.episodeNum}`, ep.remux);
          document.querySelectorAll('.xt-item').forEach(x => x.classList.remove('playing'));
          el.classList.add('playing');
        };
        list.appendChild(el);
      });
    });
}

// Xtream filmleri ve dizi bölümleri de film oynatıcıda (sarma, ses dili, altyazı)
function playVodOrEpisode(url, label) {
  playMovie(url, label);
}

let currentPath = '';

function loadDir(p) {
  const list = document.getElementById('mp-list');
  fetch('/api/files?path=' + encodeURIComponent(p)).then(r => r.json()).then(data => {
    if (data.error && !(data.items && data.items.length) && p && !data.remote) {
      // Klasör artık yok (SD kart çıkarılmış olabilir): köke dön
      if (p) return loadDir('');
    }
    currentPath = data.path != null ? data.path : p;
    if (!String(currentPath).startsWith('@')) saveStateField('/api/state/mediaplayer-path', { path: currentPath });
    renderBreadcrumb(currentPath);
    renderList(data.items || [], data);
  }).catch(e => { list.innerHTML = '<div class="hint">Hata: ' + muEsc(e.message) + '</div>'; });
}

function renderBreadcrumb(p) {
  let label = p;
  if (String(p).startsWith('@')) {
    const src = (fx.sources || []).find(s => '@' + s.id === String(p).split('/')[0]);
    if (src) label = src.name + String(p).slice(String(p).indexOf('/') >= 0 ? String(p).indexOf('/') : String(p).length);
  }
  document.getElementById('mp-breadcrumb').textContent = '/ ' + label;
}

// ---- Dosyalar: kaynaklar, kutuya kopyalama, yükleme ----
const fx = { sources: [], jobs: [], jobTimer: null, box: false };
function fxIsRemote(p) { return String(p || '').startsWith('@'); }
function fxPost(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok && !j.error) j.error = 'Hata ' + r.status; return j; });
}
async function fxLoadSources() {
  try { const j = await fetch('/api/sources').then(r => r.json()); fx.sources = j.sources || []; fx.box = !!j.box; } catch {}
}
function fxRow(icon, text, onClick, actions, cls) {
  const el = document.createElement('div');
  el.className = 'mp-item' + (cls ? ' ' + cls : '');
  el.tabIndex = 0;
  const lab = document.createElement('span');
  lab.className = 'fx-label';
  lab.textContent = icon + ' ' + text;
  el.appendChild(lab);
  (actions || []).forEach(a => {
    const b = document.createElement('button');
    b.className = 'fx-act';
    b.textContent = a.label;
    b.title = a.title || '';
    b.addEventListener('click', e => { e.stopPropagation(); a.onClick(); });
    el.appendChild(b);
  });
  if (onClick) el.onclick = onClick;
  return el;
}

// Resim gösterici: klasördeki resimler arasında ok tuşları, düğmeler ya da kaydırarak gezilir
const isPhoto = n => /\.(jpe?g|png|webp|gif|bmp)$/i.test(n);
function showPhotos(list, first) {
  let i = Math.max(0, list.indexOf(first)), x0 = null;
  const w = document.createElement('div'); w.className = 'ph-view'; w.tabIndex = -1;
  const img = document.createElement('img'), cap = document.createElement('div');
  img.alt = ''; img.draggable = false; cap.className = 'ph-cap';
  const srcOf = n => '/stream?path=' + encodeURIComponent(list[n].path);
  const go = d => {
    i = (i + d + list.length) % list.length;
    const at = i, name = `${list[i].name} · ${i + 1}/${list.length}`;
    cap.textContent = name + ' · yükleniyor…';
    img.onload = () => { if (at !== i) return; cap.textContent = name; if (list.length > 1) new Image().src = srcOf((i + 1) % list.length); };
    img.onerror = () => { if (at === i) cap.textContent = name + ' · açılamadı'; };
    img.src = srcOf(i);
  };
  const key = e => {
    if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'Escape' || e.key === 'Backspace') close(); else return;
    e.preventDefault(); e.stopPropagation();
  };
  const close = () => { document.removeEventListener('keydown', key, true); img.onload = img.onerror = null; img.src = ''; w.remove(); };
  const btn = (cls, txt, title, fn) => { const b = document.createElement('button'); b.className = cls; b.textContent = txt; b.title = title; b.onclick = fn; w.appendChild(b); };
  w.appendChild(img); w.appendChild(cap);
  btn('ph-x', '✕', 'Kapat', close);
  if (list.length > 1) { btn('ph-nav ph-l', '‹', 'Önceki', () => go(-1)); btn('ph-nav ph-r', '›', 'Sonraki', () => go(1)); }
  w.addEventListener('pointerdown', e => { x0 = e.clientX; });
  w.addEventListener('pointerup', e => { const d = x0 == null ? 0 : e.clientX - x0; x0 = null; if (Math.abs(d) > 60 && list.length > 1) go(d < 0 ? 1 : -1); });
  document.addEventListener('keydown', key, true);
  document.body.appendChild(w);
  go(0);
}

function renderList(items, data) {
  data = data || {};
  const list = document.getElementById('mp-list');
  list.innerHTML = '';
  const p = currentPath;
  const remote = fxIsRemote(p);
  // İndirmeler (sürüyorsa / bittiyse)
  const active = fx.jobs.filter(j => j.status === 'running' || j.status === 'queued');
  if (fx.jobs.length) {
    const run = active.find(j => j.status === 'running');
    const txt = run ? `İndiriliyor: ${run.name} ${fxPct(run)}` + (active.length > 1 ? ` (+${active.length - 1})` : '') : `İndirmeler (${fx.jobs.length})`;
    list.appendChild(fxRow('📥', txt, fxShowJobs, null, 'fx-jobs'));
  }
  if (p) {
    list.appendChild(fxRow('⬅', '.. (üst klasör)', () => loadDir(String(p).split('/').slice(0, -1).join('/'))));
    if (remote) {
      list.appendChild(fxRow('⬇', 'Bu klasörü kutuya kopyala', () => fxCopy(p, true), null, 'fx-tool'));
    } else {
      list.appendChild(fxRow('⬆', 'Dosya yükle (bu cihazdan)', fxUpload, null, 'fx-tool'));
      list.appendChild(fxRow('＋', 'Yeni klasör', fxMkdir, null, 'fx-tool'));
    }
  }
  if (data.error) {
    const h = document.createElement('div'); h.className = 'hint'; h.textContent = data.error; list.appendChild(h);
  }
  // Bu klasörde yarım kalan son film: en üstte "Kaldığın yerden"
  const rm = appState.resumeMovies || {};
  const half = items.filter(it => it.type === 'video').map(it => ({ it, r: rm['/stream?path=' + encodeURIComponent(it.path)] }))
    .filter(x => x.r && x.r.position > 0).sort((a, b) => (b.r.t || 0) - (a.r.t || 0))[0];
  if (half) {
    const r = half.r;
    list.appendChild(fxRow('▶', `Kaldığın yerden: ${half.it.name} · ${fmtTime(r.position)}${r.duration ? ' / ' + fmtTime(r.duration) : ''}`,
      () => playVideo(half.it.path), null, 'fx-tool fx-resume'));
  }
  // Film klasörlerinde kapaklı ızgara: klasörde film varsa ya da alt klasörlerin kapağı varsa
  const gridMode = !!p && (!remote || data.posters) && items.some(it => it.type === 'video' || (it.type === 'folder' && it.poster));
  let grid = null;
  if (gridMode) { grid = document.createElement('div'); grid.className = 'mp-grid'; list.appendChild(grid); }
  // Bir şey oynamıyorsa ızgara tüm ekranı kaplar; film açılınca liste yana çekilir
  const au = document.getElementById('mp-audio');
  const busy = (movie.active && movie.ctx === mpCtx) || (au && au.currentSrc && !au.ended);
  mpSetWide(gridMode && !busy);
  if (gridMode && busy) {
    list.insertBefore(fxRow('⊞', 'Kapakları büyük göster', () => {
      try { if (drivePlayer && movie.active && movie.mode === 'drive') driveVideo.pause(); } catch {}
      try { mpVideoEl.pause(); } catch {}
      if (au) au.pause();
      mpSetWide(true);
    }, null, 'fx-tool'), grid);
  }
  // Izgarada kapak olarak kullanılan resimleri listede gösterme (film.jpg, poster.jpg, folder.jpg …)
  if (gridMode) {
    const bases = new Set(items.filter(it => it.type === 'video').map(it => it.name.replace(/\.[^.]+$/, '').toLowerCase()));
    items = items.filter(it => {
      if (it.type !== 'other' || !/\.(jpe?g|png|webp)$/i.test(it.name)) return true;
      const b = it.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[-.](poster|cover)$/, '');
      return !(bases.has(b) || ['poster', 'folder', 'cover', 'movie', 'default', 'fanart', 'backdrop', 'banner', 'logo', 'thumb', 'landscape', 'clearart', 'disc'].includes(b));
    });
  }
  items.forEach(item => {
    const isSrc = String(item.path).startsWith('@') && !String(item.path).includes('/');
    const icon = isSrc ? '' : item.type === 'folder' ? '📁' : item.type === 'video' ? '🎬' : item.type === 'audio' ? '🎵' : item.type === 'playlist' ? '📃' : isPhoto(item.name) ? '🖼' : '📄';
    const acts = [];
    if (isSrc) {
      const src = fx.sources.find(s => '@' + s.id === item.path);
      if (src) acts.push({ label: '⚙', title: 'Kaynağı düzenle', onClick: () => fxEditSource(src) });
    } else if (item.remote) {
      acts.push({ label: '⬇', title: 'Kutuya kopyala', onClick: () => fxCopy(item.path, item.type === 'folder', item.name) });
    } else if (p && !item.local) {
      acts.push({ label: '✏', title: 'Adını değiştir', onClick: () => fxRename(item) });
      acts.push({ label: '➜', title: 'Taşı', onClick: () => fxCopy(item.path, item.type === 'folder', item.name, 'move') });
      acts.push({ label: '🗑', title: 'Sil', onClick: () => fxDelete(item) });
    }
    const size = item.size ? ' · ' + fxSize(item.size) : '';
    const open = () => {
      if (item.type === 'folder') loadDir(item.path);
      else if (item.type === 'video') playVideo(item.path);
      else if (item.type === 'audio') playAudio(item.path);
      else if (isPhoto(item.name)) showPhotos(items.filter(x => x.type === 'other' && isPhoto(x.name)), item);
      else if (item.remote) fxCopy(item.path, false, item.name);
    };
    if (grid && (item.type === 'video' || item.type === 'folder')) grid.appendChild(mpCard(item, icon, open, acts, rm));
    else list.appendChild(fxRow(icon, item.name + (item.type !== 'folder' ? size : ''), open, acts));
  });
  if (!p) list.appendChild(fxRow('＋', 'Kaynak ekle (weZee Disk, dedplay, ağ paylaşımı, Google Drive)', () => fxEditSource(null), null, 'fx-tool'));
}

// Kapak/küçük resim belleği: bir kez yüklenen resim sayfa açık kaldıkça bellekten gelir (liste yeniden çizilince
// gidip gelmesin). Görünür olunca yüklenir; bulunamayanlar da hatırlanır.
const thumbMem = new Map();   // adres -> blob adresi | 'none' | Promise
const thumbIO = 'IntersectionObserver' in window ? new IntersectionObserver(es => es.forEach(e => {
  if (e.isIntersecting) { thumbIO.unobserve(e.target); thumbFetch(e.target); }
}), { rootMargin: '400px' }) : null;
function thumbSet(img, url, onok) {
  img.dataset.src = url;
  img._onok = onok;
  const c = thumbMem.get(url);
  if (c === 'none') { img.remove(); return; }
  if (typeof c === 'string') { img.src = c; if (onok) onok(); return; }
  if (thumbIO) thumbIO.observe(img); else thumbFetch(img);
}
function thumbFetch(img) {
  const url = img.dataset.src;
  let p = thumbMem.get(url);
  if (!p || typeof p === 'string') {
    if (typeof p === 'string') { if (p === 'none') img.remove(); else { img.src = p; if (img._onok) img._onok(); } return; }
    p = fetch(url).then(r => (r.ok ? r.blob() : null)).then(b => {
      const v = b && b.size ? URL.createObjectURL(b) : 'none';
      thumbMem.set(url, v); return v;
    }).catch(() => { thumbMem.delete(url); return 'none'; });
    thumbMem.set(url, p);
  }
  p.then(v => { if (v === 'none') img.remove(); else { img.src = v; if (img._onok) img._onok(); } });
}
function mpSetWide(on) {
  const l = document.querySelector('#mediaplayer .mp-layout');
  if (l) l.classList.toggle('mp-wide', !!on);
}
// Izgara kartı: kapak (yoksa simge), ad, yarım kalan filmde ilerleme çubuğu, düzenleme düğmeleri
function mpCard(item, icon, open, acts, rm) {
  const card = document.createElement('div');
  card.className = 'mp-card' + (item.type === 'folder' ? ' mp-card-folder' : '');
  card.tabIndex = 0;
  const th = document.createElement('div'); th.className = 'mp-thumb';
  const ph = document.createElement('span'); ph.className = 'mp-ph'; ph.textContent = icon; th.appendChild(ph);
  if (item.type === 'video' || item.poster) {
    const img = document.createElement('img');
    img.decoding = 'async'; img.alt = '';
    img.onerror = () => img.remove();
    th.appendChild(img);
    thumbSet(img, '/api/media/poster?path=' + encodeURIComponent(item.path) + '&c=2', () => th.classList.add('has-img'));
  }
  if (item.type === 'folder') { const f = document.createElement('span'); f.className = 'mp-badge'; f.textContent = '📁'; th.appendChild(f); }
  const r = item.type === 'video' && rm ? rm['/stream?path=' + encodeURIComponent(item.path)] : null;
  if (r && r.position > 0 && r.duration > 0) {
    const bar = document.createElement('div'); bar.className = 'mp-prog';
    const fill = document.createElement('i'); fill.style.width = Math.min(100, r.position / r.duration * 100).toFixed(1) + '%';
    bar.appendChild(fill); th.appendChild(bar);
  }
  card.appendChild(th);
  const name = document.createElement('div'); name.className = 'mp-name';
  name.textContent = item.type === 'video' ? item.name.replace(/\.[a-z0-9]{2,4}$/i, '') : item.name;
  name.title = item.name;
  card.appendChild(name);
  if (acts && acts.length) {
    const row = document.createElement('div'); row.className = 'mp-acts';
    acts.forEach(a => {
      const b = document.createElement('button'); b.className = 'fx-act'; b.textContent = a.label; b.title = a.title || '';
      b.addEventListener('click', e => { e.stopPropagation(); a.onClick(); });
      row.appendChild(b);
    });
    card.appendChild(row);
  }
  card.addEventListener('click', open);
  card.addEventListener('keydown', e => { if (e.key === 'Enter') open(); });
  return card;
}

function fxSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}
function fxPct(j) {
  if (j.total) return '%' + Math.min(100, Math.floor(j.done / j.total * 100));
  return fxSize(j.done);
}

// Ortak pencere (Müzik penceresinin görünümüyle)
function fxDialog(title, build, buttons) {
  const wrap = document.createElement('div');
  wrap.className = 'mu-dlg';
  const box = document.createElement('div');
  box.className = 'mu-dlg-box';
  const h = document.createElement('h3'); h.textContent = title; box.appendChild(h);
  const body = document.createElement('div'); body.className = 'fx-body'; box.appendChild(body);
  const acts = document.createElement('div'); acts.className = 'mu-dlg-actions'; box.appendChild(acts);
  wrap.appendChild(box);
  const close = () => wrap.remove();
  (buttons || []).forEach(b => {
    const el = document.createElement('button');
    el.textContent = b.label;
    if (b.primary) el.className = 'mu-primary';
    el.addEventListener('click', () => b.onClick(close, el));
    acts.appendChild(el);
  });
  build(body, close);
  (document.querySelector('.tab-content.active') || document.body).appendChild(wrap);
  setTimeout(() => { const f = box.querySelector('input, textarea, select, button'); if (f) f.focus(); }, 50);
  return { wrap, body, close };
}
function fxField(body, label, opts) {
  const l = document.createElement('label'); l.className = 'fx-lbl'; l.textContent = label; body.appendChild(l);
  const el = document.createElement(opts.textarea ? 'textarea' : opts.select ? 'select' : 'input');
  el.className = 'fx-in';
  if (opts.select) opts.select.forEach(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; el.appendChild(o); });
  else if (!opts.textarea) el.type = opts.type || 'text';
  if (opts.placeholder) el.placeholder = opts.placeholder;
  if (opts.value != null) el.value = opts.value;
  el.autocomplete = 'off'; el.spellcheck = false;
  if (opts.rows) el.rows = opts.rows;
  body.appendChild(el);
  if (opts.hint) { const h = document.createElement('div'); h.className = 'mu-dlg-hint'; h.innerHTML = opts.hint; body.appendChild(h); }
  return el;
}

// ---- Kaynak ekle / düzenle ----
function fxEditSource(src) {
  const f = {};
  let type = src ? src.type : 'zima';
  fxDialog(src ? 'Kaynağı düzenle' : 'Kaynak ekle', (body) => {
    const render = () => {
      body.innerHTML = '';
      if (!src) {
        f.type = fxField(body, 'Tür', { select: [['dav', '💽 weZee Disk (Wi-Fi disk)'], ['zima', '🗄 ZimaOS sunucusu (kullanıcı adı + şifre)'], ['jf', '🎬 Jellyfin (filmler, diziler, müzik)'], ['smb', '🌐 Ağ paylaşımı (SMB / Samba, evde)'], ['gdrive', '☁ Google Drive'], ['tp', '🖥 Başka bir Tesla Player']], value: type });
        f.type.addEventListener('change', () => { type = f.type.value; render(); });
      }
      f.name = fxField(body, 'Ad', { value: src ? src.name : '', placeholder: type === 'zima' ? 'dedplay' : type === 'jf' ? 'Jellyfin' : type === 'tp' ? 'Tesla Player' : type === 'smb' ? 'Evdeki NAS' : type === 'dav' ? 'weZee Disk' : 'Google Drive' });
      if (type === 'dav') {
        f.durl = fxField(body, 'Diskin adresi (boş bırak: kutu kendisi bulur)', { value: src ? src.url : '', placeholder: src && src.found ? 'bulundu: ' + src.found : 'ör. 192.168.43.50',
          hint: 'Disk kutunun hotspot\'una bağlı olmalı. Dosyalar buradan yalnızca izlenir ve kutuya kopyalanır; diske film atmak için onu bilgisayara USB ile tak.' });
      } else
      if (type === 'zima') {
        f.zurl = fxField(body, 'ZimaOS adresi', { value: src ? src.url : 'https://z.dedplay.nl', placeholder: 'https://z.dedplay.nl' });
        f.zuser = fxField(body, 'Kullanıcı adı', { value: src ? src.username : '', placeholder: 'ZimaOS kullanıcı adın' });
        f.zpass = fxField(body, 'Şifre', { type: 'password', value: '', placeholder: src && src.hasPassword ? '(kayıtlı – değiştirmek için yazın)' : '',
          hint: 'ZimaOS paneline girdiğin hesap. Sunucudaki bütün diskler ve klasörler görünür; internet varken (arabada da) gezip kutuya kopyalayabilirsin. Şifre yalnızca kutuda saklanır.' });
      } else if (type === 'jf') {
        f.jurl = fxField(body, 'Jellyfin adresi', { value: src ? src.url : (fxJellyfinUrl || ''), placeholder: 'https://jellyfin.dedplay.nl' });
        f.juser = fxField(body, 'Kullanıcı adı', { value: src ? src.username : '', placeholder: 'Jellyfin kullanıcı adın' });
        f.jpass = fxField(body, 'Şifre', { type: 'password', value: '', placeholder: src && src.hasPassword ? '(kayıtlı – değiştirmek için yazın)' : '',
          hint: 'Kütüphanelerin (Filmler, Diziler, Müzik) klasör gibi görünür; filmi, bölümü ya da albümü kutuya kopyalayabilirsin. Jellyfin\'de kullanıcının "İçerik indirmeye izin ver" ayarı açık olmalı. Şifre yalnızca kutuda saklanır.' });
      } else if (type === 'tp') {
        f.url = fxField(body, 'Tesla Player adresi', { value: src ? src.url : 'https://tesla.dedplay.nl', placeholder: 'https://tesla.dedplay.nl',
          hint: 'O sunucudaki Tesla Player\'ın Media Player klasörü görünür. İnternet üzerinden arabada da çalışır. Kopyalayabilmek için o sunucudaki Tesla Player da güncel olmalı.' });
        f.cfId = fxField(body, 'Cloudflare Access – Client ID (adres korumalıysa)', { value: src ? src.cfClientId || '' : '', placeholder: 'xxxxxxxx.access' });
        f.cfSecret = fxField(body, 'Cloudflare Access – Client Secret', { type: 'password', value: '',
          placeholder: src && src.hasCfSecret ? '(kayıtlı – değiştirmek için yazın)' : '',
          hint: 'Adres açılınca e-posta kodu soran Cloudflare giriş ekranı çıkıyorsa gerekli. Cloudflare Zero Trust → Access → Service Auth → Service Tokens → Create; sonra uygulamanın kuralına (Policy) "Service Auth" eylemiyle bu belirteci ekleyin.' });
      } else if (type === 'smb') {
        f.host = fxField(body, 'Sunucu adı veya IP', { value: src ? src.host : '', placeholder: '192.168.1.10' });
        f.share = fxField(body, 'Paylaşım adı', { value: src ? src.share : '', placeholder: 'Media' });
        f.username = fxField(body, 'Kullanıcı adı', { value: src ? src.username : '', placeholder: 'boş = misafir' });
        f.password = fxField(body, 'Şifre', { type: 'password', value: '', placeholder: src && src.hasPassword ? '(değiştirmek için yazın)' : '' });
        f.domain = fxField(body, 'Etki alanı (genelde boş)', { value: src ? src.domain : '', placeholder: 'WORKGROUP',
          hint: 'Yalnızca aynı ağdayken (evde) çalışır. Kutu hotspot açıkken ev ağına bağlı olmayabilir.' });
      } else {
        f.key = fxField(body, 'Hizmet hesabı anahtarı (JSON)', { textarea: true, rows: 4,
          placeholder: src && src.clientEmail ? 'Kayıtlı: ' + src.clientEmail + ' (değiştirmek için yeni anahtarı yapıştırın)' : '{ "type": "service_account", ... }',
          hint: 'Google Cloud\'dan indirdiğin .json dosyasının içeriğini yapıştır ya da aşağıdan dosyayı seç.' });
        const file = document.createElement('input');
        file.type = 'file'; file.accept = '.json,application/json'; file.className = 'fx-in';
        file.addEventListener('change', () => { const r = new FileReader(); r.onload = () => { f.key.value = r.result; }; if (file.files[0]) r.readAsText(file.files[0]); });
        body.appendChild(file);
        if (src && src.clientEmail) {
          const h = document.createElement('div'); h.className = 'mu-dlg-hint';
          h.innerHTML = 'Drive\'da klasörlerini şu adresle paylaş (Görüntüleyen): <b>' + muEsc(src.clientEmail) + '</b>';
          body.appendChild(h);
        }
        f.folders = fxField(body, 'Klasör bağlantıları (isteğe bağlı, her satıra bir tane)', { textarea: true, rows: 3,
          value: src && src.folders ? src.folders.map(x => x.link).join('\n') : '',
          hint: 'Boş bırakırsan hizmet hesabıyla paylaştığın her şey görünür.' });
      }
      f.msg = document.createElement('div'); f.msg.className = 'mu-dlg-hint fx-msg'; body.appendChild(f.msg);
    };
    render();
  }, [
    { label: 'Kaydet', primary: true, onClick: async (close, btn) => {
      const b = { id: src ? src.id : undefined, type, name: f.name.value };
      if (type === 'dav') b.url = f.durl.value;
      if (type === 'zima') Object.assign(b, { url: f.zurl.value, username: f.zuser.value, password: f.zpass.value });
      if (type === 'jf') Object.assign(b, { url: f.jurl.value, username: f.juser.value, password: f.jpass.value });
      if (type === 'tp') { b.url = f.url.value; b.cfClientId = f.cfId.value; b.cfClientSecret = f.cfSecret.value; }
      if (type === 'smb') Object.assign(b, { host: f.host.value, share: f.share.value, username: f.username.value, password: f.password.value, domain: f.domain.value });
      if (type === 'gdrive') { if (f.key.value.trim()) b.key = f.key.value.trim(); b.folders = f.folders.value.split('\n').map(x => x.trim()).filter(Boolean); }
      btn.textContent = 'Deneniyor…';
      const j = await fxPost('/api/sources/save', b);
      btn.textContent = 'Kaydet';
      if (j.error) { f.msg.textContent = '⚠ ' + j.error; return; }
      await fxLoadSources();
      if (j.warning) {
        f.msg.innerHTML = '✓ Kaydedildi, ama şu an açılamadı: <b>' + muEsc(j.warning) + '</b>' +
          (type === 'gdrive' && j.source && j.source.clientEmail ? '<br>Drive klasörlerini şu adresle paylaş: <b>' + muEsc(j.source.clientEmail) + '</b>' : '');
        src = j.source; // sonraki kayıt aynı kaynağı günceller
        loadDir(currentPath);
        return;
      }
      close();
      loadDir(currentPath);
    } },
    ...(src ? [{ label: 'Sil', onClick: async close => {
      if (!confirm(src.name + ' kaynağı kaldırılsın mı? (Dosyalara dokunulmaz)')) return;
      await fxPost('/api/sources/delete', { id: src.id });
      await fxLoadSources(); close(); loadDir('');
    } }] : []),
    { label: 'Vazgeç', onClick: close => close() }
  ]);
}

// ---- Kutuya kopyala: hedef klasör seç ----
function fxCopy(srcPath, isDir, name, mode) {
  name = name || String(srcPath).split('/').filter(Boolean).pop();
  const move = mode === 'move';
  const here = String(srcPath).split('/').filter(Boolean).slice(0, -1).join('/');
  let dest = move ? '' : (appState && appState.copyDest) || '';
  let browse = '';
  fxDialog(move ? 'Taşı' : 'Kutuya kopyala', (body) => {
    const info = document.createElement('div'); info.className = 'mu-dlg-hint';
    info.innerHTML = (isDir ? '📁 ' : '📄 ') + '<b>' + muEsc(name) + '</b> şu klasöre ' + (move ? 'taşınacak:' : 'kopyalanacak:');
    body.appendChild(info);
    const sel = document.createElement('div'); sel.className = 'fx-dest'; body.appendChild(sel);
    const crumb = document.createElement('div'); crumb.className = 'mu-dlg-hint'; body.appendChild(crumb);
    const list = document.createElement('div'); list.className = 'fx-dlg-list'; body.appendChild(list);
    const show = () => { sel.textContent = dest ? '➜ ' + dest : '➜ (bir klasör seçin)'; };
    const load = q => {
      browse = q;
      crumb.textContent = q ? '/ ' + q : 'Kutudaki depolama';
      list.innerHTML = '';
      fetch('/api/files?path=' + encodeURIComponent(q)).then(r => r.json()).then(d => {
        if (q) list.appendChild(fxRow('⬅', '..', () => load(q.split('/').slice(0, -1).join('/'))));
        if (q) list.appendChild(fxRow('✓', 'Bu klasörü seç: ' + q.split('/').pop(), () => { dest = q; show(); }, null, 'fx-tool'));
        (d.items || []).filter(i => i.type === 'folder' && !String(i.path).startsWith('@') && !(move && i.path === srcPath)).forEach(i => {
          list.appendChild(fxRow('📁', i.name, () => load(i.path), [{ label: 'Seç', onClick: () => { dest = i.path; show(); } }]));
        });
      });
    };
    show();
    load(move ? here : dest ? dest : '');
  }, [
    { label: move ? 'Taşı' : 'Kopyala', primary: true, onClick: async (close, btn) => {
      if (!dest) { btn.textContent = 'Önce klasör seçin'; setTimeout(() => { btn.textContent = move ? 'Taşı' : 'Kopyala'; }, 1500); return; }
      if (move) {
        const j = await fxPost('/api/files/move', { src: srcPath, dest });
        if (j.error) { showToast('⚠ ' + j.error); return; }
        close();
        if (j.done) { showToast('✓ Taşındı: ' + name); loadDir(currentPath); }
        else { showToast('Taşınıyor: ' + name); fxPollJobs(true); }
        return;
      }
      const j = await fxPost('/api/files/copy', { src: srcPath, dest, isDir, name });
      if (j.error) { showToast(j.error); return; }
      appState.copyDest = dest;
      saveStateField('/api/state/copy-dest', { path: dest });
      close();
      showToast('Kopyalama başladı: ' + name);
      fxPollJobs(true);
    } },
    { label: 'Vazgeç', onClick: close => close() }
  ]);
}

// ---- İndirmeler ----
async function fxPollJobs(force) {
  try { fx.jobs = (await fetch('/api/files/jobs').then(r => r.json())).jobs || []; } catch { return; }
  const running = fx.jobs.some(j => j.status === 'running' || j.status === 'queued');
  clearTimeout(fx.jobTimer);
  if (running) fx.jobTimer = setTimeout(fxPollJobs, 2000);
  // Liste görünüyorsa güncelle (yalnızca indirme satırı değişsin diye basitçe yeniden çiz)
  const row = document.querySelector('#mp-list .fx-jobs .fx-label');
  if (row && !force) {
    const run = fx.jobs.find(j => j.status === 'running');
    const act = fx.jobs.filter(j => j.status === 'running' || j.status === 'queued');
    row.textContent = '📥 ' + (run ? `İndiriliyor: ${run.name} ${fxPct(run)}` + (act.length > 1 ? ` (+${act.length - 1})` : '') : `İndirmeler (${fx.jobs.length})`);
  } else if (force || (!row && fx.jobs.length)) {
    if (document.getElementById('mediaplayer').classList.contains('active')) loadDir(currentPath);
  }
  if (fx.jobsDlg) fx.jobsDlg();
  if (!running && fx.wasRunning) {
    const last = fx.jobs[fx.jobs.length - 1];
    if (last) showToast(last.status === 'done' ? (last.move ? '✓ Taşındı: ' : '✓ Kopyalandı: ') + last.name : last.status === 'error' ? '⚠ ' + last.name + ': ' + last.error : last.name + ' iptal edildi');
    if (!fxIsRemote(currentPath)) loadDir(currentPath);
  }
  fx.wasRunning = running;
}
function fxShowJobs() {
  const d = fxDialog('İndirmeler', (body) => {
    const render = () => {
      body.innerHTML = '';
      if (!fx.jobs.length) { body.innerHTML = '<div class="mu-dlg-hint">İndirme yok</div>'; return; }
      fx.jobs.slice().reverse().forEach(j => {
        const st = { queued: '⏳ Sırada', running: '⬇ ' + fxPct(j) + (j.speed ? ' · ' + fxSize(j.speed) + '/sn' : ''), done: '✓ Bitti', error: '⚠ ' + j.error, cancelled: '✕ İptal' }[j.status] || j.status;
        const extra = j.files > 1 ? ` · ${j.filesDone}/${j.files} dosya` : '';
        const acts = (j.status === 'running' || j.status === 'queued') ? [{ label: '✕', title: 'İptal', onClick: async () => { await fxPost('/api/files/jobs/cancel', { id: j.id }); fxPollJobs(); } }] : [];
        body.appendChild(fxRow(j.move ? '➜' : '', `${j.name} → ${j.dest}  ·  ${st}${extra}` + (j.current && j.files > 1 ? ' · ' + j.current : ''), null, acts));
      });
    };
    fx.jobsDlg = render;
    render();
  }, [
    { label: 'Bitenleri temizle', onClick: async () => { await fxPost('/api/files/jobs/clear'); fxPollJobs(true); } },
    { label: 'Kapat', primary: true, onClick: close => { fx.jobsDlg = null; close(); } }
  ]);
  return d;
}

// ---- Yükleme (telefon/Mac tarayıcısından kutuya) ----
function fxUpload() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true;
  inp.addEventListener('change', () => {
    if (!inp.files.length) return;
    const fd = new FormData();
    let total = 0;
    for (const f of inp.files) { fd.append('files', f, f.name); total += f.size; }
    const dir = currentPath;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files/upload?path=' + encodeURIComponent(dir));
    let lastToast = 0;
    xhr.upload.onprogress = e => {
      const now = Date.now();
      if (now - lastToast > 1500 && e.lengthComputable) { lastToast = now; showToast('Yükleniyor… %' + Math.floor(e.loaded / e.total * 100)); }
    };
    xhr.onload = () => {
      let j = {}; try { j = JSON.parse(xhr.responseText); } catch {}
      showToast(j.error ? '⚠ ' + j.error : '✓ Yüklendi: ' + (j.files || []).length + ' dosya');
      if (currentPath === dir) loadDir(dir);
    };
    xhr.onerror = () => showToast('⚠ Yükleme yarıda kaldı');
    showToast(`Yükleniyor: ${inp.files.length} dosya (${fxSize(total)})`);
    xhr.send(fd);
  });
  inp.click();
}
async function fxMkdir() {
  const name = prompt('Yeni klasörün adı:');
  if (!name || !name.trim()) return;
  const j = await fxPost('/api/files/mkdir', { path: currentPath, name: name.trim() });
  if (j.error) showToast('⚠ ' + j.error); else loadDir(currentPath);
}
async function fxRename(item) {
  const name = prompt('Yeni ad:', item.name);
  if (!name || !name.trim() || name.trim() === item.name) return;
  const j = await fxPost('/api/files/rename', { path: item.path, name: name.trim() });
  if (j.error) showToast('⚠ ' + j.error); else loadDir(currentPath);
}
async function fxDelete(item) {
  if (!confirm((item.type === 'folder' ? 'Klasör (içindekilerle birlikte)' : 'Dosya') + ' silinsin mi?\n\n' + item.name)) return;
  const j = await fxPost('/api/files/delete', { path: item.path });
  if (j.error) showToast('⚠ ' + j.error); else loadDir(currentPath);
}

function attachResumeTracking(mediaEl, filePath) {
  if (appState.resumeMediaPlayer && appState.resumeMediaPlayer.path === filePath && appState.resumeMediaPlayer.position > 5) {
    mediaEl.currentTime = appState.resumeMediaPlayer.position;
  }
  let lastSaved = 0;
  mediaEl.ontimeupdate = () => {
    const now = Date.now();
    if (now - lastSaved > 5000) {
      lastSaved = now;
      saveStateField('/api/state/resume-mediaplayer', {
        path: filePath,
        position: mediaEl.currentTime,
        label: filePath
      });
    }
  };
}

let mpHls = null;
const MP_REMUX_EXT = ['mkv', 'avi', 'flv', 'wmv', 'ts', 'mpg', 'mpeg', 'm2ts', 'vob'];

// Videolar film oynatıcıyla: durdur/oynat, sarma, ses dili, altyazı, kaldığı yerden devam
function playVideo(p) {
  mpSetWide(false);
  const audio = document.getElementById('mp-audio');
  audio.pause(); audio.style.display = 'none';
  mpVideoEl.style.display = 'block';
  const remote = String(p).startsWith('@');
  // weZee Disk yerel ağda: MKV gibi dosyalar kutudaki gibi sunucu akışıyla (ses dili, altyazı); diğer kaynaklar doğrudan
  const dav = remote && fx.sources.some(s => s.type === 'dav' && String(p).startsWith('@' + s.id + '/'));
  playMovie('/stream?path=' + encodeURIComponent(p), String(p).split('/').pop(), dav ? { ctx: mpCtx } : remote ? { ctx: mpCtx, direct: true } : { ctx: mpCtx, local: p });
}

function playAudio(p) {
  mpSetWide(false);
  if (movie.active && movie.ctx === mpCtx) mpCtx.stop();
  const video = document.getElementById('mp-video');
  const audio = document.getElementById('mp-audio');
  video.pause(); video.style.display = 'none';
  audio.style.display = 'block';
  audio.src = '/stream?path=' + encodeURIComponent(p);
  attachResumeTracking(audio, p);
  audio.play().catch(() => {});
}

// ===== Kanal listesi: oynatma başlayınca gizle, ekrana dokununca/tıklayınca geri getir =====
const LIST_HIDE_DELAY = 4000;
function setupAutoHideList(panelId, playerId, videoId, tabId, onShow) {
  const panel = document.getElementById(panelId);
  const toggleBtn = document.querySelector(`.drawer-toggle[data-target="${tabId}"]`);
  // Çekmece açıkken "Liste" butonu kanalların üstüne binmesin
  const syncBtn = () => { if (toggleBtn) toggleBtn.classList.toggle('hidden-by-drawer', panel.classList.contains('open')); };
  new MutationObserver(syncBtn).observe(panel, { attributes: true, attributeFilter: ['class'] });
  const player = document.getElementById(playerId);
  const video = document.getElementById(videoId);
  let timer = null;
  let hovering = false;

  // iPhone/iPad (ve dar ekran) çekmece şeklinde; diğerlerinde panel daralır
  const isDrawer = () => getComputedStyle(panel).position === 'absolute';
  const isHidden = () => isDrawer() ? !panel.classList.contains('open') : panel.classList.contains('collapsed');

  const hide = () => {
    if (stackedLayout()) return; // iPhone dik: liste videonun altında, hep açık
    if (currentPlatform === 'tv') return; // TV: liste kumandayla yönetilir
    if (isDrawer()) panel.classList.remove('open');
    else panel.classList.add('collapsed');
  };
  const schedule = (delay = LIST_HIDE_DELAY) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!hovering && !video.paused && !panel.contains(document.activeElement)) hide();
    }, delay);
  };
  let openedAt = 0;
  const show = () => {
    const wasHidden = isHidden();
    if (isDrawer()) panel.classList.add('open');
    else panel.classList.remove('collapsed');
    if (wasHidden) { openedAt = Date.now(); if (onShow) onShow(); }
    schedule();
  };

  // Kanal oynamaya başlayınca birkaç saniye sonra gizle
  video.addEventListener('playing', () => schedule(3000));
  // Video durunca liste geri gelsin
  video.addEventListener('pause', () => { clearTimeout(timer); });

  // Videoya dokununca / tıklayınca listeyi geri getir (oynatıcı kontrolleri yine çalışır)
  player.addEventListener('pointerdown', e => {
    if (e.target.closest('.fullscreen-btn') || e.target.closest('.mv-controls')) return;
    if (player.classList.contains('movie-mode')) { if (isDrawer() && !isHidden()) hide(); return; }
    if (isHidden()) show();
    // Fare hareketiyle az önce açıldıysa aynı tıklama listeyi geri kapatmasın
    else if (isDrawer() && !(e.pointerType === 'mouse' && Date.now() - openedAt < 1500)) { clearTimeout(timer); hide(); }
    else schedule();
  });
  // Mac/PC: fare video üstünde hareket edince de liste gelsin (tıklayıp videoyu durdurmaya gerek yok)
  let lastMove = 0;
  player.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse' || player.classList.contains('movie-mode')) return;
    const now = Date.now();
    if (now - lastMove < 300) return;
    lastMove = now;
    if (isHidden()) show();
    else schedule();
  });
  // Liste kullanılırken açık kalsın
  ['pointerdown', 'scroll', 'keydown', 'wheel'].forEach(ev =>
    panel.addEventListener(ev, () => schedule(), { passive: true, capture: true }));
  // Sadece gerçek fare listenin üstündeyken açık tut (dokunmatik ekranda değil)
  panel.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') { hovering = true; clearTimeout(timer); } });
  panel.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') { hovering = false; schedule(); } });

  return { show, hide, schedule };
}

const listCtl = {
  iptv: setupAutoHideList('iptv-side-panel', 'iptv-player-panel', 'iptv-video', 'iptv', () => {
    // Tam ekranda: izlenen kanalın grubunun listesi, izlenen kanal ortada
    if (!document.body.classList.contains('fs-on')) return;
    dbg('tam ekranda liste açıldı');
    if (!restorePlayingList()) scrollToPlaying();
  }),
  mediaplayer: setupAutoHideList('mp-side-panel', 'mp-player-panel', 'mp-video', 'mediaplayer')
};

// Çekmece butonuyla açılan liste de oynatma sırasında kendiliğinden kapansın
document.querySelectorAll('.drawer-toggle').forEach(btn => {
  btn.addEventListener('click', () => listCtl[btn.dataset.target].schedule());
});

// ===================== iPhone dik ekran: video üstte, liste altta =====================
const stackMq = window.matchMedia('(orientation: portrait) and (max-width: 600px)');
function stackedLayout() {
  return currentPlatform === 'mobile' && stackMq.matches && !document.body.classList.contains('fs-on');
}

// ===================== Film oynatıcı (M3U / Xtream filmleri ve dizi bölümleri) =====================
// Durdur/oynat, ileri-geri sarma (filmin tamamında), ses dili ve altyazı seçimi, kaldığı yerden devam.
// Tarayıcının açabildiği dosyalar (mp4/H.264) doğrudan oynar; mkv/avi vb. sunucuda ffmpeg ile
// (kopyalayarak, gerekirse dönüştürerek) akışa çevrilir. Sarma o anki konumdan yeni akış başlatır.
const MOVIE_EXT = /\.(mp4|m4v|mov|mkv|avi|webm|wmv|flv|mpg|mpeg|m2ts|vob|divx|3gp)(\?|#|$)/i;
function innerUrl(u) {
  u = String(u || '');
  u = liveStrip(u);
  if (u.startsWith('/api/xtream-stream')) { try { return new URL(u, location.href).searchParams.get('url') || u; } catch {} }
  return u;
}
function looksLikeMovie(url) {
  const inner = innerUrl(url);
  return MOVIE_EXT.test(inner) || /\/(movie|series)\/[^/]+\/[^/]+\/\d+/i.test(inner);
}
const LANG_TR = { tur: 'Türkçe', tr: 'Türkçe', eng: 'İngilizce', en: 'İngilizce', ara: 'Arapça', ar: 'Arapça', ger: 'Almanca', deu: 'Almanca', de: 'Almanca',
  fre: 'Fransızca', fra: 'Fransızca', fr: 'Fransızca', dut: 'Felemenkçe', nld: 'Felemenkçe', nl: 'Felemenkçe', spa: 'İspanyolca', es: 'İspanyolca',
  ita: 'İtalyanca', it: 'İtalyanca', rus: 'Rusça', ru: 'Rusça', jpn: 'Japonca', ja: 'Japonca', kor: 'Korece', ko: 'Korece', chi: 'Çince', zho: 'Çince',
  zh: 'Çince', por: 'Portekizce', pt: 'Portekizce', per: 'Farsça', fas: 'Farsça', fa: 'Farsça', hin: 'Hintçe', pol: 'Lehçe', swe: 'İsveççe',
  dan: 'Danca', nor: 'Norveççe', fin: 'Fince', gre: 'Yunanca', ell: 'Yunanca', heb: 'İbranice', kur: 'Kürtçe', aze: 'Azerice', bos: 'Boşnakça',
  alb: 'Arnavutça', sqi: 'Arnavutça', bul: 'Bulgarca', rum: 'Rumence', ron: 'Rumence', hun: 'Macarca', cze: 'Çekçe', ces: 'Çekçe', ukr: 'Ukraynaca' };
function langName(l) { l = String(l || '').toLowerCase(); return l && l !== 'und' ? (LANG_TR[l] || l.toUpperCase()) : ''; }
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
function chLabel(c) { return c === 1 ? 'Mono' : c === 2 ? 'Stereo' : c === 6 ? '5.1' : c === 8 ? '7.1' : c ? c + ' kanal' : ''; }
function audioLabel(a) {
  const tech = [String(a.codec || '').toUpperCase(), chLabel(a.channels)].filter(Boolean).join(' ');
  return [langName(a.lang) || 'Ses ' + (a.n + 1), a.title, tech].filter(Boolean).join(' · ');
}
function subLabel(x) { return [langName(x.lang) || 'Altyazı ' + (x.n + 1), x.title].filter(Boolean).join(' · '); }

const movie = {
  active: false, url: '', label: '', info: null, mode: 'direct', offset: 0, pendingAt: null, audio: 0,
  sub: null, delay: 0, fileCues: null, streamCues: [], track: null, subTimer: null, sessionSubs: [], lastSave: 0, token: 0
};
// Film oynatıcı iki yerde çalışır: IPTV sekmesi ve Media Player sekmesi (aynı kontroller taşınır)
const mpVideoEl = document.getElementById('mp-video');
let mpSessionId = null, mpToken = 0;
const iptvCtx = {
  name: 'iptv', video: iptvVideo, panel: document.getElementById('iptv-player-panel'),
  token: () => playToken,
  stop: () => stopPlayback(),
  release() {
    driveStop();
    if (hls) { hls.destroy(); hls = null; }
    if (liveSessionId) { saveStateField('/api/session/stop', { id: liveSessionId }); liveSessionId = null; }
    iptvVideo.removeAttribute('src'); iptvVideo.load();
  },
  setSession(id) { liveSessionId = id; },
  attach(url, opts) { attachHls(url, opts); }
};
const mpCtx = {
  name: 'mediaplayer', video: mpVideoEl, panel: document.getElementById('mp-player-panel'),
  token: () => mpToken,
  stop() { mpToken++; if (movie.active && movie.ctx === mpCtx) setMovieMode(false); mpCtx.release(); },
  release() {
    driveStop();
    if (mpHls) { mpHls.destroy(); mpHls = null; }
    if (mpSessionId) { saveStateField('/api/session/stop', { id: mpSessionId }); mpSessionId = null; }
    mpVideoEl.removeAttribute('src'); mpVideoEl.load();
  },
  setSession(id) { mpSessionId = id; },
  attach(url) {
    if (supportsNativeHls() && isAppleNative()) mpVideoEl.src = url;
    else if (Hls.isSupported()) { mpHls = new Hls(); mpHls.loadSource(url); mpHls.attachMedia(mpVideoEl); }
    else mpVideoEl.src = url;
    mpVideoEl.play().catch(() => {});
  }
};
function mvCtx() { return movie.ctx || iptvCtx; }
function MV() { return movie.active && movie.mode === 'drive' ? driveVideo : mvCtx().video; }
const mvControls = document.getElementById('mv-controls');
const mvSeek = document.getElementById('mv-seek');
const mvMenu = document.getElementById('mv-menu');
let mvDragging = false;
let mvHideTimer = null;

function setMovieMode(on) {
  movie.active = on;
  const c = mvCtx();
  c.panel.classList.toggle('movie-mode', on);
  c.video.controls = !on && currentPlatform !== 'tv';
  if (on && mvControls.parentElement !== c.panel) c.panel.appendChild(mvControls);
  if (!on) {
    hideMovieMenu();
    stopSubPolling();
    movie.info = null; movie.sub = null; movie.fileCues = null; movie.streamCues = []; movie.delay = 0; movie.pendingAt = null;
    renderCues();
    mvControls.classList.remove('show');
  }
}
// Akışın 0. saniyesi filmin kaçıncı saniyesi (tarayıcı akış saatini filmin gerçek saatiyle de verebiliyor)
function movieBase() { return (movie.mode === 'session' && !movie.absClock) || movie.mode === 'drive' ? movie.offset : 0; }
function movieNow() {
  if (movie.pendingAt != null) return movie.pendingAt;
  return movieBase() + (MV().currentTime || 0);
}
function movieDuration() {
  if (movie.info && movie.info.duration) return movie.info.duration;
  return isFinite(MV().duration) && MV().duration > 0 ? MV().duration + movieBase() : 0;
}
function sessionAvail() {
  const r = MV().seekable;
  return r && r.length ? r.end(r.length - 1) : 0;
}
// https sayfada http adresi (karışık içerik) tarayıcıda engellenmesin: sunucu üzerinden
function playableUrl(url) {
  return location.protocol === 'https:' && /^http:/i.test(url) ? liveUrl('/api/xtream-stream?url=' + encodeURIComponent(url)) : url;
}
function canDirectPlay(info, url) {
  const ext = ((innerUrl(url).match(/\.([a-z0-9]{2,4})(\?|#|$)/i) || [])[1] || '').toLowerCase();
  const mp4ish = ['mp4', 'm4v', 'mov'].includes(ext) || !!(info && /mp4|mov/.test(info.container || ''));
  if (!info) return mp4ish;
  if (!mp4ish) return false;
  const t = document.createElement('video');
  const vc = info.video && info.video.codec;
  if (vc && vc !== 'h264' && !(vc === 'hevc' && t.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'))) return false;
  const a = info.audio[0];
  if (a && !['aac', 'mp3'].includes(a.codec) && !(['ac3', 'eac3'].includes(a.codec) && t.canPlayType('audio/mp4; codecs="ac-3"'))) return false;
  return true;
}

// Tarayıcının açamayacağı türler doğrudan sunucuya; diğerleri önce olduğu gibi (doğrudan) oynar.
// Sağlayıcılar çoğu zaman tek bağlantıya izin verdiği için film açılırken sunucuya ayrıca
// bağlanılmaz; dosya bilgisi (ses dilleri, altyazılar) ancak menü açılınca alınır.
const SERVER_EXT = /^(mkv|avi|wmv|flv|mpg|mpeg|m2ts|vob|divx|ts)$/i;
function movieExt(url) { return ((innerUrl(url).match(/\.([a-z0-9]{2,4})(\?|#|$)/i) || [])[1] || '').toLowerCase(); }
function resumeAt(url) {
  const saved = (appState.resumeMovies || {})[url];
  let at = saved && saved.position > 10 ? saved.position : 0;
  if (!at && appState.resumeXtream && appState.resumeXtream.url === url && appState.resumeXtream.position > 10) at = appState.resumeXtream.position;
  return at;
}
// opts.adopt: zaten oynayan dosyayı film moduna al (yeniden başlatma)
// opts.server: tarayıcı açamadı, sunucu üzerinden oynat
async function playMovie(url, label, opts = {}) {
  const ctx = opts.ctx || iptvCtx;
  // Öteki sekmede film oynuyorsa onu kapat
  if (movie.active && movie.ctx && movie.ctx !== ctx) movie.ctx.stop();
  if (!opts.adopt) ctx.stop();
  movie.ctx = ctx;
  movie.local = opts.local || null;
  setMovieMode(true);
  Object.assign(movie, { url, label, audio: 0, offset: 0, mode: 'direct', pendingAt: null, info: null, infoLoaded: false, hlsProxy: false,
    subAuto: false, sessionSubs: [], lastSave: Date.now() });
  MV().dataset.title = label;
  document.getElementById('mv-title').textContent = label;
  const at = resumeAt(url);
  if (opts.adopt) {
    if (at > 0 && MV().currentTime < 5) { try { MV().currentTime = at; showToast('Kaldığın yerden: ' + fmtTime(at)); } catch {} }
    updateMovieUi();
    showMovieControls();
    return;
  }
  if (at) showToast('Kaldığın yerden: ' + fmtTime(at));
  updateMovieUi();
  showMovieControls();
  if (opts.hlsFirst && typeof Hls !== 'undefined' && Hls.isSupported() && !movie.local) return movieHlsProxy(at);
  // Kutuda ffmpeg yoksa sunucu akışı (dönüştürme) yapılamaz: dosya/adres doğrudan oynatılır
  // opts.direct: uzak kaynaktaki dosya (dedplay/SMB/Drive) -> sunucuda dönüştürme yok, doğrudan oynat
  if (!opts.direct && serverHasFfmpeg && (opts.server || SERVER_EXT.test(movieExt(url)))) await movieSession(at);
  else movieDirect(at);
}

// Uzantısı olmayan HLS film adresleri (ör. Cloudflare arkasındaki kaynaklar): Safari kendisi oynatıyor,
// Android TV/Tesla tarayıcısı oynatamıyor. hls.js ile, sunucu üzerinden (aynı adres: CORS sorunu yok).
// Sarma anında çalışır, sunucuda ffmpeg çalışmaz. Olmazsa sunucu akışına geçer.
function movieHlsProxy(at) {
  if (driveMovieWanted()) return movieDrive(at);
  const ctx = mvCtx();
  const my = ++movie.token;
  movie.mode = 'direct'; movie.offset = 0; movie.pendingAt = null; movie.hlsProxy = true;
  ctx.release();
  const raw = innerUrl(movie.url);
  const src = liveUrl('/api/xtream-stream?url=' + encodeURIComponent(raw));
  dbg('film: hls.js ile sunucu üzerinden');
  if (at > 0) ctx.video.addEventListener('loadedmetadata', () => { try { if (ctx.video.currentTime < 5) ctx.video.currentTime = at; } catch {} }, { once: true });
  ctx.attach(src, { onFatal: why => {
    if (my !== movie.token || !movie.active || movie.ctx !== ctx || movie.mode !== 'direct') return;
    dbg('film hls.js açılamadı (' + why + '), sunucu akışına geçiliyor');
    movieSession(movieNow());
  } });
  renderCues();
  updateMovieUi();
}

// Dosya bilgisi: süre, ses dilleri, altyazılar (bir kere)
async function ensureMovieInfo() {
  if (movie.infoLoaded) return movie.info;
  const url = movie.url;
  const q = movie.local ? 'local=1&src=' + encodeURIComponent(movie.local) : 'src=' + encodeURIComponent(url);
  const infoUrl = '/api/media/info?' + q;
  try { const r = await fetch(infoUrl); if (r.ok && url === movie.url) movie.info = await r.json(); } catch {}
  if (url === movie.url) movie.infoLoaded = true;
  return movie.info;
}

function movieDirect(at) {
  if (driveMovieWanted()) return movieDrive(at);
  driveStop();
  movie.mode = 'direct'; movie.offset = 0; movie.pendingAt = null;
  MV().src = movie.url;
  if (at > 0) MV().addEventListener('loadedmetadata', () => { try { MV().currentTime = at; } catch {} }, { once: true });
  MV().play().catch(() => {});
  setStatus('');
  renderCues();
  updateMovieUi();
}

function movieReleaseSource() { mvCtx().release(); }

async function movieSession(at, retried) {
  if (driveMovieWanted()) return movieDrive(at);
  // Kutuda ffmpeg yok: sunucu akışı (dönüştürme, ses dili/altyazı seçimi) yapılamaz
  if (!serverHasFfmpeg) {
    if (movie.mode !== 'direct' || !MV().getAttribute('src')) { dbg('film: kutuda dönüştürme yok -> doğrudan'); return movieDirect(at || 0); }
    dbg('film: kutuda dönüştürme yok -> mesaj');
    setStatus('Kutuda dönüştürme olmadığı için bu işlem yapılamıyor (ses dili / altyazı değiştirme ya da bu filmin biçimi).');
    return;
  }
  const ctx = mvCtx();
  const token = ctx.token();
  const my = ++movie.token;
  stopSubPolling();
  movieReleaseSource();
  movie.mode = 'session'; movie.offset = at; movie.pendingAt = at; movie.streamCues = []; movie.absClock = false;
  renderCues();
  setStatus(at ? fmtTime(at) + ' konumundan açılıyor…' : 'Film hazırlanıyor…');
  updateMovieUi();
  await ensureMovieInfo();
  if (token !== ctx.token() || my !== movie.token) return;
  let autoExt = null;
  if (!movie.subAuto) {
    movie.subAuto = true;
    const trSub = movie.info && !movie.sub && movie.info.subs.find(x => x.text && /^(tur|tr)$/i.test(x.lang) && !x.auto);
    if (trSub && trSub.ext) autoExt = trSub;
    else if (trSub) movie.sub = { kind: 'stream', n: trSub.n };
  }
  let textSubs = movie.info ? movie.info.subs.filter(x => x.text && !x.ext).map(x => x.n) : [];
  if (movie.sub && movie.sub.kind === 'stream') textSubs = [movie.sub.n, ...textSubs.filter(n => n !== movie.sub.n)];
  const q = new URLSearchParams({ src: movie.local || movie.url, local: movie.local ? '1' : '0', live: '0', mode: 'auto', start: String(Math.floor(at)),
    audio: String(movie.audio), subs: textSubs.slice(0, 12).join(',') });
  if (lowResDevice) q.set('q', '720');
  let data = null;
  try { const r = await fetch('/api/session/start?' + q.toString()); data = await r.json(); } catch (e) { data = { error: e.message }; }
  if (token !== ctx.token() || my !== movie.token) { if (data && data.id) saveStateField('/api/session/stop', { id: data.id }); return; }
  if (!data || !data.playlist) {
    if (!retried) return movieSession(at, true);
    movie.pendingAt = null;
    showToast('Film açılamadı: ' + ((data && data.error) || 'bilinmeyen hata'));
    return;
  }
  ctx.setSession(data.id);
  if (autoExt) selectSub({ kind: 'ext', n: autoExt.n });
  movie.offset = data.start || 0;
  movie.pendingAt = null;
  movie.sessionSubs = data.subs || [];
  ctx.attach(data.playlist, { session: true, onFatal: () => { if (my === movie.token) showToast('Akış kesildi, tekrar deneyin'); } });
  setStatus('');
  startSubPolling();
  updateMovieUi();
}

function movieSeek(abs) {
  if (!movie.active) return;
  const dur = movieDuration();
  abs = Math.max(0, dur ? Math.min(abs, dur - 3) : abs);
  if (movie.mode === 'direct') { try { MV().currentTime = abs; } catch {} return; }
  if (movie.pendingAt != null) { movieSession(abs); return; }
  const rel = abs - movieBase();
  // Hazır olan kısımda ise anında; değilse o noktadan yeni akış
  if (abs >= movie.offset && rel >= 0 && rel <= sessionAvail() - 2) { MV().currentTime = rel; return; }
  movieSession(abs);
}
function movieSeekBy(d) { movieSeek(movieNow() + d); showMovieControls(); }

function selectAudio(n) {
  if (n === movie.audio) return;
  const at = movieNow();
  movie.audio = n;
  const info = movie.info;
  const name = info && info.audio[n] ? audioLabel(info.audio[n]) : '';
  showToast('Ses: ' + name);
  if (movie.mode === 'direct') {
    const tr = MV().audioTracks;
    if (tr && info && tr.length === info.audio.length) {
      for (let i = 0; i < tr.length; i++) tr[i].enabled = i === n;
      return;
    }
  }
  movieSession(at);
}

function selectSub(sel) {
  movie.sub = sel;
  movie.streamCues = [];
  stopSubPolling();
  renderCues();
  if (!sel || sel.kind === 'file') return;
  if (sel.kind === 'ext') {
    const x = movie.info && movie.info.subs.find(y => y.n === sel.n);
    if (!x) return;
    fetch(x.url).then(r => (r.ok ? r.text() : '')).then(t => {
      if (movie.sub !== sel) return;
      movie.fileCues = parseSubtitles(t);
      if (!movie.fileCues.length) showToast('Altyazı alınamadı');
      renderCues();
    }).catch(() => showToast('Altyazı alınamadı'));
    return;
  }
  // Doğrudan oynayan dosyada altyazı sunucuda çıkarılır: akışa geç
  if (movie.mode === 'direct' || !movie.sessionSubs.some(x => x.n === sel.n)) {
    showToast('Altyazı hazırlanıyor…');
    movieSession(movieNow());
    return;
  }
  startSubPolling();
}

function stopSubPolling() { clearTimeout(movie.subTimer); movie.subTimer = null; }
// Altyazı dosyası film akışıyla birlikte yazılır; arada bir yeniden okunur
function startSubPolling() {
  stopSubPolling();
  if (!movie.sub || movie.sub.kind !== 'stream' || movie.mode !== 'session') return;
  const entry = movie.sessionSubs.find(x => x.n === movie.sub.n);
  if (!entry) return;
  const my = movie.token, n = entry.n;
  let tries = 0, same = 0;
  const tick = async () => {
    try {
      const text = await fetch(entry.url, { cache: 'no-store' }).then(r => (r.ok ? r.text() : ''));
      if (my !== movie.token || !movie.sub || movie.sub.n !== n) return;
      // Sunucu altyazıyı filmin gerçek saatiyle yazar
      const cues = parseSubtitles(text).filter(c => c.end > movie.offset - 1);
      if (cues.length !== movie.streamCues.length) { movie.streamCues = cues; renderCues(); same = 0; } else same++;
    } catch {}
    tries++;
    if (my !== movie.token || same > 20) return;
    movie.subTimer = setTimeout(tick, tries < 5 ? 3000 : 15000);
  };
  tick();
}

function parseSubtitles(text) {
  const out = [];
  const t = String(text || '').replace(/\r/g, '').replace(/^﻿/, '');
  const ts = x => {
    const m = String(x).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/);
    return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, '0')) / 1000 : null;
  };
  for (const b of t.split(/\n\s*\n/)) {
    const lines = b.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const st = ts(a), en = ts(z);
    if (st == null || en == null) continue;
    const body = lines.slice(i + 1).join('\n').replace(/\{\\[^}]*\}/g, '').replace(/<\/?font[^>]*>/gi, '').trim();
    if (body) out.push({ start: st, end: en, text: body });
  }
  return out;
}

function renderCues() {
  if (movie.active && movie.mode === 'drive') { driveShowCue(); return; }
  const t = movie.track;
  if (t && t.cues) while (t.cues.length) t.removeCue(t.cues[0]);
  const src = !movie.sub ? [] : (movie.sub.kind === 'file' || movie.sub.kind === 'ext') ? (movie.fileCues || []) : movie.streamCues;
  if (!src.length) { if (t) t.mode = movie.sub ? 'showing' : 'hidden'; return; }
  if (!movie.track) movie.track = MV().addTextTrack('subtitles', 'Altyazı', 'tr');
  movie.track.mode = 'showing';
  const base = movieBase();
  src.forEach(c => {
    const st = c.start + movie.delay - base, en = c.end + movie.delay - base;
    if (en <= 0) return;
    try { movie.track.addCue(new VTTCue(Math.max(0, st), en, c.text)); } catch {}
  });
}

document.getElementById('mv-sub-file').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const buf = await f.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('windows-1254').decode(buf); }
  const cues = parseSubtitles(text);
  if (!cues.length) return showToast('Altyazı okunamadı (.srt veya .vtt olmalı)');
  movie.fileCues = cues;
  selectSub({ kind: 'file' });
  showToast('Altyazı yüklendi');
});

// ---- Kontroller ----
function updateMovieUi() {
  if (!movie.active) return;
  const dur = movieDuration();
  const now = movieNow();
  document.getElementById('mv-cur').textContent = fmtTime(now);
  document.getElementById('mv-dur').textContent = dur ? fmtTime(dur) : '--:--';
  mvSeek.disabled = !dur;
  if (!mvDragging && dur) mvSeek.value = String(Math.round(Math.min(1, now / dur) * 1000));
  document.getElementById('mv-play').textContent = MV().paused && movie.pendingAt == null ? '▶' : '⏸';
  const info = movie.info;
  document.getElementById('mv-sub-btn').classList.toggle('on', !!movie.sub);
}
function showMovieControls() {
  if (!movie.active) return;
  mvControls.classList.add('show');
  clearTimeout(mvHideTimer);
  mvHideTimer = setTimeout(() => {
    if (!MV().paused && !mvMenu.classList.contains('open') && !mvDragging) mvControls.classList.remove('show');
  }, 4000);
}
function hideMovieMenu() { mvMenu.classList.remove('open'); mvMenu.dataset.kind = ''; }
async function openMovieMenu(kind, keep) {
  if (!keep && mvMenu.dataset.kind === kind && mvMenu.classList.contains('open')) return hideMovieMenu();
  if (!movie.infoLoaded) {
    mvMenu.dataset.kind = kind;
    mvMenu.innerHTML = '<button class="mv-opt" disabled>Yükleniyor…</button>';
    mvMenu.classList.add('open');
    showMovieControls();
    await ensureMovieInfo();
    if (mvMenu.dataset.kind !== kind) return;
    updateMovieUi();
  }
  mvMenu.dataset.kind = kind;
  mvMenu.innerHTML = '';
  const add = (text, on, fn, parent) => {
    const b = document.createElement('button');
    b.className = 'mv-opt' + (on ? ' on' : '');
    b.textContent = (on ? '✓ ' : '') + text;
    if (fn) b.onclick = ev => { ev.stopPropagation(); fn(); }; else b.disabled = true;
    (parent || mvMenu).appendChild(b);
    return b;
  };
  const info = movie.info;
  if (kind === 'audio') {
    const nt = MV().audioTracks;
    if ((!info || !info.audio.length) && nt && nt.length > 1) {
      for (let i = 0; i < nt.length; i++) {
        const t = nt[i];
        add(langName(t.language) || t.label || 'Ses ' + (i + 1), t.enabled, () => {
          hideMovieMenu();
          for (let j = 0; j < nt.length; j++) nt[j].enabled = j === i;
        });
      }
    } else if (!info || !info.audio.length) add('Ses bilgisi alınamadı', false, null);
    else {
      info.audio.forEach(a => add(audioLabel(a), a.n === movie.audio, () => { hideMovieMenu(); selectAudio(a.n); }));
      if (info.audio.length === 1) add('Bu filmde tek ses dili var', false, null);
    }
  } else {
    add('Kapalı', !movie.sub, () => { hideMovieMenu(); selectSub(null); });
    (info ? info.subs : []).forEach(x => add(subLabel(x) + (x.text ? '' : ' (resim altyazı, desteklenmiyor)'),
      !!movie.sub && movie.sub.kind === (x.ext ? 'ext' : 'stream') && movie.sub.n === x.n,
      x.text ? () => { hideMovieMenu(); selectSub({ kind: x.ext ? 'ext' : 'stream', n: x.n }); } : null));
    if (info && !info.subs.length) add('Dosyada altyazı yok', false, null);
    add('📂 Dosyadan yükle (.srt / .vtt)…', !!movie.sub && movie.sub.kind === 'file',
      () => { hideMovieMenu(); document.getElementById('mv-sub-file').click(); });
    if (movie.sub) {
      const row = document.createElement('div');
      row.className = 'mv-delay';
      const lbl = document.createElement('span');
      lbl.textContent = 'Kaydır: ' + (movie.delay > 0 ? '+' : '') + movie.delay.toFixed(1) + ' sn';
      const shift = d => { movie.delay = Math.round((movie.delay + d) * 10) / 10; renderCues(); openMovieMenu('sub', true); };
      add('−0,5', false, () => shift(-0.5), row);
      row.appendChild(lbl);
      add('+0,5', false, () => shift(0.5), row);
      mvMenu.appendChild(row);
    }
  }
  mvMenu.classList.add('open');
  showMovieControls();
}

document.getElementById('mv-play').addEventListener('click', () => {
  if (MV().paused) MV().play().catch(() => {}); else MV().pause();
  showMovieControls();
});
document.getElementById('mv-back').addEventListener('click', () => movieSeekBy(-10));
document.getElementById('mv-fwd').addEventListener('click', () => movieSeekBy(30));
document.getElementById('mv-audio-btn').addEventListener('click', e => { e.stopPropagation(); openMovieMenu('audio'); });
document.getElementById('mv-sub-btn').addEventListener('click', e => { e.stopPropagation(); openMovieMenu('sub'); });
document.getElementById('mv-list').addEventListener('click', () => { hideMovieMenu(); listCtl[mvCtx().name].show(); });
const pipBtn = document.getElementById('mv-pip');
if (document.pictureInPictureEnabled || (iptvVideo.webkitSupportsPresentationMode && iptvVideo.webkitSupportsPresentationMode('picture-in-picture'))) {
  pipBtn.style.display = '';
  pipBtn.addEventListener('click', () => {
    if (MV().webkitSetPresentationMode) {
      MV().webkitSetPresentationMode(MV().webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
    } else if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else MV().requestPictureInPicture().catch(() => {});
  });
}
mvSeek.addEventListener('input', () => {
  mvDragging = true;
  document.getElementById('mv-cur').textContent = fmtTime(mvSeek.value / 1000 * movieDuration());
  showMovieControls();
});
mvSeek.addEventListener('change', () => {
  mvDragging = false;
  movieSeek(mvSeek.value / 1000 * movieDuration());
});
mvControls.addEventListener('pointerdown', () => showMovieControls());
[iptvCtx, mpCtx].forEach(c => {
  c.panel.addEventListener('pointerdown', e => {
    if (!movie.active || movie.ctx !== c || e.target.closest('.mv-controls') || e.target.closest('.fullscreen-btn')) return;
    if (mvControls.classList.contains('show') && e.pointerType !== 'mouse') { mvControls.classList.remove('show'); hideMovieMenu(); }
    else showMovieControls();
  });
  c.panel.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && movie.ctx === c) showMovieControls(); });
});
document.addEventListener('keydown', e => {
  if (!movie.active || /input|select|textarea/i.test((e.target && e.target.tagName) || '')) return;
  if (!document.getElementById(mvCtx().name).classList.contains('active')) return;
  if (e.key === ' ') { e.preventDefault(); document.getElementById('mv-play').click(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); movieSeekBy(-10); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); movieSeekBy(30); }
});

function saveMovieResume(done) {
  if (!movie.active || !movie.url || movie.pendingAt != null) return;
  const position = movieNow(), duration = movieDuration();
  appState.resumeMovies = appState.resumeMovies || {};
  if (done) delete appState.resumeMovies[movie.url];
  else appState.resumeMovies[movie.url] = { position, duration, t: Date.now() };
  saveStateField('/api/state/resume-movie', { url: movie.url, position, duration, label: movie.label, done: !!done });
}
let mvUiAt = 0;
[iptvCtx, mpCtx].forEach(c => {
  const v = c.video;
  const mine = () => movie.active && movie.ctx === c;
  v.addEventListener('timeupdate', () => {
    if (!mine()) return;
    const now = Date.now();
    if (now - mvUiAt > 250) { mvUiAt = now; updateMovieUi(); updatePositionState(); }
    if (!v.paused && now - movie.lastSave > 10000) { movie.lastSave = now; saveMovieResume(false); }
  });
  ['play', 'playing', 'pause', 'waiting'].forEach(ev => v.addEventListener(ev, () => {
    if (!mine()) return;
    updateMovieUi();
    if (ev === 'pause' && !v.dataset.bg) { showMovieControls(); saveMovieResume(false); }
  }));
  v.addEventListener('playing', () => {
    if (!mine() || movie.mode !== 'session' || movie.absClock || movie.offset < 20) return;
    if (v.currentTime > movie.offset - 10) { movie.absClock = true; dbg('akış saati filmin gerçek saati'); renderCues(); }
  });
  v.addEventListener('ended', () => { if (mine()) { saveMovieResume(true); updateMovieUi(); showMovieControls(); } });
  // Doğrudan açılamayan dosya: sunucu akışına geç
  v.addEventListener('error', () => {
    if (!mine() || movie.mode !== 'direct' || !v.getAttribute('src')) return;
    if (!movie.hlsProxy && !movie.local && typeof Hls !== 'undefined' && Hls.isSupported() && v.error && v.error.code === 4) {
      dbg('film doğrudan açılamadı (biçim), akış olarak deneniyor');
      return movieHlsProxy(movieNow());
    }
    dbg('film doğrudan açılamadı, sunucu akışına geçiliyor');
    movieSession(movieNow());
  });
});
// ===================== Kilit ekranı / arka planda ses (iPhone) =====================
// iPhone ekran kilitlenince <video>'yu durduruyor ama <audio> çalmaya devam edebiliyor.
// Sayfa arka plana geçerken aynı yayın aynı saniyeden gizli bir <audio>'ya devredilir,
// geri gelince video kaldığı yerden devam eder. Kilit ekranında oynat/durdur ve sarma çalışır.
const bgAudio = document.getElementById('bg-audio');
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let bg = null;
let bgPrimed = false;
const lastPauseAt = new WeakMap();
function allVideos() { return [iptvVideo, document.getElementById('mp-video')]; }
allVideos().forEach(v => v.addEventListener('pause', () => lastPauseAt.set(v, Date.now())));
function hlsFor(v) { return v === iptvVideo ? hls : (typeof mpHls !== 'undefined' ? mpHls : null); }
function activeVideo() {
  return document.getElementById('mediaplayer').classList.contains('active') ? document.getElementById('mp-video') : iptvVideo;
}
function silentWavUrl() {
  const n = 1600, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
// iPhone sesi ancak dokunuşla başlatılmış bir öğede kendiliğinden çalar: ilk dokunuşta sessizce "aç"
function primeBgAudio() {
  if (bgPrimed || !isIOS || bg) return;
  bgPrimed = true;
  const playing = allVideos().filter(v => !v.paused);
  bgAudio.src = silentWavUrl();
  const p = bgAudio.play();
  if (p && p.then) p.then(() => {
    bgAudio.pause();
    playing.forEach(v => { if (v.paused) v.play().catch(() => {}); });
  }).catch(() => { bgPrimed = false; });
}
document.addEventListener('touchend', primeBgAudio, { capture: true, passive: true });
document.addEventListener('click', primeBgAudio, { capture: true });

function bgHandoff() {
  if (!isIOS || bg || !bgPrimed) return;
  const now = Date.now();
  const v = allVideos().find(x => x.offsetParent !== null && !x.dataset.bg &&
    (!x.paused || now - (lastPauseAt.get(x) || 0) < 1500) && (x.currentSrc || hlsFor(x)));
  if (!v) return;
  const h = hlsFor(v);
  const src = h && h.url ? new URL(h.url, location.href).href : v.currentSrc;
  if (!src || src.startsWith('blob:')) return;
  const live = v === iptvVideo && !(movie.active && movie.ctx === iptvCtx);
  const t = v.currentTime;
  bg = { video: v, src, live, h: h && h.url ? h : null, audioOnly: false };
  // Canlı kanal: görüntüyü boşuna indirme, sunucudan yalnızca sesi al (pil + mobil veri tasarrufu)
  if (live && serverHasFfmpeg) {
    const u = new URL(src, location.href);
    const rel = u.origin === location.origin ? u.pathname + u.search : u.href;
    bg.audioOnly = true;
    bgAudio.src = liveUrl('/api/live-audio?src=' + encodeURIComponent(rel));
  } else bgAudio.src = src;
  if (!live && t > 0) bgAudio.addEventListener('loadedmetadata', () => { try { bgAudio.currentTime = t; } catch {} }, { once: true });
  const p = bgAudio.play();
  if (p && p.catch) p.catch(e => dbg('arka plan sesi başlamadı: ' + (e && e.message)));
  // Videoyu bırak (sağlayıcı çoğu zaman tek bağlantıya izin veriyor)
  v.dataset.bg = '1';
  if (bg.h) { try { bg.h.stopLoad(); bg.h.detachMedia(); } catch {} }
  else { v.pause(); v.removeAttribute('src'); v.load(); }
  dbg('arka plan: ses devralındı');
}
function bgRestore() {
  if (!bg) return;
  const { video: v, src, live, h } = bg;
  bg = null;
  const wasPlaying = !bgAudio.paused;
  const t = bgAudio.currentTime;
  bgAudio.pause(); bgAudio.removeAttribute('src'); bgAudio.load();
  delete v.dataset.bg;
  if (h) { try { h.attachMedia(v); h.startLoad(-1); } catch {} }
  else {
    v.src = src;
    if (!live && t > 0) v.addEventListener('loadedmetadata', () => { try { v.currentTime = t; } catch {} }, { once: true });
  }
  if (wasPlaying) v.play().catch(() => {});
  else if (movie.active && v === MV()) showMovieControls();
  dbg('arka plan: görüntüye dönüldü');
}
function bgStop() {
  if (!bg) return;
  delete bg.video.dataset.bg;
  bg = null;
  bgAudio.pause(); bgAudio.removeAttribute('src'); bgAudio.load();
}
bgAudio.addEventListener('error', () => {
  if (!bg || !bg.audioOnly) return;
  dbg('arka plan: yalnızca ses açılamadı, tam yayına dönülüyor');
  bg.audioOnly = false;
  bgAudio.src = bg.src;
  bgAudio.play().catch(() => {});
});
document.addEventListener('visibilitychange', () => { if (document.hidden) bgHandoff(); else bgRestore(); });

// Kilit ekranı / Denetim Merkezi: başlık, oynat/durdur, sarma
function nowTarget() { return bg ? bgAudio : activeVideo(); }
function updateMetadata(title) {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: title || 'Tesla Player', artist: 'Tesla Player',
      artwork: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] });
  } catch {}
}
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  try {
    const useMovie = movie.active && (bg ? bg.video === MV() : activeVideo() === MV());
    if (useMovie) {
      const dur = movieDuration();
      const pos = bg ? movieBase() + bgAudio.currentTime : movieNow();
      if (dur) navigator.mediaSession.setPositionState({ duration: dur, position: Math.max(0, Math.min(pos, dur)), playbackRate: 1 });
    } else {
      const v = nowTarget();
      if (isFinite(v.duration) && v.duration > 0) navigator.mediaSession.setPositionState({ duration: v.duration, position: Math.min(v.currentTime, v.duration), playbackRate: 1 });
      else navigator.mediaSession.setPositionState();
    }
  } catch {}
}
allVideos().forEach(v => v.addEventListener('playing', () => { updateMetadata(v.dataset.title); updatePositionState(); }));
bgAudio.addEventListener('playing', () => { if (bg) updateMetadata(bg.video.dataset.title); updatePositionState(); });
let bgPsAt = 0;
bgAudio.addEventListener('timeupdate', () => {
  if (!bg) return;
  const now = Date.now();
  if (now - bgPsAt > 5000) { bgPsAt = now; updatePositionState(); }
});
function seekAnyBy(d) {
  if (bg) { try { bgAudio.currentTime = Math.max(0, bgAudio.currentTime + d); } catch {} return; }
  if (movie.active && activeVideo() === MV()) return movieSeekBy(d);
  const v = activeVideo();
  if (isFinite(v.duration)) v.currentTime = Math.max(0, v.currentTime + d);
}
function seekAnyTo(t) {
  if (bg) {
    const rel = movie.active && bg.video === MV() ? t - movieBase() : t;
    try { bgAudio.currentTime = Math.max(0, rel); } catch {}
    return;
  }
  if (movie.active && activeVideo() === MV()) return movieSeek(t);
  const v = activeVideo();
  if (isFinite(v.duration)) v.currentTime = t;
}
if ('mediaSession' in navigator) {
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch {} };
  set('play', () => { nowTarget().play().catch(() => {}); });
  set('pause', () => nowTarget().pause());
  set('seekbackward', d => seekAnyBy(-((d && d.seekOffset) || 10)));
  set('seekforward', d => seekAnyBy((d && d.seekOffset) || 30));
  set('seekto', d => { if (d && d.seekTime != null) seekAnyTo(d.seekTime); });
}

// ===================== TV (Mi Box / Google TV): kumanda ile kullanım =====================
// Yön tuşları: gezinme · OK: seç · Geri: geri / tam ekrandan çık
// Film: OK = durdur/oynat, ◀ ▶ = 10 sn geri / 30 sn ileri · Canlı TV (tam ekran): ▲ ▼ = önceki/sonraki kanal, OK/◀ = liste
const isTV = currentPlatform === 'tv';
// Android, boş videoda büyük bir "oynat" resmi gösteriyor: siyah kalsın
const BLANK_POSTER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
['iptv-video', 'mp-video'].forEach(id => { const v = document.getElementById(id); if (v) v.setAttribute('poster', BLANK_POSTER); });
const TV_SEL = 'button, input, select, .channel-item, .xt-item, .mp-item, .mu-item, .player-panel, .mp-player, #jellyfin-frame';
let tvWantFs = 0;
function tvVisible(el) {
  if (el.disabled) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  if (r.right <= 0 || r.left >= window.innerWidth) return false;
  if (el.closest('.mv-controls') && !mvControls.classList.contains('show')) return false;
  if (el.closest('.mv-menu') && !mvMenu.classList.contains('open')) return false;
  const st = getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none' && st.pointerEvents !== 'none';
}
function tvFocus(el) {
  if (!el) return;
  if (!/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(el.tagName) && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
// Odak kaybolduysa (liste yeniden çizildi) listedeki mantıklı bir öğeye dön
function tvListTarget(panel) {
  if (!panel) return null;
  const items = [...panel.querySelectorAll('.channel-item, .xt-item, .mp-item')].filter(tvVisible);
  return items.find(i => i.classList.contains('playing')) || items.find(i => !/^⬅/.test(i.textContent.trim())) || items[0] || null;
}
let tvLastPanel = null;
function tvRecover() {
  const sp = tvLastPanel && document.body.contains(tvLastPanel) && tvVisible(tvLastPanel) ? tvLastPanel : tvSidePanel();
  const t = tvListTarget(sp);
  if (t) { tvFocus(t); return true; }
  return false;
}
function tvMove(dir) {
  const cur = document.activeElement && document.activeElement !== document.body && document.body.contains(document.activeElement) ? document.activeElement : null;
  const scope = tvPopup ? tvPopup.box : document;
  const all = [...scope.querySelectorAll(TV_SEL)].filter(el => el !== cur && tvVisible(el));
  if (!cur || !tvVisible(cur)) { if (!tvRecover()) tvFocus(document.querySelector('.tab-btn.active') || all[0]); return; }
  const a = cur.getBoundingClientRect();
  const acx = a.left + a.width / 2, acy = a.top + a.height / 2;
  let best = null, bestScore = Infinity;
  for (const el of all) {
    if (el.contains(cur) || cur.contains(el)) continue;
    const b = el.getBoundingClientRect();
    const bcx = b.left + b.width / 2, bcy = b.top + b.height / 2;
    let main, cross, overlap;
    if (dir === 'down') { if (b.top < a.bottom - 4) continue; main = b.top - a.bottom; cross = Math.abs(bcx - acx); overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left); }
    else if (dir === 'up') { if (b.bottom > a.top + 4) continue; main = a.top - b.bottom; cross = Math.abs(bcx - acx); overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left); }
    else if (dir === 'right') { if (b.left < a.right - 4) continue; main = b.left - a.right; cross = Math.abs(bcy - acy); overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); }
    else { if (b.right > a.left + 4) continue; main = a.left - b.right; cross = Math.abs(bcy - acy); overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); }
    const score = Math.max(0, main) + cross * (overlap > 0 ? 0.2 : 2);
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) tvFocus(best);
}
function tvActiveTab() { return document.querySelector('.tab-content.active'); }
function tvPanel() { const t = tvActiveTab(); return t && t.querySelector('.player-panel, .mp-player'); }
function tvSidePanel() { const t = tvActiveTab(); return t && t.querySelector('.side-panel, .mp-browser'); }
function tvMovieHere() { return movie.active && movie.ctx && movie.ctx.panel === tvPanel(); }
function tvTogglePlay() {
  const v = tvMovieHere() ? MV() : activeVideo();
  if (v.paused) v.play().catch(() => {}); else v.pause();
  if (tvMovieHere()) showMovieControls();
}
function tvEnterFs() {
  document.body.classList.add('pseudo-fs');
  const sp = tvSidePanel();
  if (sp) sp.classList.remove('open');
  tvFocus(tvPanel());
  if (tvMovieHere()) showMovieControls();
}
function tvOpenList() {
  const sp = tvSidePanel();
  if (!sp) return;
  sp.classList.add('open');
  const name = tvActiveTab().id;
  if (listCtl[name]) listCtl[name].show();
  setTimeout(() => tvFocus(sp.querySelector('.playing') || [...sp.querySelectorAll(TV_SEL)].find(tvVisible)), 50);
}
// Canlı TV'de kanal değiştir (listede çalan kanalın önceki/sonraki kardeşi)
function tvZap(step) {
  if (zapStep(step)) tvWantFs = Date.now();
}
function tvActivate(el) {
  if (!el) return;
  if (el.matches('.player-panel, .mp-player')) { tvEnterFs(); return; }
  if (el.matches('.channel-item, .xt-item, .mp-item')) tvWantFs = Date.now();
  tvLastPanel = el.closest('.side-panel, .mp-browser');
  el.click();
  // Tıklanan öğe listeyle birlikte silindiyse (yeni liste açıldı) odağı yeni listeye taşı
  [80, 400, 1200, 2500].forEach(ms => setTimeout(() => {
    const a = document.activeElement;
    if (!a || a === document.body || !document.body.contains(a)) tvRecover();
  }, ms));
}
// Açılır kutular (M3U listesi, Xtream hesabı) kumandayla açılmıyor: yerine seçim penceresi
let tvPopup = null;
function tvSelectPopup(sel) {
  tvClosePopup();
  const box = document.createElement('div');
  box.className = 'tv-popup';
  const inner = document.createElement('div');
  inner.className = 'tv-popup-box';
  box.appendChild(inner);
  let current = null;
  [...sel.options].forEach(o => {
    const b = document.createElement('button');
    b.className = 'tv-popup-opt' + (o.selected ? ' on' : '');
    b.textContent = (o.selected ? '✓ ' : '') + o.textContent;
    b.disabled = o.disabled;
    b.onclick = () => {
      tvClosePopup();
      if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      tvFocus(sel);
    };
    if (o.selected) current = b;
    inner.appendChild(b);
  });
  document.body.appendChild(box);
  tvPopup = { box, sel };
  tvFocus(current || inner.querySelector('button'));
}
function tvClosePopup() { if (tvPopup) { tvPopup.box.remove(); tvPopup = null; } }

// Geri tuşu. true: uygulama içinde bir şey yapıldı; false: TV uygulaması kapanabilir
function tvBack() {
  // Jellyfin açıkken: önce Jellyfin'in içinde geri git; ana sayfasındaysa sekmelere çık
  const jf = document.getElementById('jellyfin-frame');
  if (document.activeElement === jf && tvActiveTab().id === 'jellyfin') {
    try {
      const hash = String(jf.contentWindow.location.hash || '');
      if (hash && !/home|login|selectserver|startup/i.test(hash)) { jf.contentWindow.history.back(); return true; }
    } catch {}
    tvFocus(document.querySelector('.tab-btn.active'));
    return true;
  }
  if (tvPopup) { const s = tvPopup.sel; tvClosePopup(); tvFocus(s); return true; }
  if (mvMenu.classList.contains('open')) { hideMovieMenu(); tvFocus(document.getElementById('mv-sub-btn')); return true; }
  const fs = document.body.classList.contains('fs-on');
  const sp = tvSidePanel();
  if (fs) {
    if (sp && sp.classList.contains('open')) { sp.classList.remove('open'); tvFocus(tvPanel()); return true; }
    if (tvMovieHere() && mvControls.classList.contains('show')) { mvControls.classList.remove('show'); tvFocus(tvPanel()); return true; }
    document.body.classList.remove('pseudo-fs');
    setTimeout(() => tvFocus((sp && sp.querySelector('.playing')) || tvPanel()), 50);
    return true;
  }
  const ae = document.activeElement;
  if (sp && ae && sp.contains(ae)) {
    const bc = sp.querySelector('#xt-breadcrumb');
    const backItem = [...sp.querySelectorAll('.channel-item')].find(c => /^⬅/.test(c.textContent.trim()) && tvVisible(c));
    if (bc && bc.textContent.trim().startsWith('⬅') && tvVisible(bc)) { bc.click(); setTimeout(() => tvMove('down'), 300); return true; }
    if (backItem) { backItem.click(); setTimeout(() => tvFocus([...sp.querySelectorAll('.channel-item, .mp-item, .xt-item')].find(tvVisible)), 300); return true; }
  }
  const tab = document.querySelector('.tab-btn.active');
  if (ae !== tab) { tvFocus(tab); return true; }
  return false;
}
window.tvBack = tvBack;
function tvKey(e) {
  const k = e.key;
  const ae = document.activeElement;
  const typing = ae && ((ae.tagName === 'INPUT' && ae.type !== 'range' && ae.type !== 'file') || ae.tagName === 'TEXTAREA');
  if (k === 'MediaPlayPause' || k === 'MediaPlay' || k === 'MediaPause') { e.preventDefault(); tvTogglePlay(); return; }
  if (k === 'MediaFastForward' && tvMovieHere()) { e.preventDefault(); movieSeekBy(30); return; }
  if (k === 'MediaRewind' && tvMovieHere()) { e.preventDefault(); movieSeekBy(-10); return; }
  if (k === 'ChannelUp' || k === 'ChannelDown' || k === 'MediaTrackNext' || k === 'MediaTrackPrevious') {
    e.preventDefault(); tvZap(k === 'ChannelUp' || k === 'MediaTrackNext' ? 1 : -1); return;
  }
  if ((k === 'GoBack' || k === 'BrowserBack' || (k === 'Backspace' && !typing)) && !window.TPTV) { if (tvBack()) e.preventDefault(); return; }
  if (typing && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Enter')) return;
  const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[k];
  const isOk = k === 'Enter' || k === ' ';
  if (!dir && !isOk) return;
  // Tam ekran video (liste kapalı, odak kontrollerde değil)
  const fs = document.body.classList.contains('fs-on');
  const sp = tvSidePanel();
  const inControls = ae && ae.closest && ae.closest('.mv-controls') && mvControls.classList.contains('show');
  if (fs && !(sp && sp.classList.contains('open')) && !inControls) {
    e.preventDefault();
    if (tvMovieHere()) {
      if (isOk) { tvTogglePlay(); return; }
      if (dir === 'left') return movieSeekBy(-10);
      if (dir === 'right') return movieSeekBy(30);
      showMovieControls();
      tvFocus(document.getElementById('mv-play'));
      return;
    }
    // ▲ = sonraki kanal (listede aşağı), ▼ = önceki kanal
    if (dir === 'up') return tvZap(1);
    if (dir === 'down') return tvZap(-1);
    if (isOk || dir === 'left') return tvOpenList();
    return;
  }
  if (inControls) showMovieControls();
  if (dir) {
    e.preventDefault();
    if (ae && ae.type === 'range' && (dir === 'left' || dir === 'right')) { movieSeekBy(dir === 'left' ? -10 : 30); return; }
    tvMove(dir);
    return;
  }
  if (isOk && ae && ae.tagName === 'SELECT') { e.preventDefault(); tvSelectPopup(ae); return; }
  if (isOk && ae && ae !== document.body && !/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(ae.tagName)) { e.preventDefault(); tvActivate(ae); }
  else if (isOk && ae && ae.tagName === 'BUTTON') { e.preventDefault(); ae.click(); }
}
// TV: sayfa 1280×720 mantıksal ekrana göre çizilir, ekranın gerçek boyuna ölçeklenir (her TV'de aynı oran).
// Jellyfin kendi ölçeklemesini yapıyor (fitJellyfinForTv), ona dokunulmaz.
function tvFit() {
  const z = Math.max(0.5, Math.min(2, window.innerWidth / 1280));
  document.querySelectorAll('.tab-bar, .tab-content:not(#jellyfin)').forEach(el => { el.style.zoom = z; });
  dbg(`TV ekran ${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio} ölçek=${z.toFixed(2)}`);
}
if (isTV) {
  document.body.classList.add('platform-tv', 'platform-tesla');
  tvFit();
  window.addEventListener('resize', tvFit);
  allVideos().forEach(v => { v.controls = false; v.addEventListener('playing', () => {
    // Listeden bir şey seçilip oynamaya başlayınca tam ekrana geç
    if (tvWantFs && Date.now() - tvWantFs < 20000 && v.closest('.tab-content.active')) { tvWantFs = 0; tvEnterFs(); }
  }); });
  document.addEventListener('keydown', tvKey, true);
  // Sayfa kaymasın: sekmeler hep görünsün
  window.addEventListener('scroll', () => { if (window.scrollY || window.scrollX) window.scrollTo(0, 0); });
  // TV uygulamasının kendi ayarları (sunucu adresi, güncelleme)
  if (window.TPTV && window.TPTV.openSettings) {
    const b = document.createElement('button');
    b.className = 'tab-btn tv-settings';
    b.textContent = '⚙';
    b.title = 'TV uygulaması ayarları';
    b.onclick = () => window.TPTV.openSettings();
    document.querySelector('.tab-bar').appendChild(b);
  }
  setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) tvFocus(document.querySelector('.tab-btn.active')); }, 800);
}

// ===================== Jellyfin =====================
// Jellyfin uygulamanın kendi adresinden açılır (/web/...): Jellyfin'in kendi girişi ("Beni Hatırla")
// böylece tarayıcıda kalıcı olur, her açılışta tekrar sorulmaz.
// TV: Jellyfin'in TV görünümü 1920 genişliğe göre; Mi Box tarayıcısı ekranı 960 genişlikte bildiriyor
// ve her şey iki kat büyük çıkıyordu. Jellyfin'i geniş ekran gibi çizip küçült.
function fitJellyfinForTv() {
  if (currentPlatform !== 'tv') return;
  const frame = document.getElementById('jellyfin-frame');
  const k = Math.min(1, window.innerWidth / 1600);
  frame.style.width = (100 / k) + '%';
  frame.style.height = (100 / k) + '%';
  frame.style.transform = `scale(${k})`;
  frame.style.transformOrigin = '0 0';
  frame.style.flex = '0 0 auto';
  frame.style.maxWidth = 'none';
}
window.addEventListener('resize', fitJellyfinForTv);
let fxJellyfinUrl = '';
function setupJellyfin(cfg) {
  if (cfg.jellyfinUrl && /^https?:/i.test(cfg.jellyfinUrl)) fxJellyfinUrl = cfg.jellyfinUrl;
  const frame = document.getElementById('jellyfin-frame');
  fitJellyfinForTv();
  if (cfg.jellyfinProxy) frame.src = '/web/index.html';
  else if (cfg.jellyfinUrl) frame.src = cfg.jellyfinUrl;
}

// ===== Müzik: seçilen klasörlerdeki şarkılar, çalma listeleri, çevrimdışı çalma =====
const mu = {
  lib: null,            // { dirs, tracks:[[dirIdx, ad]], covers, playlists }
  view: 'folders',      // folders | playlists | all
  folder: '',           // Klasörler görünümünde açık klasör ('' = seçilen kökler)
  playlist: -1,         // Listeler görünümünde açık liste
  search: '',
  queue: [],            // çalma sırası (şarkı numaraları)
  order: [],            // karıştırılmışsa sıra
  pos: -1,              // order içindeki konum
  ctx: null,            // { type, key } hangi listeden çalınıyor
  shuffle: false,
  repeat: 'all',        // off | all | one
  lastSave: 0,
  allLimit: 300,
  pendingResume: null,
  pendingOpen: null      // Dosyalar sayfasından "Oynat" ile gelen şarkı yolu
};
const muAudio = document.getElementById('mu-audio');
const $mu = id => document.getElementById(id);

function muPath(i) { const t = mu.lib.tracks[i]; return mu.lib.dirs[t[0]] + '/' + t[1]; }
function muTitle(i) { return mu.lib.tracks[i][1].replace(/\.[^.]+$/, '').replace(/^\d{1,3}[\s._-]+/, ''); }
function muDir(i) { return mu.lib.dirs[mu.lib.tracks[i][0]]; }
function muDirLabel(d) { return d.split('/').slice(-2).join(' / '); }
// Kapak adayları sırayla: şarkının kendi gömülü kapağı, klasördeki cover.jpg/folder.jpg
function muCovers(i) {
  const d = mu.lib.tracks[i][0];
  const c = mu.lib.covers[d];
  const out = ['/api/music/art?path=' + encodeURIComponent(muPath(i))];
  if (c) out.push('/stream?path=' + encodeURIComponent(mu.lib.dirs[d] + '/' + c));
  return out;
}
function muCover(i) { return muCovers(i)[0]; }
function muFmt(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), x = Math.floor(s % 60);
  return m + ':' + String(x).padStart(2, '0');
}
function muEsc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
function muCmp(a, b) { return a.localeCompare(b, 'tr', { numeric: true, sensitivity: 'base' }); }

// Listede küçük kapak: adaylar sırayla denenir, hiçbiri yoksa simge kalır.
// Resim hemen sayfaya eklenir: sayfada olmayan "lazy" resmi tarayıcı hiç yüklemiyor.
function muThumb(btn, cands) {
  const ic = btn.querySelector('.mu-ic');
  if (!ic || !cands.length) return btn;
  ic.classList.add('mu-th');
  const img = document.createElement('img');
  img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
  let k = 0;
  img.onload = () => ic.classList.add('has-img');
  img.onerror = () => { k++; if (k < cands.length) img.src = cands[k]; else img.remove(); };
  img.src = cands[0];
  ic.appendChild(img);
  return btn;
}
// Şarkı: klasördeki cover.jpg (bütün albüm için tek resim, hızlı), yoksa şarkının gömülü kapağı
function muThumbCands(i) {
  const c = mu.lib.covers[mu.lib.tracks[i][0]];
  const art = '/api/music/art?path=' + encodeURIComponent(muPath(i));
  return c ? ['/stream?path=' + encodeURIComponent(mu.lib.dirs[mu.lib.tracks[i][0]] + '/' + c), art] : [art];
}
// Klasör: kendi cover.jpg'si, yoksa içindeki ilk kapaklı şarkı
function muFolderCands(f) {
  const L = mu.lib;
  const di = L.dirs.indexOf(f);
  if (di >= 0 && L.covers[di]) return ['/stream?path=' + encodeURIComponent(f + '/' + L.covers[di])];
  if (di >= 0) return ['/api/music/art?dir=' + encodeURIComponent(f)];
  // Alt klasörleri olan klasör: ilk alt klasörün kapağı
  const sub = L.dirs.findIndex(d => d.startsWith(f + '/'));
  if (sub < 0) return [];
  return L.covers[sub] ? ['/stream?path=' + encodeURIComponent(L.dirs[sub] + '/' + L.covers[sub])] : ['/api/music/art?dir=' + encodeURIComponent(L.dirs[sub])];
}
function muItem(icon, text, meta, onClick, cls) {
  const b = document.createElement('button');
  b.className = 'mu-item' + (cls ? ' ' + cls : '');
  b.innerHTML = `<span class="mu-ic">${icon}</span><span class="mu-tx">${muEsc(text)}</span>` + (meta ? `<span class="mu-meta">${muEsc(meta)}</span>` : '');
  b.addEventListener('click', onClick);
  return b;
}

async function muLoadLibrary() {
  try {
    mu.lib = await fetch('/api/music/library').then(r => r.json());
  } catch { mu.lib = null; }
  if (mu.lib && mu.lib.scanning) setTimeout(muLoadLibrary, 2500);
  muRender();
  if (mu.pendingResume && mu.lib && mu.lib.tracks.length) muApplyResume();
  if (mu.pendingOpen && mu.lib && !mu.lib.scanning) muOpenPath(mu.pendingOpen);
}

// Dosyalar sayfasından açılan şarkı: Müzik'te, bulunduğu klasörün şarkılarıyla birlikte çal.
// Kütüphanede yoksa (Müzik ayarlarında seçilmemiş klasör) Media Player'da çalınır.
function muOpenPath(p) {
  mu.pendingOpen = null;
  const L = mu.lib;
  const idx = L ? L.tracks.findIndex((t, i) => muPath(i) === p) : -1;
  if (idx < 0) {
    const mpBtn = document.querySelector('.tab-btn[data-tab="mediaplayer"]');
    if (mpBtn) mpBtn.click();
    playAudio(p);
    return;
  }
  const dir = muDir(idx);
  const ids = [];
  L.tracks.forEach((t, i) => { if (L.dirs[t[0]] === dir) ids.push(i); });
  ids.sort((a, b) => muCmp(L.tracks[a][1], L.tracks[b][1]));
  mu.folder = dir;
  muPlayList(ids, ids.indexOf(idx), { type: 'folder', key: dir }, false);
  muRender();
}

// Klasörde (alt klasörler dahil) olan şarkılar
function muTracksUnder(folder) {
  const out = [];
  const pre = folder + '/';
  mu.lib.tracks.forEach((t, i) => { const d = mu.lib.dirs[t[0]]; if (d === folder || d.startsWith(pre)) out.push(i); });
  return out.sort((a, b) => muCmp(muPath(a), muPath(b)));
}

function muRender() {
  const list = $mu('mu-list');
  const crumb = $mu('mu-crumb');
  list.innerHTML = '';
  document.querySelectorAll('.mu-view').forEach(b => b.classList.toggle('active', b.dataset.view === mu.view));
  const L = mu.lib;
  if (!L || (!L.folders.length)) {
    crumb.textContent = '';
    list.innerHTML = '<div class="mu-empty">Henüz müzik klasörü seçilmedi.<br>Aşağıdaki <b>⚙ Müzik klasörlerini seç</b> düğmesiyle dahili hafızadan ve SD karttan klasörleri seç.</div>';
    return;
  }
  if (L.scanning) {
    const s = document.createElement('div');
    s.className = 'mu-empty';
    s.textContent = `Taranıyor… ${L.scanning.found} şarkı bulundu`;
    list.appendChild(s);
    if (!L.tracks.length) return;
  }
  if (!L.tracks.length) {
    list.innerHTML = '<div class="mu-empty">Seçilen klasörlerde şarkı bulunamadı (mp3, flac, m4a, ogg, opus, wav).</div>';
    return;
  }
  const q = mu.search.trim().toLocaleLowerCase('tr');
  if (q) {
    crumb.textContent = 'Arama: ' + mu.search;
    const hits = [];
    L.tracks.forEach((t, i) => { if (muPath(i).toLocaleLowerCase('tr').includes(q)) hits.push(i); });
    hits.sort((a, b) => muCmp(muTitle(a), muTitle(b)));
    muTrackList(list, hits, { type: 'search', key: mu.search });
    return;
  }
  if (mu.view === 'folders') return muRenderFolders(list, crumb);
  if (mu.view === 'playlists') return muRenderPlaylists(list, crumb);
  crumb.textContent = `Tüm şarkılar (${L.tracks.length})`;
  const all = L.tracks.map((_, i) => i).sort((a, b) => muCmp(muTitle(a), muTitle(b)));
  muTrackList(list, all, { type: 'all', key: '' });
}

function muRenderFolders(list, crumb) {
  const L = mu.lib;
  if (!mu.folder) {
    crumb.textContent = 'Seçilen klasörler';
    L.folders.forEach(f => {
      const n = muTracksUnder(f).length;
      list.appendChild(muThumb(muItem('📁', f.split('/').pop() || f, n + ' şarkı', () => { mu.folder = f; muRender(); }), muFolderCands(f)));
    });
    return;
  }
  crumb.textContent = '/ ' + mu.folder;
  const parent = L.folders.includes(mu.folder) ? '' : mu.folder.split('/').slice(0, -1).join('/');
  list.appendChild(muItem('⬅', '.. (üst klasör)', '', () => { mu.folder = parent; muRender(); }));
  const under = muTracksUnder(mu.folder);
  if (under.length) {
    list.appendChild(muItem('▶', 'Bu klasörü çal', under.length + ' şarkı', () => muPlayList(under, 0, { type: 'folder', key: mu.folder }, false), 'mu-action'));
    list.appendChild(muItem('🔀', 'Karıştırarak çal', '', () => muPlayList(under, 0, { type: 'folder', key: mu.folder }, true), 'mu-action'));
  }
  // Alt klasörler (yalnızca şarkı içerenler)
  const pre = mu.folder + '/';
  const subs = new Map();
  L.dirs.forEach(d => {
    if (!d.startsWith(pre)) return;
    const name = d.slice(pre.length).split('/')[0];
    subs.set(name, (subs.get(name) || 0));
  });
  L.tracks.forEach(t => {
    const d = L.dirs[t[0]];
    if (d.startsWith(pre)) { const name = d.slice(pre.length).split('/')[0]; subs.set(name, subs.get(name) + 1); }
  });
  [...subs.keys()].sort(muCmp).forEach(name => {
    list.appendChild(muThumb(muItem('📁', name, subs.get(name) + ' şarkı', () => { mu.folder = pre + name; muRender(); }), muFolderCands(pre + name)));
  });
  const here = [];
  L.tracks.forEach((t, i) => { if (L.dirs[t[0]] === mu.folder) here.push(i); });
  here.sort((a, b) => muCmp(L.tracks[a][1], L.tracks[b][1]));
  muTrackList(list, here, { type: 'folder', key: mu.folder }, true);
}

function muRenderPlaylists(list, crumb) {
  const L = mu.lib;
  if (mu.playlist < 0 || !L.playlists[mu.playlist]) {
    mu.playlist = -1;
    crumb.textContent = `Çalma listeleri (${L.playlists.length})`;
    if (!L.playlists.length) {
      list.innerHTML = '<div class="mu-empty">Seçilen klasörlerde çalma listesi (.m3u, .m3u8, .pls) bulunamadı.</div>';
      return;
    }
    L.playlists.forEach((p, k) => list.appendChild(muItem('📃', p.name, p.tracks.length + ' şarkı', () => { mu.playlist = k; muRender(); })));
    return;
  }
  const p = L.playlists[mu.playlist];
  crumb.textContent = '📃 ' + p.name;
  list.appendChild(muItem('⬅', 'Listeler', '', () => { mu.playlist = -1; muRender(); }));
  list.appendChild(muItem('▶', 'Listeyi çal', p.tracks.length + ' şarkı', () => muPlayList(p.tracks, 0, { type: 'playlist', key: p.path }, false), 'mu-action'));
  list.appendChild(muItem('🔀', 'Karıştırarak çal', '', () => muPlayList(p.tracks, 0, { type: 'playlist', key: p.path }, true), 'mu-action'));
  muTrackList(list, p.tracks, { type: 'playlist', key: p.path }, true);
}

// Şarkı listesi; çok uzunsa parça parça (Tesla'da binlerce satır yavaşlatıyor)
function muTrackList(list, ids, ctx, keepOrder, limit) {
  limit = limit || mu.allLimit;
  const cur = mu.order.length ? mu.queue[mu.order[mu.pos]] : -1;
  ids.slice(0, limit).forEach((id, k) => {
    const showDir = ctx.type !== 'folder';
    const b = muItem(id === cur ? '🔊' : '🎵', muTitle(id), showDir ? muDirLabel(muDir(id)) : '', () => muPlayList(ids, k, ctx, mu.shuffle), id === cur ? 'playing' : '');
    b.dataset.track = id;
    list.appendChild(muThumb(b, muThumbCands(id)));
  });
  if (ids.length > limit) {
    const more = muItem('⬇', `Daha fazla göster (${ids.length - limit} şarkı daha)`, '', () => {
      more.remove();
      const rest = document.createDocumentFragment();
      const tmp = document.createElement('div');
      muTrackList(tmp, ids.slice(limit), ctx, keepOrder, limit);
      // Tıklanınca doğru konumdan çalsın
      [...tmp.children].forEach(c => {
        if (c.dataset.track != null) {
          const id = Number(c.dataset.track);
          const k = ids.indexOf(id);
          const nb = c.cloneNode(true);
          nb.addEventListener('click', () => muPlayList(ids, k, ctx, mu.shuffle));
          rest.appendChild(nb);
        } else rest.appendChild(c);
      });
      list.appendChild(rest);
    }, 'mu-more');
    list.appendChild(more);
  }
}

// Karıştırma: deste gibi bir kez karıştırılır (turda her şarkı bir kez çalar), sonra aynı klasörden
// (albümden) şarkılar mümkün olduğunca aralıklı dağıtılır. first: ilk çalacak şarkı; avoid: ilk sıraya
// gelmesin (tur yenilenince az önce biten şarkı hemen tekrar çalmasın).
function muShuffleOrder(n, first, avoid) {
  const a = [...Array(n).keys()].filter(i => i !== first);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  const out = first >= 0 ? [first, ...a] : a;
  const dirOf = k => { const id = mu.queue[k]; return mu.lib && mu.lib.tracks[id] ? mu.lib.tracks[id][0] : -1; };
  // Art arda aynı klasör gelirse ileriden farklı klasörlü bir şarkıyla yer değiştir
  for (let i = 1; i < out.length - 1; i++) {
    const prev = dirOf(out[i - 1]);
    if (dirOf(out[i]) !== prev) continue;
    for (let j = i + 1; j < out.length; j++) {
      if (dirOf(out[j]) !== prev) { [out[i], out[j]] = [out[j], out[i]]; break; }
    }
  }
  if (first < 0 && avoid != null && avoid >= 0 && out.length > 1 && out[0] === avoid) {
    const j = 1 + Math.floor(Math.random() * (out.length - 1));
    [out[0], out[j]] = [out[j], out[0]];
  }
  mu.orderDirty = true;
  return out;
}
// Kuyruğun kimliği: kayıtlı karışık sıra ancak aynı şarkı listesine uygulanır
function muQueueSig(ids) {
  let h = 5381;
  for (const id of ids) { const p = muPath(id); for (let i = 0; i < p.length; i++) h = ((h * 33) ^ p.charCodeAt(i)) >>> 0; }
  return ids.length + ':' + h.toString(36);
}

function muPlayList(ids, start, ctx, shuffle) {
  if (!ids.length) return;
  mu.queue = ids.slice();
  mu.ctx = ctx;
  mu.shuffle = !!shuffle;
  mu.order = mu.shuffle ? muShuffleOrder(ids.length, start) : [...ids.keys()];
  mu.pos = mu.shuffle ? 0 : start;
  muStart(0, true);
}

function muCurrent() { return mu.order.length && mu.pos >= 0 ? mu.queue[mu.order[mu.pos]] : -1; }

function muStart(at, play) {
  const id = muCurrent();
  if (id < 0) return;
  muAudio.src = '/stream?path=' + encodeURIComponent(muPath(id));
  if (at > 0) muAudio.addEventListener('loadedmetadata', () => { try { muAudio.currentTime = at; } catch {} }, { once: true });
  if (play) muAudio.play().catch(() => {});
  muShowNow();
  muSave(true);
}

function muShowNow() {
  const id = muCurrent();
  if (id < 0) return;
  $mu('mu-title').textContent = muTitle(id);
  $mu('mu-sub').textContent = muDirLabel(muDir(id));
  const cov = $mu('mu-cover');
  const cands = muCovers(id);
  let url = '';
  // İlk yüklenebilen kapağı göster; hiçbiri yoksa müzik simgesi kalsın
  cov.style.backgroundImage = '';
  cov.classList.remove('has-img');
  const tryNext = k => {
    if (k >= cands.length || muCurrent() !== id) return;
    const img = new Image();
    img.onload = () => {
      if (muCurrent() !== id) return;
      url = cands[k];
      cov.style.backgroundImage = `url("${url}")`;
      cov.classList.add('has-img');
      if ('mediaSession' in navigator && navigator.mediaSession.metadata) {
        try { navigator.mediaSession.metadata.artwork = [{ src: url }]; } catch {}
      }
    };
    img.onerror = () => tryNext(k + 1);
    img.src = cands[k];
  };
  tryNext(0);
  document.querySelectorAll('#mu-list .mu-item[data-track]').forEach(b => {
    const on = Number(b.dataset.track) === id;
    b.classList.toggle('playing', on);
    const ic = b.querySelector('.mu-ic');
    if (ic && ic.firstChild && ic.firstChild.nodeType === 3) ic.firstChild.textContent = on ? '🔊' : '🎵';
  });
  muRenderQueue();
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: muTitle(id), artist: muDir(id).split('/').slice(-2, -1)[0] || '', album: muDir(id).split('/').pop(),
        artwork: url ? [{ src: url }] : []
      });
    } catch {}
  }
}

function muRenderQueue() {
  const q = $mu('mu-queue');
  q.innerHTML = '';
  if (!mu.order.length) return;
  const n = mu.order.length;
  for (let k = 1; k <= Math.min(30, n - 1); k++) {
    let p = mu.pos + k;
    if (p >= n) { if (mu.repeat !== 'all') break; p %= n; }
    const id = mu.queue[mu.order[p]];
    q.appendChild(muThumb(muItem(String(k), muTitle(id), muDirLabel(muDir(id)), () => { mu.pos = p; muStart(0, true); }), muThumbCands(id)));
  }
}

function muNext(auto) {
  if (!mu.order.length) return;
  if (auto && mu.repeat === 'one') { muAudio.currentTime = 0; muAudio.play().catch(() => {}); return; }
  if (mu.pos + 1 < mu.order.length) mu.pos++;
  else if (mu.repeat === 'all' || !auto) {
    mu.pos = 0;
    if (mu.shuffle) mu.order = muShuffleOrder(mu.queue.length, -1, mu.order[mu.order.length - 1]);
  } else { muAudio.pause(); return; }
  muStart(0, true);
}
function muPrev() {
  if (!mu.order.length) return;
  if (muAudio.currentTime > 4) { muAudio.currentTime = 0; return; }
  mu.pos = mu.pos > 0 ? mu.pos - 1 : (mu.repeat === 'all' ? mu.order.length - 1 : 0);
  muStart(0, true);
}

function muSave(force) {
  const id = muCurrent();
  if (id < 0) return;
  const now = Date.now();
  if (!force && now - mu.lastSave < 5000) return;
  mu.lastSave = now;
  const body = { path: muPath(id), position: muAudio.currentTime || 0, ctx: mu.ctx,
    shuffle: mu.shuffle, repeat: mu.repeat, volume: muAudio.volume, pos: mu.pos };
  // Karışık sıra yalnızca değişince gönderilir (binlerce şarkılık liste her 5 sn'de gitmesin)
  if (mu.orderDirty) {
    body.order = mu.shuffle ? mu.order : null;
    body.qsig = mu.shuffle ? muQueueSig(mu.queue) : '';
    mu.orderDirty = false;
  }
  saveStateField('/api/state/music', body);
}

// ===== Oynatıcı simgeleri (SVG, her ekranda keskin) =====
const ICO = (() => {
  const f = d => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">${d}</svg>`;
  const l = d => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const nextP = '<path d="M3.5 6.6v10.8c0 .7.8 1.1 1.3.7l7.2-5.2v4.5c0 .7.8 1.1 1.3.7l7.6-5.4a.9.9 0 0 0 0-1.4l-7.6-5.4c-.5-.4-1.3 0-1.3.7v4.5L4.8 5.9c-.5-.4-1.3 0-1.3.7z"/>';
  const num = (t, x) => `<text x="${x}" y="15.3" font-size="7.2" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none" font-family="-apple-system,Arial,sans-serif">${t}</text>`;
  const star = '<path d="M12 3.2l2.7 5.5 6 .9-4.35 4.25 1 6L12 17l-5.35 2.85 1-6L3.3 9.6l6-.9z"/>';
  return {
    play: f('<path d="M8 5.4v13.2c0 .8.9 1.3 1.6.9l10.3-6.6a1 1 0 0 0 0-1.8L9.6 4.5C8.9 4.1 8 4.6 8 5.4z"/>'),
    pause: f('<rect x="6" y="4.5" width="4.2" height="15" rx="1.3"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.3"/>'),
    stop: f('<rect x="6" y="6" width="12" height="12" rx="2.2"/>'),
    next: f(nextP),
    prev: f(`<g transform="matrix(-1 0 0 1 24 0)">${nextP}</g>`),
    shuffle: l('<path d="M16 4h4v4"/><path d="M4 19 20 4"/><path d="M20 16v4h-4"/><path d="M14.5 14.5 20 20"/><path d="M4 5l5 5"/>'),
    repeat: l('<path d="M17 2.5 20.5 6 17 9.5"/><path d="M3.5 11.5V10a4 4 0 0 1 4-4h13"/><path d="M7 21.5 3.5 18 7 14.5"/><path d="M20.5 12.5V14a4 4 0 0 1-4 4h-13"/>'),
    repeat1: l('<path d="M17 2.5 20.5 6 17 9.5"/><path d="M3.5 11.5V10a4 4 0 0 1 4-4h13"/><path d="M7 21.5 3.5 18 7 14.5"/><path d="M20.5 12.5V14a4 4 0 0 1-4 4h-13"/>' + num('1', 12)),
    back30: l('<path d="M4.2 12a8 8 0 1 0 2.4-5.7"/><path d="M6.6 2.6v3.7H2.9"/>' + num('30', 12.2)),
    fwd30: l('<path d="M19.8 12a8 8 0 1 1-2.4-5.7"/><path d="M17.4 2.6v3.7h3.7"/>' + num('30', 11.8)),
    star: l(star),
    starOn: f(star),
    plus: l('<path d="M12 5v14M5 12h14"/>'),
    minus: l('<path d="M5 12h14"/>')
  };
})();
function setIco(id, name) { const el = document.getElementById(id); if (el && el.dataset.ico !== name) { el.innerHTML = ICO[name]; el.dataset.ico = name; } }
[['mu-prev', 'prev'], ['mu-next', 'next'], ['mu-shuffle', 'shuffle'], ['mu-play', 'play'], ['mu-repeat', 'repeat'],
 ['bk-prev', 'prev'], ['bk-next', 'next'], ['bk-back', 'back30'], ['bk-fwd', 'fwd30'], ['bk-play', 'play'], ['bk-slower', 'minus'], ['bk-faster', 'plus'],
 ['rd-prev', 'prev'], ['rd-next', 'next'], ['rd-play', 'play'], ['rd-fav', 'star']].forEach(([id, n]) => setIco(id, n));

function muSyncButtons() {
  setIco('mu-play', muAudio.paused ? 'play' : 'pause');
  $mu('mu-shuffle').classList.toggle('on', mu.shuffle);
  const r = $mu('mu-repeat');
  r.classList.toggle('on', mu.repeat !== 'off');
  setIco('mu-repeat', mu.repeat === 'one' ? 'repeat1' : 'repeat');
  r.title = mu.repeat === 'off' ? 'Tekrarlama kapalı' : mu.repeat === 'one' ? 'Bu şarkıyı tekrarla' : 'Listeyi tekrarla';
}

// Kaldığı yerden devam: son şarkıyı ve listesini hazırla (sesli otomatik başlatma tarayıcıda engelli)
function muApplyResume() {
  const r = mu.pendingResume;
  mu.pendingResume = null;
  const L = mu.lib;
  const idx = L.tracks.findIndex((t, i) => muPath(i) === r.path);
  if (idx < 0) return;
  let ids = [idx];
  const c = r.ctx || {};
  if (c.type === 'folder' && c.key) ids = muTracksUnder(c.key);
  else if (c.type === 'playlist') { const p = L.playlists.find(x => x.path === c.key); if (p) ids = p.tracks; }
  else if (c.type === 'all') ids = L.tracks.map((_, i) => i).sort((a, b) => muCmp(muTitle(a), muTitle(b)));
  if (c.type === 'folder' && L.dirs.includes(c.key)) {
    // Klasörün kendi şarkıları sırayla
    ids = []; L.tracks.forEach((t, i) => { if (L.dirs[t[0]] === c.key) ids.push(i); });
    ids.sort((a, b) => muCmp(L.tracks[a][1], L.tracks[b][1]));
    if (!ids.includes(idx)) ids = muTracksUnder(c.key);
  }
  let k = ids.indexOf(idx);
  if (k < 0) { ids = [idx]; k = 0; }
  mu.queue = ids.slice();
  mu.ctx = c.type ? c : null;
  mu.shuffle = !!r.shuffle;
  mu.repeat = r.repeat || 'all';
  // Kayıtlı karışık sıra aynı listeye aitse onunla devam et (yolculuklar arası: turda şarkı tekrar etmesin)
  const saved = mu.shuffle && Array.isArray(r.order) && r.order.length === ids.length && r.qsig === muQueueSig(ids) ? r.order : null;
  const sp = saved ? saved.indexOf(k) : -1;
  if (saved && sp >= 0 && new Set(saved).size === saved.length) { mu.order = saved.slice(); mu.pos = sp; mu.orderDirty = false; }
  else {
    mu.order = mu.shuffle ? muShuffleOrder(ids.length, k) : [...ids.keys()];
    mu.pos = mu.shuffle ? 0 : k;
  }
  muAudio.volume = r.volume == null ? 1 : r.volume;
  $mu('mu-volume').value = Math.round(muAudio.volume * 100);
  muStart(r.position || 0, false);
  muSyncButtons();
  // Listede de son çalınan klasör / çalma listesi / tümü açılsın, çalan şarkı görünsün
  if (c.type === 'folder' && c.key) { mu.view = 'folders'; mu.folder = c.key; }
  else if (c.type === 'playlist') { mu.view = 'playlists'; mu.playlist = L.playlists.findIndex(x => x.path === c.key); }
  else if (c.type === 'all') mu.view = 'all';
  muRender();
  setTimeout(() => { const el = document.querySelector('#mu-list .mu-item.playing'); if (el) el.scrollIntoView({ block: 'center' }); }, 50);
  // Sayfa müzik sekmesinde açıldıysa çalmaya devam et (tarayıcı izin vermezse ▶ ile başlar)
  if (startTab() === 'music') muAudio.play().catch(() => {});
}

// ---- Klasör seçme penceresi ----
const muDlg = { selected: [], path: '' };
function muOpenSetup(target) {
  muDlg.target = target === 'books' ? 'books' : 'music';
  const books = muDlg.target === 'books';
  const lib = books ? bk.lib : mu.lib;
  muDlg.selected = (lib && lib.folders) ? lib.folders.slice() : [];
  muDlg.path = '';
  const dlg = $mu('mu-dlg');
  document.getElementById(books ? 'books' : 'music').appendChild(dlg);
  if (!muDlg.texts) muDlg.texts = { h: dlg.querySelector('h3').textContent, hint: dlg.querySelector('.mu-dlg-hint').textContent };
  dlg.querySelector('h3').textContent = books ? 'Sesli kitap klasörleri' : muDlg.texts.h;
  dlg.querySelector('.mu-dlg-hint').textContent = books
    ? 'Sesli kitaplarının olduğu klasörleri seç (farklı disklerde olabilir). Her kitap bir klasör (bölümler içindeki dosyalar) ya da tek bir .m4b dosyası. Alt klasörler de taranır.'
    : muDlg.texts.hint;
  dlg.classList.remove('hidden');
  muDlgLoad('');
}
function muDlgRenderSelected() {
  const box = $mu('mu-dlg-selected');
  box.innerHTML = '';
  if (!muDlg.selected.length) { box.innerHTML = '<span class="mu-dlg-hint">Henüz klasör seçilmedi</span>'; return; }
  muDlg.selected.forEach(f => {
    const c = document.createElement('button');
    c.className = 'mu-chip';
    c.textContent = '✕ ' + f;
    c.title = 'Seçimi kaldır';
    c.addEventListener('click', () => { muDlg.selected = muDlg.selected.filter(x => x !== f); muDlgRenderSelected(); muDlgLoad(muDlg.path); });
    box.appendChild(c);
  });
}
function muDlgLoad(p) {
  muDlg.path = p;
  muDlgRenderSelected();
  $mu('mu-dlg-crumb').textContent = p ? '/ ' + p : 'Depolama';
  const list = $mu('mu-dlg-list');
  list.innerHTML = '<div class="mu-empty">Yükleniyor…</div>';
  fetch('/api/files?path=' + encodeURIComponent(p)).then(r => r.json()).then(data => {
    list.innerHTML = '';
    if (data.error && !(data.items && data.items.length)) { list.innerHTML = `<div class="mu-empty">${muEsc(data.error)}</div>`; return; }
    if (p) list.appendChild(muItem('⬅', '.. (üst klasör)', '', () => muDlgLoad(p.split('/').slice(0, -1).join('/'))));
    const folders = (data.items || []).filter(i => i.type === 'folder');
    const audioHere = (data.items || []).filter(i => i.type === 'audio').length;
    if (p && audioHere) {
      const s = document.createElement('div'); s.className = 'mu-dlg-hint'; s.textContent = `Bu klasörde ${audioHere} şarkı var`;
      list.appendChild(s);
    }
    if (p) list.appendChild(muDlgRow({ name: '(bu klasörün tamamı)', path: p }, false));
    folders.forEach(f => list.appendChild(muDlgRow(f, true)));
    if (!folders.length && !p) list.innerHTML = '<div class="mu-empty">Depolama bulunamadı. Kutudaki uygulamada "Dosya erişimi" iznini verin.</div>';
  }).catch(e => { list.innerHTML = `<div class="mu-empty">Hata: ${muEsc(e.message)}</div>`; });
}
function muDlgRow(f, canOpen) {
  const row = document.createElement('div');
  row.className = 'mu-dlg-row';
  const on = muDlg.selected.includes(f.path);
  const covered = !on && muDlg.selected.some(s => f.path.startsWith(s + '/'));
  if (canOpen) row.appendChild(muItem('📁', f.name, '', () => muDlgLoad(f.path)));
  else row.appendChild(muItem('📂', f.name, '', () => {}));
  const pick = muItem(on ? '✓' : covered ? '✓' : '＋', on ? 'Seçili' : covered ? 'Üstü seçili' : 'Seç', '', () => {
    if (covered) return;
    if (on) muDlg.selected = muDlg.selected.filter(x => x !== f.path);
    else muDlg.selected = muDlg.selected.filter(x => !x.startsWith(f.path + '/')).concat(f.path);
    muDlgLoad(muDlg.path);
  }, 'mu-pick' + (on || covered ? ' on' : ''));
  row.appendChild(pick);
  return row;
}
async function muDlgSave() {
  $mu('mu-dlg-save').textContent = 'Kaydediliyor…';
  try {
    await fetch(muDlg.target === 'books' ? '/api/books/folders' : '/api/music/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folders: muDlg.selected }) });
  } catch {}
  $mu('mu-dlg-save').textContent = 'Kaydet ve tara';
  $mu('mu-dlg').classList.add('hidden');
  if (muDlg.target === 'books') { bk.view = 'all'; setTimeout(bkLoadLibrary, 400); return; }
  mu.folder = ''; mu.playlist = -1;
  setTimeout(muLoadLibrary, 400);
}

// ---- Olaylar ----
document.querySelectorAll('.mu-view').forEach(b => b.addEventListener('click', () => {
  mu.view = b.dataset.view; mu.search = ''; $mu('mu-search').value = '';
  if (mu.view === 'folders') mu.folder = '';
  if (mu.view === 'playlists') mu.playlist = -1;
  muRender();
}));
let muSearchTimer = null;
$mu('mu-search').addEventListener('input', e => {
  clearTimeout(muSearchTimer);
  muSearchTimer = setTimeout(() => { mu.search = e.target.value; muRender(); }, 250);
});
$mu('mu-setup-btn').addEventListener('click', () => muOpenSetup('music'));
$mu('mu-dlg-cancel').addEventListener('click', () => $mu('mu-dlg').classList.add('hidden'));
$mu('mu-dlg-save').addEventListener('click', muDlgSave);
$mu('mu-play').addEventListener('click', () => {
  if (muCurrent() < 0) {
    // Hiçbir şey seçilmediyse görünen listeyi çal
    const first = document.querySelector('#mu-list .mu-item[data-track]');
    if (first) first.click();
    return;
  }
  if (muAudio.paused) muAudio.play().catch(() => {}); else muAudio.pause();
});
$mu('mu-next').addEventListener('click', () => muNext(false));
$mu('mu-prev').addEventListener('click', muPrev);
$mu('mu-shuffle').addEventListener('click', () => {
  mu.shuffle = !mu.shuffle;
  const cur = mu.order.length ? mu.order[mu.pos] : -1;
  if (mu.queue.length) {
    mu.order = mu.shuffle ? muShuffleOrder(mu.queue.length, cur) : [...mu.queue.keys()];
    mu.pos = mu.shuffle ? 0 : Math.max(0, cur);
  }
  muSyncButtons(); muRenderQueue(); muSave(true);
});
$mu('mu-repeat').addEventListener('click', () => {
  mu.repeat = mu.repeat === 'all' ? 'one' : mu.repeat === 'one' ? 'off' : 'all';
  muSyncButtons(); muRenderQueue(); muSave(true);
});
$mu('mu-volume').addEventListener('input', e => { muAudio.volume = Number(e.target.value) / 100; muSave(); });
let muSeeking = false;
$mu('mu-seek').addEventListener('input', () => { muSeeking = true; });
$mu('mu-seek').addEventListener('change', e => {
  if (isFinite(muAudio.duration)) muAudio.currentTime = Number(e.target.value) / 1000 * muAudio.duration;
  muSeeking = false;
});
muAudio.addEventListener('timeupdate', () => {
  $mu('mu-cur').textContent = muFmt(muAudio.currentTime);
  $mu('mu-dur').textContent = muFmt(muAudio.duration);
  if (!muSeeking && isFinite(muAudio.duration) && muAudio.duration > 0) $mu('mu-seek').value = Math.round(muAudio.currentTime / muAudio.duration * 1000);
  muSave();
});
muAudio.addEventListener('play', muSyncButtons);
muAudio.addEventListener('pause', () => { muSyncButtons(); muSave(true); });
muAudio.addEventListener('ended', () => muNext(true));
muAudio.addEventListener('error', () => {
  // Çalınamayan dosya (bozuk / desteklenmeyen biçim): sıradakine geç
  if (muCurrent() < 0 || !muAudio.src) return;
  showToast('Çalınamadı: ' + muTitle(muCurrent()));
  // Listedeki her şarkı çalınamıyorsa sonsuza kadar atlama
  mu.errStreak = (mu.errStreak || 0) + 1;
  if (mu.errStreak >= Math.min(mu.queue.length, 20)) { mu.errStreak = 0; muAudio.pause(); showToast('Bu listedeki şarkılar çalınamıyor'); return; }
  setTimeout(() => muNext(false), 800);
});
muAudio.addEventListener('playing', () => { mu.errStreak = 0; });
// Müzik çalarken film/kanal açılırsa müzik dursun; müzik başlayınca diğerleri dursun
document.addEventListener('play', e => {
  const el = e.target;
  if (!(el instanceof HTMLMediaElement)) return;
  if (el.id === 'bg-audio' && !bg) return;   // iPhone'un sessiz hazırlama sesi
  if (el === muAudio) {
    document.querySelectorAll('video, audio').forEach(m => { if (m !== muAudio && !m.paused) m.pause(); });
  } else if (!muAudio.paused) muAudio.pause();
}, true);
if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => muAudio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => muAudio.pause());
    navigator.mediaSession.setActionHandler('nexttrack', () => muNext(false));
    navigator.mediaSession.setActionHandler('previoustrack', muPrev);
  } catch {}
}

function musicInit() {
  if (appState && appState.musicNow && appState.musicNow.path) mu.pendingResume = appState.musicNow;
  if (appState && appState.musicNow) { mu.repeat = appState.musicNow.repeat || 'all'; mu.shuffle = !!appState.musicNow.shuffle; }
  muSyncButtons();
  muLoadLibrary();
}

// Telefonda kutunun alt satırdaki düğmesi: sekmeler gibi üstte simge, altta ad
function boxRowBtn(el, ic, ad) { el.classList.add('box-row'); el.dataset.ic = ic; el.dataset.short = ad; }

// Dashcam: kamera anahtarı ayarlıysa sekme çubuğunda 📷 düğmesi (yalnızca canlı görüntü; durum ve ayarlar Box > Dashcam'de)
function setupDashcamButton() {
  const bar = document.querySelector('.tab-bar');
  if (!bar || document.getElementById('dashcam-btn')) return;
  const d = document.createElement('button');
  d.id = 'dashcam-btn';
  d.className = 'tab-btn';
  d.style.flex = '0 0 auto';
  d.title = 'Dashcam canlı görüntü';
  d.textContent = '📷 Dashcam';
  d.addEventListener('click', () => { location.href = '/dashcam?canli=1'; });
  if (currentPlatform === 'mobile' && document.body.classList.contains('box-mode')) boxRowBtn(d, '📷', 'Dashcam');
  if (currentPlatform === 'mobile' && document.getElementById('server-btn')) { d.dataset.ic = '📷'; d.dataset.short = 'Dashcam'; d.style.flex = ''; }
  const before = document.getElementById('box-iphone-btn') || document.getElementById('box-settings-btn');
  if (before) bar.insertBefore(d, before); else bar.appendChild(d);
  setupDashcamRecButton(bar, d);
}

// Yanındaki düğme: sunucuya kaydı durdur / başlat (Box > Dashcam'deki ile aynı; canlı izlemeden bağımsız, acil kayıtlar hep gider)
function setupDashcamRecButton(bar, after) {
  const b = document.createElement('button');
  b.id = 'dashcam-rec-btn';
  b.className = 'tab-btn';
  b.style.flex = '0 0 auto';
  b.hidden = true;   // durum gelene kadar (kutu dışındaki sunucuda hiç) görünmez
  const phone = currentPlatform === 'mobile' && document.body.classList.contains('box-mode');
  let stopped = null, busy = false;
  // Tatil modu: SIM'den yalnızca acil kayıtlar gider, diğerleri kutuda bekler (soru penceresi yok: oynayan yayını dondurur)
  const h = document.createElement('button');
  h.id = 'dashcam-holiday-btn';
  h.className = 'tab-btn';
  h.style.flex = '0 0 auto';
  h.hidden = true;
  let holiday = null, hBusy = false;
  const paintH = j => {
    if (typeof j.holiday !== 'boolean') return;
    holiday = j.holiday;
    h.hidden = false;
    h.textContent = '🏖\u00a0Tatil modu:\u00a0' + (holiday ? 'açık' : 'kapalı');
    h.title = holiday ? "SIM'den yalnızca acil dashcam kayıtları gidiyor, diğerleri kutuda bekliyor" : 'Dashcam kayıtları her zamanki gibi gidiyor';
    h.classList.toggle('on', holiday);
    if (phone) boxRowBtn(h, '🏖', holiday ? 'Tatil açık' : 'Tatil');
  };
  h.addEventListener('click', async () => {
    if (hBusy || holiday == null) return;
    hBusy = true; h.disabled = true;
    try {
      const r = await fetch('/api/dashcam/holiday', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !holiday }) });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      paintH(j);
      const w = j.box && j.box.send;
      showToast(j.holiday ? "🏖 Tatil modu açık: SIM'den yalnızca acil kayıtlar gidiyor"
        : 'Tatil modu kapalı' + (w && w.count ? ': bekleyen ' + w.count + ' kayıt (' + (w.bytes / 1e9).toFixed(1) + " GB) SIM'den gidiyor. Durdurmak için yeniden bas" : ''));
    } catch (e) { showToast('Tatil modu değiştirilemedi: ' + e.message); }
    hBusy = false; h.disabled = false;
  });
  const paint = on => {
    stopped = on;
    b.hidden = false;
    b.textContent = on ? '⏺\u00a0Kaydı başlat' : '⏹\u00a0Kaydı durdur';
    b.title = on ? 'Dashcam kaydı durduruldu: sunucuya yalnızca acil kayıtlar gidiyor' : 'Dashcam kayıtları sunucuya gidiyor';
    b.classList.toggle('rec-off', on);
    if (phone) boxRowBtn(b, on ? '⏺' : '⏹', on ? 'Başlat' : 'Durdur');
  };
  const load = async () => {
    if (busy || document.hidden) return;
    try { const r = await fetch('/api/dashcam/sync', { cache: 'no-store' }); if (!r.ok) return; const j = await r.json(); if (!busy) paint(!!j.stopped); if (!hBusy) paintH(j); } catch {}
  };
  b.addEventListener('click', async () => {
    if (busy || stopped == null) return;
    busy = true; b.disabled = true;
    try {
      const r = await fetch('/api/dashcam/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !stopped }) });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      paint(!!j.stopped);
      showToast(j.stopped ? '⏹ Dashcam kaydı durduruldu: yalnızca acil kayıtlar gidiyor' : '⏺ Dashcam kaydı başladı');
    } catch (e) { showToast('Dashcam kaydı değiştirilemedi: ' + e.message); }
    busy = false; b.disabled = false;
  });
  bar.insertBefore(b, after.nextSibling);
  bar.insertBefore(h, b.nextSibling);
  load();
  setInterval(load, 10000);
  document.addEventListener('visibilitychange', load);
  window.addEventListener('pageshow', load);
}

// Ev sunucusu: sekme çubuğunda Sunucu sayfasının düğmesi (kutuda yok, orada Box düğmesi var)
function setupServerButton() {
  const bar = document.querySelector('.tab-bar');
  if (!bar || currentPlatform === 'tv' || document.getElementById('server-btn')) return;
  const b = document.createElement('button');
  b.id = 'server-btn';
  b.className = 'tab-btn';
  b.dataset.ic = '🖥';
  b.dataset.short = 'Sunucu';
  b.title = 'Sunucu: durum, ayarlar ve uygulamalar';
  b.textContent = 'Sunucu';
  b.addEventListener('click', () => { location.href = '/sunucu'; });
  bar.insertBefore(b, document.getElementById('app-settings-btn'));
  document.body.classList.add('server-mode');   // dar ekranda hepsi sığsın (style.css)
}

// Kutu modu (AI box / telefon): kutu ayarlarına düğme,
// Jellyfin adresi girilmemişse sekme kutu ayarlarına yönlendirir
let serverHasFfmpeg = true;
// Görüntü kodlama (HEVC/4K -> H.264, 720p): dedplay sunucusunda var, kutuda yok (kutuda ffmpeg yalnızca kopyalar / sesi çevirir)
let serverCanTranscode = true;
function setupBoxMode(cfg) {
  serverHasFfmpeg = cfg.ffmpeg !== false;
  serverCanTranscode = serverHasFfmpeg && cfg.videoEncode !== false;
  const bar = document.querySelector('.tab-bar');
  if (bar && !document.getElementById('box-settings-btn')) {
    const b = document.createElement('button');
    b.id = 'box-settings-btn';
    b.className = 'tab-btn';
    b.style.flex = '0 0 auto';
    b.title = 'Box: kutunun durumu, ayarları ve dosyaları';
    b.textContent = 'Box';
    b.addEventListener('click', () => { location.href = '/box'; });
    bar.appendChild(b);
    // Kutunun kendi Android ekranı: görüp dokunarak ayar yapmak için
    const e = document.createElement('button');
    e.id = 'box-screen-btn';
    e.className = 'tab-btn';
    e.style.flex = '0 0 auto';
    e.title = 'Kutunun ekranını aç (dokunarak kullan)';
    e.textContent = 'Ekran';
    e.addEventListener('click', () => { location.href = '/ekran'; });
    bar.insertBefore(e, b);
    // iPhone'un ekranı (Ekran Yansıtma → dedplay): görüntü ve ses /airplay sayfasında
    const p = document.createElement('button');
    p.id = 'box-iphone-btn';
    p.className = 'tab-btn';
    p.style.flex = '0 0 auto';
    p.title = 'iPhone ekranını burada göster';
    p.textContent = '📱 iPhone';
    p.addEventListener('click', () => { location.href = '/airplay'; });
    bar.insertBefore(p, e);
    // Telefonda sekmeler üst satırda, kutu düğmeleri altta ikinci satırda (style.css: .box-mode)
    document.body.classList.add('box-mode');
    if (currentPlatform === 'mobile') [[p, '📱', 'iPhone'], [e, '🖥', 'Ekran'], [b, '📦', 'Box'], [document.getElementById('app-settings-btn'), '⚙️', 'Ayarlar']].forEach(([x, ic, ad]) => { if (x) boxRowBtn(x, ic, ad); });
  }
  if (!cfg.jellyfinProxy && !cfg.jellyfinUrl) {
    const jf = document.getElementById('jellyfin');
    if (jf) {
      const note = document.createElement('div');
      note.style.cssText = 'padding:40px;font-size:20px;line-height:1.5;text-align:center';
      note.innerHTML = 'Jellyfin adresi tanımlı değil.<br><a href="/box#sec-jf" style="color:#4da3ff">Box → Jellyfin</a> bölümünden girin.';
      jf.prepend(note);
    }
  }
}

async function init() {
  // Ayarları paralel çek
  const [cfg] = await Promise.all([fetch('/api/config').then(r => r.json()), fetchState()]);
  setupJellyfin(cfg);
  if (cfg.box) setupBoxMode(cfg);
  else setupServerButton();
  if (cfg.dashcam) setupDashcamButton();
  xtreamEnabled = cfg.xtreamEnabled;
  serverCanDrive = !!cfg.drive;
  if (cfg.box && cfg.liveApi && currentPlatform !== 'tv') {
    liveApi = cfg.liveApi;
    let rc = null;
    if (livePref() === 'server') rc = await liveLoad();
    if (rc) {
      // Dönüştürme ve sürüş modu dedplay'de
      serverHasFfmpeg = rc.ffmpeg !== false;
      serverCanTranscode = serverHasFfmpeg && rc.videoEncode !== false;
      serverCanDrive = !!rc.drive;
      xtreamEnabled = rc.xtreamEnabled;
    }
    liveSourceUi(rc ? 'server' : (livePref() === 'server' ? 'down' : 'box'));
  }
  driveInit();
  renderM3uPicker();
  renderXtreamAccounts();

  // Dosyalar sayfasından "Oynat": /?oynat=<yol> → Media Player'da oynat (son kanal başlatılmaz)
  const oynat = new URLSearchParams(location.search).get('oynat');
  if (oynat) {
    try { history.replaceState(null, '', location.pathname); } catch {}
    if (/\.(mp3|m4a|aac|flac|wav|ogg|opus|wma)$/i.test(oynat)) {
      // Şarkı: Müzik sekmesinde (kütüphane yüklenince çalınır)
      const muBtn = document.querySelector('.tab-btn[data-tab="music"]');
      if (muBtn) muBtn.click();
      mu.pendingOpen = oynat;
    } else {
      const mpBtn = document.querySelector('.tab-btn[data-tab="mediaplayer"]');
      if (mpBtn) mpBtn.click();
      if (/\.m4b$/i.test(oynat)) playAudio(oynat); else playVideo(oynat);
    }
  }
  // Son kanalı hemen başlat (liste yüklenmesini bekleme)
  const lc = appState.lastChannel;
  if (!oynat) restoreTab();
  if (!oynat && lc && lc.url && startTab() === 'iptv') {
    if (lc.xtream) playXtreamLive({ name: lc.name, url: lc.url, tsUrl: lc.tsUrl, key: lc.key });
    else playChannel(lc.name, lc.url);
  }

  currentXtSection = appState.xtreamSection || 'live';
  document.querySelectorAll('.xt-sec-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.sec === currentXtSection);
  });

  if (appState.iptvMode === 'xtream') {
    setIptvMode('xtream');
  } else {
    loadActiveM3u(appState.lastChannel ? appState.lastChannel.url : null);
  }

  fxLoadSources().then(() => loadDir(appState.mediaPlayerLastPath || ''));
  fxPollJobs();
  musicInit();
  bkInit();
  rdInit();
}

init();

// ===================== Tesla direksiyon tuşları =====================
// Direksiyondaki sol tekerlek tarayıcıya "wheel" (kaydırma) ya da ok tuşu olarak gelir;
// sol tekerleği sağa/sola itmek medya "sonraki/önceki" olarak gelebilir (mediaSession).
// Canlı TV oynarken bunlar sayfayı kaydırmak yerine kanal değiştirir.
// Test için adresin sonuna ?tus=1 ekleyin: gelen her olay ekranda yazılır.
const steerTest = /[?&]tus=1/.test(location.search);
function liveChannelPlaying() {
  const t = tvActiveTab();
  return !!(t && t.id === 'iptv') && !movie.active && zapReady();
}
function steerZap(step, how) {
  if (steerTest) showToast(`${how} → ${step > 0 ? 'sonraki' : 'önceki'} kanal`);
  dbg(`direksiyon: ${how} -> zap ${step}`);
  zapStep(step);
}
// Medya tuşları: müzik çalıyorsa müzik, canlı TV'de kanal, filmde sarma
function musicActive() { return !!(muAudio && muAudio.getAttribute('src') && !muAudio.paused); }
// En son ne çaldı? Kilit ekranında ▶ / ⏭ hep ona gider (radyo durdurulunca müziğe atlamasın)
let lastMedia = '';
document.addEventListener('play', e => {
  const el = e.target;
  if (!(el instanceof HTMLMediaElement)) return;
  if (el.id === 'bg-audio') { if (bg) lastMedia = 'video'; return; }   // iPhone'un sessiz "hazırlama" sesi sayılmaz
  lastMedia = { 'rd-audio': 'radio', 'mu-audio': 'music', 'bk-audio': 'book' }[el.id] || 'video';
}, true);
function radioLast() { return lastMedia === 'radio' && !!rd.cur; }
// Kilit ekranında radyoyu duraklat: yayını hemen kapatma, yoksa iPhone "Şimdi Çalıyor"u müziğe verir
let rdPauseTimer = null;
function rdLockPause() {
  rd.want = false;
  clearTimeout(rd.retryTimer);
  rdAudio.pause();
  rdStatus('');
  rdSyncButtons();
  clearTimeout(rdPauseTimer);
  rdPauseTimer = setTimeout(() => { if (!rd.want && rdAudio.paused && !rd.hls) rdTeardown(); }, 120000);   // 2 dk sonra bağlantıyı bırak
}
if ('mediaSession' in navigator) {
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch {} };
  set('play', () => {
    if (driveLivePaused && lastLivePlay) { driveLivePaused = false; return lastLivePlay(); }
    if (radioLast()) { clearTimeout(rdPauseTimer); if (!rdActive()) rdPlay(rd.cur); return; }   // canlı yayın: baştan bağlan
    if (rd.want && rd.cur && !rdActive()) return rdPlay(rd.cur);
    if (lastMedia === 'book' && bkAudio.getAttribute('src')) return bkAudio.play().catch(() => {});
    if (bk.recent && bkAudio.getAttribute('src')) return bkAudio.play().catch(() => {});
    if (lastMedia === 'video') return nowTarget().play().catch(() => {});
    if (musicActive() || (muAudio.getAttribute('src') && activeVideo().paused && !movie.active)) muAudio.play().catch(() => {}); else nowTarget().play().catch(() => {});
  });
  set('pause', () => { if (driveLivePaused === false && drivePlayer && liveChannelPlaying()) return driveLivePause();
    if (rdActive() || (radioLast() && rd.want)) return rdLockPause(); if (bkActive()) return bkAudio.pause(); if (musicActive()) muAudio.pause(); else nowTarget().pause(); });
  set('seekbackward', () => { if (bkActive()) bkSkip(-30); else seekAnyBy(-10); });
  set('seekforward', () => { if (bkActive()) bkSkip(30); else seekAnyBy(30); });
  set('nexttrack', () => {
    if (rdActive() || radioLast()) return rdStep(1);
    if (bkActive()) return bkSkip(30);
    if (musicActive()) return muNext(false);
    if (liveChannelPlaying()) return steerZap(1, 'medya ileri');
    seekAnyBy(30);
  });
  set('previoustrack', () => {
    if (rdActive() || radioLast()) return rdStep(-1);
    if (bkActive()) return bkSkip(-30);
    if (musicActive()) return muPrev();
    if (liveChannelPlaying()) return steerZap(-1, 'medya geri');
    seekAnyBy(-10);
  });
}
// Mac / Windows / iPhone / Android: /arac ya da ?tesla=1 ile "Tesla" sayılsa bile touchpad/fare kaydırması ve
// ok tuşları kanal değiştirmesin (liste normal kaysın). Gerçek Tesla tarayıcısı bu kimliklerin hiçbirini yazmaz.
const steerOtherDevice = /iPhone|iPad|iPod|Macintosh|Mac OS X|Windows|Android|CrOS|TeslaPlayerTV/i.test(navigator.userAgent || '');
if ((currentPlatform === 'tesla' && !steerOtherDevice) || steerTest) {
  let lastZap = 0;
  window.addEventListener('wheel', e => {
    if (steerTest) showToast(`wheel dy=${Math.round(e.deltaY)} mod=${e.deltaMode}`);
    if (!liveChannelPlaying() || musicActive()) return;   // kanal yoksa sayfa normal kaysın
    if (Math.abs(e.deltaY) < Math.abs(e.deltaX) || !e.deltaY) return;
    e.preventDefault();
    const now = Date.now();
    if (now - lastZap < 450) return;                      // bir tıkta birden fazla olay gelebilir
    lastZap = now;
    steerZap(e.deltaY > 0 ? 1 : -1, 'tekerlek');
  }, { passive: false, capture: true });
  document.addEventListener('keydown', e => {
    if (steerTest) showToast(`tuş: ${e.key} (${e.code})`);
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    const step = { ArrowDown: 1, PageDown: 1, ArrowUp: -1, PageUp: -1 }[e.key];
    if (!step || !liveChannelPlaying() || musicActive()) return;
    e.preventDefault();
    steerZap(step, 'tuş ' + e.key);
  }, true);
}

// ===== Sürüş modu (yalnızca Tesla) =====
// Tesla tarayıcısı araç hareket halindeyken <video> öğesinin görüntüsünü donduruyor (ses devam ediyor).
// Sürüş modunda kanal/film sunucuda (ya da kutuda) MPEG-1'e çevrilir ve JSMpeg ile <canvas>'a çizilir;
// Tesla bunu durdurmuyor. Telefon, tablet, PC ve TV'de bu kod hiç devreye girmez.
var driveOn = false;          // şu an sürüş modu açık mı
var drivePlayer = null;       // JSMpeg oynatıcı
var lastLivePlay = null;      // açık kanalı yeniden başlatmak için
var serverCanDrive = false;   // sunucu/kutu ffmpeg'i MPEG-1 kodlayabiliyor mu (/api/config)
var driveTickTimer = null, driveSubTimer = null;
function driveAvailable() { return currentPlatform === 'tesla' && serverCanDrive && !!(window.fetch && window.ReadableStream); }
function driveWanted() { return driveAvailable() && driveOn; }
function driveMovieWanted() { return driveWanted() && movie.active; }

function DriveSource(url, options) {
  this.url = url; this.options = options; this.streaming = true;
  this.destination = null; this.completed = false; this.established = false; this.progress = 0;
  this.ctrl = null; this.onEstablishedCallback = options.onSourceEstablished;
}
DriveSource.prototype.connect = function (d) { this.destination = d; };
DriveSource.prototype.resume = function () {};
DriveSource.prototype.destroy = function () { if (this.ctrl) this.ctrl.abort(); };
DriveSource.prototype.start = function () {
  const ctrl = this.ctrl = new AbortController();
  this.progress = 0;
  fetch(this.url, { signal: ctrl.signal, cache: 'no-store' }).then(r => {
    if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
    this.progress = 1;
    const rd = r.body.getReader();
    const pump = () => rd.read().then(({ done, value }) => {
      if (done) throw new Error('akış bitti');
      if (!this.established) { this.established = true; if (this.onEstablishedCallback) this.onEstablishedCallback(this); }
      if (this.destination && value && value.byteLength) this.destination.write(value);
      return pump();
    });
    return pump();
  }).catch(e => {
    if (ctrl.signal.aborted) return;
    if (this.options.onDriveEnd) this.options.onDriveEnd(e);
  });
};

// Tuval ve altyazı katmanı, oynatılan panele taşınır (IPTV ya da Media Player)
function drivePanelParts(panel) {
  let c = document.getElementById('drive-canvas');
  if (!c) {
    c = document.createElement('canvas');
    c.id = 'drive-canvas';
    c.addEventListener('pointerdown', driveResumeAudio);
  }
  let s = document.getElementById('drive-sub');
  if (!s) { s = document.createElement('div'); s.id = 'drive-sub'; s.className = 'drive-sub'; }
  if (c.parentElement !== panel) {
    const v = panel.querySelector('video');
    if (v) v.insertAdjacentElement('afterend', c); else panel.appendChild(c);
    c.insertAdjacentElement('afterend', s);
  }
  return { canvas: c, sub: s };
}
function driveResumeAudio() {
  const ao = drivePlayer && drivePlayer.audioOut;
  if (ao && ao.context && ao.context.state === 'suspended') ao.context.resume().catch(() => {});
}
// keepView: film duraklatıldı (tuval görünür kalsın)
function driveStop(keepView) {
  if (drivePlayer) { try { drivePlayer.destroy(); } catch {} drivePlayer = null; }
  msKeepStop();
  clearInterval(driveSubTimer); driveSubTimer = null;
  if (keepView) return;
  clearInterval(driveTickTimer); driveTickTimer = null;
  document.querySelectorAll('.drive-play').forEach(p => p.classList.remove('drive-play'));
  const s = document.getElementById('drive-sub');
  if (s) { s.classList.remove('show'); s.textContent = ''; }
}

// Zamanlama: JSMpeg'in canlı akış modu her ekran yenilemesinde bir görüntü çözüyor ve sesle hiç eşlemiyor.
// Araba internetinde veri düzensiz geldiği için görüntü bazen koşuyor, bazen yavaşlıyor ya da donuyordu;
// ses de fazla birikince atılıp öne/arkaya kayıyordu. Burada JSMpeg'in güncelleme adımı değiştiriliyor:
//  - Başta ~2 sn veri biriktirilir (tampon), sonra oynatılır; internet kesilip gelince görüntü koşmaz.
//  - Görüntü, sesin o an duyulan konumuna kilitlenir (dudak senkronu); ses hiç atılmaz.
//  - Tampon biterse kısa bir "yükleniyor" beklemesi olur, 1,5 sn dolunca kaldığı yerden eşli devam eder.
//  - Gecikme 12 sn'yi geçerse (uzun kesintiden sonra) canlı yayına yetişmek için fazlası atlanır.
var driveBufInfo = null;
function driveSync(p) {
  const a = p.audio, v = p.video, out = p.audioOut;
  const st = { aFirst: null, aLast: null, vFirst: null, vLast: null, waiting: true, need: 2, since: JSMpeg.Now(), t0: 0, v0: 0 };
  const hook = (dec, k) => {
    if (!dec) return;
    const w = dec.write;
    dec.write = function (pts, bufs) {
      if (typeof pts === 'number' && isFinite(pts)) {
        // zaman damgası geri giderse ya da çok sıçrarsa (yayın kesintisi) referansı yeniden kur
        if (st[k + 'First'] == null) st[k + 'First'] = pts;
        else if (pts < st[k + 'Last'] - 1 || pts > st[k + 'Last'] + 30) st[k + 'First'] += pts - st[k + 'Last'];
        st[k + 'Last'] = pts;
      }
      return w.call(this, pts, bufs);
    };
  };
  hook(a, 'a'); hook(v, 'v');
  p.updateForStreaming = function () {
    const now = JSMpeg.Now();
    if (!a || !out) {
      // Sessiz yayın: görüntüyü duvar saatine göre 25 kare/sn çöz
      if (!st.t0) { st.t0 = now; st.v0 = v ? v.decodedTime : 0; }
      let n = 0;
      while (v && v.decodedTime - st.v0 <= now - st.t0 && n++ < 6) if (!v.decode()) break;
      if (v && v.decodedTime - st.v0 < now - st.t0 - 1) { st.t0 = now; st.v0 = v.decodedTime; }
      return;
    }
    const buf = driveSyncBuffered(st, a);   // henüz çözülmemiş ses (sn)
    driveBufInfo = { buf: buf, waiting: st.waiting };
    if (st.waiting) {
      // ilk kare görünsün (siyah ekran yerine)
      if (v && st.vFirst != null && v.decodedTime === 0) v.decode();
      const waited = now - st.since;
      if (buf < st.need && !(waited > 6 && buf > 0.4)) return;
      st.waiting = false;
      out.resetEnqueuedTime();
    }
    // Çok geride kaldıysak (uzun kesinti sonrası biriken veri) canlıya yetiş: fazla sesi duyurmadan atla
    if (buf > 12) {
      out.enabled = false;
      while (driveSyncBuffered(st, a) > 3) if (!a.decode()) break;
      out.enabled = true;
      out.resetEnqueuedTime();
    }
    // Sesi ~0,4 sn önden sıraya koy
    let got = true;
    while (out.enqueuedTime < 0.4) { got = a.decode(); if (!got) break; }
    if (!got && out.enqueuedTime < 0.05) {
      // tampon bitti: görüntüyü koşturmak yerine bekle, yeniden doldur
      st.waiting = true; st.need = 1.5; st.since = now;
      return;
    }
    if (!v || st.vFirst == null || st.aFirst == null) return;
    // Duyulan sesin zamanına göre görüntü (geri kaldıysa en fazla 8 kare yetişir)
    const heard = st.aFirst + a.decodedTime - out.enqueuedTime;
    const target = heard - st.vFirst;
    let n = 0;
    if (target - v.decodedTime > 0.5) {
      // çok geride: kareleri ekrana çizmeden hızlıca çöz, yetişince yeniden çiz
      const dst = v.destination;
      v.destination = null;
      try { while (target - v.decodedTime > 0.1 && n++ < 40) if (!v.decode()) break; } finally { v.destination = dst; }
      n = 0;
    }
    while (v.decodedTime <= target && n++ < 3) if (!v.decode()) break;
  };
}
function driveSyncBuffered(st, a) {
  if (!a || st.aFirst == null || st.aLast == null) return 0;
  return Math.max(0, st.aLast - st.aFirst - a.decodedTime);
}

// ---- Tek ses: aynı anda yalnız bir şey çalsın ----
// <audio>/<video> öğeleri birbirini zaten durduruyordu (radyo, müzik, kitap, TV, film), ama sürüş modu (canvas)
// sesi Web Audio ile çaldığı için bu kuralın dışında kalıyordu: radyo açıkken canlı TV açılınca ikisi birden geliyordu.
function driveSilenceOthers() {
  document.querySelectorAll('video, audio').forEach(m => { if (m.id !== 'bg-audio' && m.id !== 'ms-keep' && !m.paused) m.pause(); });
  try { if (rd.want || !rdAudio.paused) rdStop(); } catch {}
  try { bk.recent = false; } catch {}
}
// Sürüş modunda kanal/film oynarken başka bir şey (radyo, müzik, kitap, video) çalmaya başlarsa sürüş akışı dursun
function driveYield() {
  if (!drivePlayer) return;
  if (movie.active && movie.mode === 'drive') { driveVideo.pause(); return; }   // film: kaldığı yer saklanır
  playToken++;                                                                    // canlı: yeniden bağlanma denemesi olmasın
  driveStop();
  setStatus('');
}
document.addEventListener('play', e => {
  const el = e.target;
  if (el instanceof HTMLMediaElement && el.id !== 'bg-audio' && el.id !== 'ms-keep') driveYield();
}, true);
// Jellyfin (ayrı site, iframe) içine dokunulunca orada bir şey izleneceği varsayılır: diğer her şey sussun
window.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement && /^(jellyfin|ps)-frame$/.test(document.activeElement.id)) { driveYield(); driveSilenceOthers(); }
  }, 0);
});

// Ortak başlatıcı: o { panel, src, local, live, start, audio, sub, id, onEstablished, onEnd }
function driveStart(o) {
  if (typeof JSMpeg === 'undefined') { setStatus('Sürüş modu yüklenemedi'); return false; }
  driveStop();
  const parts = drivePanelParts(o.panel);
  o.panel.classList.add('drive-play');
  const q = { src: o.src, live: o.live ? '1' : '0' };
  if (o.local) q.local = '1';
  if (o.start) q.start = String(o.start);
  if (o.audio) q.audio = String(o.audio);
  if (o.sub != null) q.sub = String(o.sub);
  if (o.id) q.id = o.id;
  const h = lsGet('tp-drive-h', 0);
  if (h) q.h = String(h);
  try {
    drivePlayer = new JSMpeg.Player(liveUrl('/api/drive?' + new URLSearchParams(q).toString()), {
      canvas: parts.canvas, source: DriveSource, audio: true, video: true, autoplay: true,
      pauseWhenHidden: false, videoBufferSize: 12 * 1024 * 1024, audioBufferSize: 512 * 1024, maxAudioLag: 0.5,
      onSourceEstablished: () => { driveResumeAudio(); if (o.onEstablished) o.onEstablished(); },
      onDriveEnd: e => { if (o.onEnd) o.onEnd(e); }
    });
    driveSync(drivePlayer);
    driveSilenceOthers();
    driveResumeAudio();
    return true;
  } catch (e) {
    setStatus('Sürüş modu açılamadı: ' + e.message);
    return false;
  }
}

// Canlı kanal
function playDrive(src, name, retry = 0) {
  const token = playToken;
  setStatus(retry ? 'Sürüş modu: yeniden bağlanıyor…' : 'Sürüş modu: kanal açılıyor…');
  dbg(`sürüş modu: "${name}"${retry ? ' tekrar ' + retry : ''}`);
  msKeepStart(name);
  driveStart({
    panel: document.getElementById('iptv-player-panel'), src, live: true,
    onEstablished: () => { if (token === playToken) { setStatus(''); dbg('sürüş modu: görüntü geliyor'); } },
    onEnd: e => {
      if (token !== playToken) return;
      dbg('sürüş modu: akış kesildi ' + (e && e.message || ''));
      if (retry < 5) setTimeout(() => { if (token === playToken) playDrive(src, name, retry + 1); }, 1500);
      else setStatus('Akış kesildi, kanalı tekrar seçin');
    }
  });
}

// Film/dizi: film oynatıcının kontrolleri (sarma, durdur, ses dili, altyazı) aynen kullanılır.
// Oynatıcı bu nesneyi <video> gibi görür (MV()); sarma ve durdur/oynat akışı yeni konumdan başlatır.
const driveVideo = {
  paused: false, _pausedAt: 0, dataset: {}, seekable: { length: 0 }, audioTracks: null, duration: NaN,
  get currentTime() {
    if (this.paused) return this._pausedAt;
    return drivePlayer && movie.pendingAt == null ? Math.max(0, drivePlayer.currentTime || 0) : 0;
  },
  set currentTime(v) { movieDrive(movie.offset + v); },
  play() { if (this.paused) movieDrive(movie.offset + this._pausedAt); return Promise.resolve(); },
  pause() {
    if (this.paused) return;
    this._pausedAt = this.currentTime;
    this.paused = true;
    movie.token++;
    driveStop(true);
    updateMovieUi(); showMovieControls(); saveMovieResume(false);
  },
  requestPictureInPicture() { return Promise.reject(new Error('yok')); },
  getAttribute() { return null; }, removeAttribute() {}, load() {}, addEventListener() {},
  addTextTrack() { return { cues: null, mode: '', addCue() {}, removeCue() {} }; }
};
async function movieDrive(at) {
  const ctx = mvCtx();
  const token = ctx.token();
  const my = ++movie.token;
  if (movie.mode !== 'drive') movie.preDrive = movie.mode;
  at = Math.max(0, Math.floor(at || 0));
  ctx.release();
  movie.mode = 'drive'; movie.offset = at; movie.pendingAt = at; movie.streamCues = []; movie.absClock = false;
  driveVideo.paused = false; driveVideo._pausedAt = 0;
  ctx.panel.classList.add('drive-play');
  drivePanelParts(ctx.panel);
  setStatus(at ? 'Sürüş modu: ' + fmtTime(at) + ' konumundan açılıyor…' : 'Sürüş modu: film açılıyor…');
  updateMovieUi();
  await ensureMovieInfo();
  if (token !== ctx.token() || my !== movie.token) return;
  let autoExt = null;
  if (!movie.subAuto) {
    movie.subAuto = true;
    const trSub = movie.info && !movie.sub && movie.info.subs.find(x => x.text && /^(tur|tr)$/i.test(x.lang) && !x.auto);
    if (trSub && trSub.ext) autoExt = trSub;
    else if (trSub) movie.sub = { kind: 'stream', n: trSub.n };
  }
  const sub = movie.sub && movie.sub.kind === 'stream' ? movie.sub.n : null;
  const id = Math.random().toString(36).slice(2, 12);
  dbg(`sürüş modu film: ${fmtTime(at)} ses=${movie.audio} altyazı=${sub == null ? '-' : sub}`);
  msKeepStart((mvCtx().video.dataset && mvCtx().video.dataset.title) || 'Film');
  const ok = driveStart({
    panel: ctx.panel, src: movie.local || movie.url, local: !!movie.local, live: false,
    start: at, audio: movie.audio, sub, id,
    onEstablished: () => {
      if (my !== movie.token) return;
      movie.pendingAt = null; movie.driveRetry = 0;
      setStatus(''); updateMovieUi();
    },
    onEnd: e => {
      if (my !== movie.token) return;
      const now = movieNow(), dur = movieDuration();
      dbg('sürüş modu film: akış bitti ' + (e && e.message || '') + ' ' + fmtTime(now));
      if (dur && now > dur - 20) {
        saveMovieResume(true);
        driveVideo._pausedAt = now - movie.offset; driveVideo.paused = true;
        updateMovieUi(); showMovieControls();
        return;
      }
      movie.driveRetry = (movie.driveRetry || 0) + 1;
      if (movie.driveRetry <= 5) setTimeout(() => { if (my === movie.token) movieDrive(now); }, 1500);
      else showToast('Akış kesildi, tekrar deneyin');
    }
  });
  if (!ok) return;
  if (autoExt) selectSub({ kind: 'ext', n: autoExt.n });
  // Ekran güncelleme, kaldığın yeri kaydetme ve altyazı
  clearInterval(driveTickTimer);
  driveTickTimer = setInterval(() => {
    if (!movie.active || movie.mode !== 'drive') return;
    updateMovieUi();
    driveShowCue();
    if (!driveVideo.paused && movie.pendingAt == null && Date.now() - movie.lastSave > 10000) { movie.lastSave = Date.now(); saveMovieResume(false); }
  }, 300);
  // Dosyanın içindeki altyazı: sunucu akışla birlikte yazıyor
  if (sub != null) {
    const poll = () => fetch('/api/drive/sub/' + id, { cache: 'no-store' }).then(r => (r.ok ? r.text() : '')).then(t => {
      if (my !== movie.token || !movie.sub || movie.sub.n !== sub) return;
      const cues = parseSubtitles(t).map(c => ({ start: c.start + at, end: c.end + at, text: c.text }));
      if (cues.length !== movie.streamCues.length) movie.streamCues = cues;
    }).catch(() => {});
    poll();
    driveSubTimer = setInterval(poll, 3000);
  }
}
// Altyazıyı tuvalin üstündeki katmanda göster
function driveShowCue() {
  const el = document.getElementById('drive-sub');
  if (!el) return;
  const src = !movie.sub ? [] : (movie.sub.kind === 'file' || movie.sub.kind === 'ext') ? (movie.fileCues || []) : movie.streamCues;
  const now = movieNow();
  const c = src.find(x => now >= x.start + movie.delay && now < x.end + movie.delay);
  const text = c ? c.text.replace(/<[^>]+>/g, '') : '';
  if (el.textContent !== text) el.textContent = text;
  el.classList.toggle('show', !!text);
}

function setDriveMode(on, why) {
  if (!driveAvailable() || driveOn === on) return;
  driveOn = on;
  lsSet('tp-drive-on', on);
  document.body.classList.toggle('drive-on', on);
  driveBtnLabels();
  dbg(`sürüş modu ${on ? 'AÇIK' : 'KAPALI'} (${why})`);
  showToast(on ? (why === 'otomatik' ? '🚗 Görüntü dondu: sürüş moduna geçildi' : '🚗 Sürüş modu açık (araç hareketliyken de görüntü)')
               : 'Sürüş modu kapalı (tam kalite)');
  if (movie.active) {
    const at = movieNow();
    if (on) movieDrive(at);
    else if (movie.mode === 'drive') {
      driveStop();
      if (movie.preDrive === 'direct' && !SERVER_EXT.test(movieExt(movie.url))) { movie.mode = 'direct'; movieDirect(at); }
      else { movie.mode = 'session'; movieSession(at); }
    }
    return;
  }
  if (lastLivePlay && liveChannelPlaying()) lastLivePlay();
}

// Düğme ne yapacağını yazar: sürüş modundayken "PARK" (normal oynatıcıya geç), park halindeyken "SÜRÜŞ"
function driveBtnLabels() {
  document.querySelectorAll('.drive-btn').forEach(b => {
    b.classList.toggle('active', driveOn);
    b.textContent = driveOn ? 'PARK' : 'SÜRÜŞ';
    b.title = driveOn ? 'Park modu: normal oynatıcı (tam kalite)' : 'Sürüş modu: araç hareketliyken de görüntü';
  });
}
// Sunucu ayarları geldikten sonra çağrılır (sürüş modu yoksa düğme çıkmaz)
function driveInit() {
  if (!driveAvailable() || document.querySelector('.drive-btn')) return;
  // JSMpeg'i önceden yükle (kanala dokunulduğunda ses de hemen açılsın)
  const s = document.createElement('script');
  s.src = 'jsmpeg.min.js';
  document.head.appendChild(s);
  ['iptv-player-panel', 'mp-player-panel'].forEach(pid => {
    const panel = document.getElementById(pid);
    if (!panel) return;
    const b = document.createElement('button');
    b.className = 'drive-btn';
    b.title = 'Sürüş modu';
    b.textContent = 'SÜRÜŞ';  // emoji değil: Tesla tarayıcısında emoji yazı tipi olmayabilir
    b.addEventListener('pointerdown', e => e.stopPropagation());
    b.addEventListener('click', e => { e.stopPropagation(); setDriveMode(!driveOn, 'düğme'); });
    panel.appendChild(b);
  });
  document.addEventListener('pointerdown', driveResumeAudio, true);
  // Tesla'da sayfa her açılışta sürüş modunda (canvas) başlar: parkta PARK'a basılıp unutulsa da
  // yola çıkınca görüntü donmaz. PARK yalnızca o oturum için normal oynatıcıya geçirir.
  driveOn = true;
  document.body.classList.add('drive-on');
  driveBtnLabels();

  // Otomatik algılama: ses/zaman ilerliyor ama ekrana yeni kare gelmiyorsa (araç hareket etti) sürüş moduna geç
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    const frames = new WeakMap();
    [iptvVideo, document.getElementById('mp-video')].forEach(v => {
      if (!v) return;
      frames.set(v, 0);
      const onFrame = () => { frames.set(v, frames.get(v) + 1); v.requestVideoFrameCallback(onFrame); };
      v.requestVideoFrameCallback(onFrame);
    });
    let lastV = null, lastFrames = 0, lastTime = 0, frozen = 0;
    setInterval(() => {
      const isMovie = movie.active;
      const v = isMovie ? mvCtx().video : iptvVideo;
      const eligible = !driveOn && frames.has(v) && (isMovie ? movie.mode !== 'drive' : !!lastLivePlay && liveChannelPlaying());
      const t = v.currentTime, f = frames.get(v) || 0;
      const playing = eligible && v === lastV && !v.paused && v.readyState >= 3 && v.videoWidth > 0
        && document.visibilityState === 'visible' && t - lastTime > 0.5;
      if (playing && f === lastFrames) frozen++; else frozen = 0;
      lastV = v; lastFrames = f; lastTime = t;
      if (frozen >= 3) { frozen = 0; setDriveMode(true, 'otomatik'); }
    }, 1000);
  }
}

// ===== Sesli kitap =====
// Kitaplar seçilen klasörlerden (sunucuda birden çok disk, kutuda dahili hafıza / SD kart) gelir.
// Her kitabın kaldığı yer (bölüm, saniye, hız) sunucuya (kutuda kutuya) kaydedilir; kitap açılınca oradan devam eder.
const bk = { lib: null, view: 'continue', search: '', book: null, track: 0, chapters: [], pendingSeek: null, lastSave: 0, speed: 1, recent: false };
const bkAudio = document.getElementById('bk-audio');
const $bk = id => document.getElementById(id);
function bkFmt(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = Math.floor(s % 60);
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
function bkSpeedText(v) { return v.toFixed(1).replace('.', ',') + '×'; }
function bkProg(id) { return (bk.lib && bk.lib.progress && bk.lib.progress[id]) || null; }
function bkCoverUrl(b) { return '/api/books/cover?id=' + b.id + '&k=2'; }  // k: eski 'kapak yok' önbelleğini atlatır
function bkTrackName(b, i) { return b.tracks[i].split('/').pop().replace(/\.[^.]+$/, ''); }
function bkActive() { return !!(bkAudio.getAttribute('src') && !bkAudio.paused); }

async function bkLoadLibrary() {
  try { bk.lib = await fetch('/api/books/library').then(r => r.json()); } catch { bk.lib = null; }
  if (bk.lib && bk.lib.scanning) setTimeout(bkLoadLibrary, 2500);
  bkRender();
  // Son dinlenen kitabı oynatıcıya hazırla (kendiliğinden çalmaz)
  if (!bk.book && bk.lib && bk.lib.books.length) {
    const last = Object.entries(bk.lib.progress || {}).filter(([, p]) => !p.done).sort((a, b) => b[1].updated - a[1].updated)
      .map(([id]) => bk.lib.books.find(b => b.id === id)).find(Boolean);
    if (last) bkOpen(last, false);
    // Sayfa sesli kitap sekmesinde açıldıysa kaldığı yerden çalmaya devam et
    if (last && startTab() === 'books') bkAudio.play().catch(() => {});
  }
}

// Büyük ekranda sağdaki ince sütun: kitap klasörlerinin yolları, kaldırma, yeni klasör ekleme
function bkRenderFolders() {
  const box = $bk('bk-folder-list');
  if (!box) return;
  box.innerHTML = '';
  const folders = (bk.lib && bk.lib.folders) || [];
  if (!folders.length) { box.innerHTML = '<div class="mu-empty">Henüz klasör seçilmedi.</div>'; return; }
  folders.forEach(f => {
    const row = document.createElement('div');
    row.className = 'bk-frow';
    row.innerHTML = `<span class="bk-fic">📁</span><span class="bk-fpath" title="${muEsc(f)}"><bdi>${muEsc(f)}</bdi></span>`;
    const x = document.createElement('button');
    x.className = 'bk-fdel'; x.title = 'Bu klasörü listeden çıkar (dosyalar silinmez)'; x.textContent = '✕';
    x.addEventListener('click', async () => {
      if (!confirm('Bu klasör sesli kitap listesinden çıkarılsın mı? (Dosyalar silinmez)\n\n' + f)) return;
      await fetch('/api/books/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folders: folders.filter(x => x !== f) }) }).catch(() => {});
      bkLoadLibrary();
    });
    row.appendChild(x);
    box.appendChild(row);
  });
}
function bkRender() {
  bkRenderFolders();
  const list = $bk('bk-list');
  list.innerHTML = '';
  document.querySelectorAll('.bk-view').forEach(b => b.classList.toggle('active', b.dataset.view === bk.view));
  if (!bk.lib || !bk.lib.folders.length) {
    list.innerHTML = '<div class="mu-empty">Sesli kitaplarının olduğu klasörleri seç (birden fazla klasör ve disk olabilir).</div>';
    return;
  }
  let books = bk.lib.books.slice();
  const q = bk.search.trim().toLocaleLowerCase('tr');
  if (q) books = books.filter(b => (b.title + ' ' + b.sub).toLocaleLowerCase('tr').includes(q));
  else if (bk.view === 'continue') {
    books = books.filter(b => { const p = bkProg(b.id); return p && !p.done; })
      .sort((a, b) => bkProg(b.id).updated - bkProg(a.id).updated);
  }
  if (!books.length) {
    list.innerHTML = `<div class="mu-empty">${bk.lib.scanning ? 'Taranıyor… (' + bk.lib.scanning.found + ' kitap)' :
      q ? 'Bulunamadı' : bk.view === 'continue' ? 'Yarım kalan kitap yok. "Tümü"nden bir kitap seç.' : 'Seçilen klasörlerde sesli kitap bulunamadı.'}</div>`;
    return;
  }
  books.forEach(b => {
    const p = bkProg(b.id);
    const n = b.tracks.length;
    const card = document.createElement('button');
    card.className = 'bk-card' + (bk.book && bk.book.id === b.id ? ' playing' : '');
    const meta = p && p.done ? '✓ Bitti' : p ? (n > 1 ? `Bölüm ${p.track + 1}/${n}` : bkFmt(p.position)) + ' · devam' : (n > 1 ? n + ' bölüm' : 'Tek dosya');
    const pct = p && !p.done && n > 1 ? Math.round(p.track / n * 100) : p && p.done ? 100 : 0;
    card.innerHTML = `<div class="bk-cv">📖<img loading="lazy" alt="" src="${bkCoverUrl(b)}" onerror="this.remove()">` +
      (pct ? `<div class="bk-bar" style="width:${pct}%"></div>` : '') + `</div>` +
      `<div class="bk-t">${muEsc(b.title)}</div><div class="bk-m">${muEsc(b.sub ? b.sub + ' · ' + meta : meta)}</div>`;
    card.addEventListener('click', () => bkOpen(b, true));
    list.appendChild(card);
  });
}

function bkOpen(b, play) {
  if (bk.book && bk.book.id !== b.id && bkAudio.getAttribute('src')) bkSave();
  const p = bkProg(b.id);
  bk.book = b;
  bk.chapters = [];
  bk.speed = (p && p.speed) || (bk.lib && bk.lib.speed) || 1;
  const done = p && p.done;
  bkLoadTrack(done ? 0 : (p ? Math.min(p.track, b.tracks.length - 1) : 0), done ? 0 : (p ? p.position : 0), play);
  if (p && !done && (p.track || p.position > 5) && play) showToast('Kaldığın yerden: ' + (b.tracks.length > 1 ? `Bölüm ${p.track + 1}, ` : '') + bkFmt(p.position));
  const cov = $bk('bk-cover');
  cov.style.backgroundImage = ''; cov.classList.remove('has-img');
  const img = new Image();
  img.onload = () => { if (bk.book === b) { cov.style.backgroundImage = `url("${img.src}")`; cov.classList.add('has-img'); } };
  img.src = bkCoverUrl(b);
  if (b.tracks.length === 1) {
    fetch('/api/books/chapters?id=' + b.id).then(r => r.json()).then(j => {
      if (bk.book !== b) return;
      bk.chapters = j.chapters || [];
      bkShowNow(); bkRenderChapters();
    }).catch(() => {});
  }
  bkRender();
}
function bkLoadTrack(i, pos, play) {
  const b = bk.book;
  bk.track = i;
  bk.pendingSeek = pos > 0 ? pos : null;
  bkAudio.src = '/stream?path=' + encodeURIComponent(b.dir + '/' + b.tracks[i]);
  bkAudio.defaultPlaybackRate = bk.speed;
  bkAudio.playbackRate = bk.speed;
  if (play) bkAudio.play().catch(() => {});
  bkShowNow();
  bkRenderChapters();
}
// m4b: şu anki bölüm (dosyanın içindeki)
function bkChapterIdx() {
  const t = bkAudio.currentTime;
  let k = -1;
  bk.chapters.forEach((c, i) => { if (t >= c.start - 0.5) k = i; });
  return k;
}
function bkShowNow() {
  const b = bk.book;
  if (!b) return;
  $bk('bk-title').textContent = b.title;
  $bk('bk-sub').textContent = b.sub || '';
  const ci = bkChapterIdx();
  $bk('bk-chap').textContent = b.tracks.length > 1 ? `Bölüm ${bk.track + 1}/${b.tracks.length} · ${bkTrackName(b, bk.track)}`
    : ci >= 0 ? `${bk.chapters[ci].title} (${ci + 1}/${bk.chapters.length})` : '';
  $bk('bk-speed').textContent = bkSpeedText(bk.speed);
  setIco('bk-play', bkAudio.paused ? 'play' : 'pause');
  if ('mediaSession' in navigator && bkActive()) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: $bk('bk-chap').textContent || b.title, artist: b.title, album: b.sub || 'Sesli kitap',
        artwork: [{ src: new URL(bkCoverUrl(b), location.href).href }] });
    } catch {}
  }
}
let bkChapRendered = '';
function bkRenderChapters() {
  const box = $bk('bk-chapters');
  const b = bk.book;
  if (!b) { box.innerHTML = ''; return; }
  const multi = b.tracks.length > 1;
  const cur = multi ? bk.track : bkChapterIdx();
  const sig = b.id + '|' + cur + '|' + bk.chapters.length;
  if (sig === bkChapRendered) return;
  bkChapRendered = sig;
  box.innerHTML = '';
  const items = multi ? b.tracks.map((t, i) => ({ text: bkTrackName(b, i), go: () => bkLoadTrack(i, 0, true) }))
    : bk.chapters.map(c => ({ text: c.title, meta: bkFmt(c.start), go: () => { bkAudio.currentTime = c.start; bkAudio.play().catch(() => {}); } }));
  if (!items.length) { box.innerHTML = '<div class="mu-empty">Tek parça</div>'; return; }
  let curEl = null;
  items.forEach((it, i) => {
    const el = muItem(i === cur ? '▶' : String(i + 1), it.text, it.meta || '', it.go, i === cur ? 'playing' : '');
    if (i === cur) curEl = el;
    box.appendChild(el);
  });
  if (curEl) curEl.scrollIntoView({ block: 'nearest' });
}
function bkSave(done) {
  const b = bk.book;
  if (!b || bk.pendingSeek != null) return;
  const body = { id: b.id, track: done ? 0 : bk.track, position: done ? 0 : bkAudio.currentTime || 0, speed: bk.speed, done: !!done };
  bk.lastSave = Date.now();
  if (bk.lib) { bk.lib.progress = bk.lib.progress || {}; bk.lib.progress[b.id] = { ...body, updated: Date.now() }; bk.lib.speed = bk.speed; }
  fetch('/api/books/progress', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {});
}
function bkSkip(d) {
  if (!bk.book) return;
  const t = (bkAudio.currentTime || 0) + d;
  if (t < 0 && bk.track > 0) return bkLoadTrack(bk.track - 1, 0, !bkAudio.paused);   // önceki bölümün başı
  if (isFinite(bkAudio.duration) && t > bkAudio.duration - 1 && bk.track < bk.book.tracks.length - 1) return bkLoadTrack(bk.track + 1, 0, !bkAudio.paused);
  bkAudio.currentTime = Math.max(0, isFinite(bkAudio.duration) ? Math.min(t, bkAudio.duration - 0.5) : t);
  bkSave();
}
function bkStep(dir) {
  const b = bk.book;
  if (!b) return;
  if (b.tracks.length > 1) {
    if (dir < 0 && bkAudio.currentTime > 5) { bkAudio.currentTime = 0; return; }
    const i = bk.track + dir;
    if (i >= 0 && i < b.tracks.length) bkLoadTrack(i, 0, true);
    return;
  }
  if (!bk.chapters.length) return bkSkip(dir * 300);
  let ci = bkChapterIdx();
  if (dir < 0 && ci >= 0 && bkAudio.currentTime - bk.chapters[ci].start > 5) { bkAudio.currentTime = bk.chapters[ci].start; return; }
  ci = Math.max(0, Math.min(bk.chapters.length - 1, ci + dir));
  bkAudio.currentTime = bk.chapters[ci].start;
}
function bkSetSpeed(v) {
  bk.speed = Math.min(3, Math.max(0.5, Math.round(v * 10) / 10));
  bkAudio.defaultPlaybackRate = bk.speed;
  bkAudio.playbackRate = bk.speed;
  $bk('bk-speed').textContent = bkSpeedText(bk.speed);
  bkSave();
}

function bkInit() {
  document.querySelectorAll('.bk-view').forEach(b => b.addEventListener('click', () => {
    bk.view = b.dataset.view; bk.search = ''; $bk('bk-search').value = ''; bkRender();
  }));
  let st = null;
  $bk('bk-search').addEventListener('input', e => { clearTimeout(st); st = setTimeout(() => { bk.search = e.target.value; bkRender(); }, 250); });
  $bk('bk-setup-btn').addEventListener('click', () => muOpenSetup('books'));
  $bk('bk-folder-add').addEventListener('click', () => muOpenSetup('books'));
  $bk('bk-play').addEventListener('click', () => {
    if (!bk.book) return;
    if (bkAudio.paused) bkAudio.play().catch(() => {}); else bkAudio.pause();
  });
  $bk('bk-back').addEventListener('click', () => bkSkip(-30));
  $bk('bk-fwd').addEventListener('click', () => bkSkip(30));
  $bk('bk-prev').addEventListener('click', () => bkStep(-1));
  $bk('bk-next').addEventListener('click', () => bkStep(1));
  $bk('bk-slower').addEventListener('click', () => bkSetSpeed(bk.speed - 0.1));
  $bk('bk-faster').addEventListener('click', () => bkSetSpeed(bk.speed + 0.1));
  $bk('bk-speed').addEventListener('click', () => bkSetSpeed(1));
  let seeking = false;
  $bk('bk-seek').addEventListener('input', () => { seeking = true; $bk('bk-cur').textContent = bkFmt($bk('bk-seek').value / 1000 * (bkAudio.duration || 0)); });
  $bk('bk-seek').addEventListener('change', () => {
    seeking = false;
    if (isFinite(bkAudio.duration)) { bkAudio.currentTime = $bk('bk-seek').value / 1000 * bkAudio.duration; bkSave(); }
  });
  bkAudio.addEventListener('loadedmetadata', () => {
    if (bk.pendingSeek != null) {
      const d = bkAudio.duration;
      try { bkAudio.currentTime = isFinite(d) ? Math.min(bk.pendingSeek, Math.max(0, d - 2)) : bk.pendingSeek; } catch {}
      bk.pendingSeek = null;
    }
    bkAudio.playbackRate = bk.speed;
    $bk('bk-dur').textContent = bkFmt(bkAudio.duration);
  });
  bkAudio.addEventListener('timeupdate', () => {
    if (!seeking && isFinite(bkAudio.duration) && bkAudio.duration > 0) {
      $bk('bk-seek').value = String(Math.round(bkAudio.currentTime / bkAudio.duration * 1000));
      $bk('bk-cur').textContent = bkFmt(bkAudio.currentTime);
    }
    if (bk.chapters.length) { bkShowNow(); bkRenderChapters(); }
    if (!bkAudio.paused && Date.now() - bk.lastSave > 10000) bkSave();
  });
  bkAudio.addEventListener('play', () => {
    bk.recent = true;
    // Kitap çalınca diğer her şey dursun (müzik, TV, film)
    document.querySelectorAll('video, audio').forEach(m => { if (m !== bkAudio && !m.paused) m.pause(); });
    bkShowNow();
  });
  bkAudio.addEventListener('pause', () => { bkShowNow(); bkSave(); bkRender(); });
  bkAudio.addEventListener('ended', () => {
    const b = bk.book;
    if (b && bk.track < b.tracks.length - 1) return bkLoadTrack(bk.track + 1, 0, true);
    bkSave(true);
    showToast('Kitap bitti: ' + (b ? b.title : ''));
    bkRender();
  });
  // Başka bir şey çalmaya başlarsa kitap dursun
  document.addEventListener('play', e => {
    if (e.target !== bkAudio && e.target instanceof HTMLMediaElement) { bk.recent = false; if (!bkAudio.paused) bkAudio.pause(); }
  }, true);
  window.addEventListener('pagehide', () => { if (bkActive()) bkSave(); });
  bkLoadLibrary();
}

// ===== Radyo =====
// İstasyonlar sunucudan (Radio Browser, Türkiye listesi önbellekte), favoriler / son radyo / ses seviyesi sunucuda.
// Yayın sunucu üzerinden çalınır (/api/radio/stream): http yayınlar da çalar, şu an çalan şarkı okunur.
// Bağlantı koparsa (tünel, kapsama dışı) kendiliğinden yeniden bağlanır.
const rd = { view: 'fav', scope: 'tr', q: '', tag: '', list: [], offset: 0, more: false, favs: [], cur: null, want: false,
  sid: '', retries: 0, retryTimer: null, nowTimer: null, hls: null, direct: false, loadSeq: 0 };
const rdAudio = document.getElementById('rd-audio');
const $rd = id => document.getElementById(id);
function rdLogoUrl(s) {
  if (!s || (!s.favicon && !s.homepage && s.custom)) return '';
  return '/api/radio/logo?' + new URLSearchParams({ id: s.id || '', u: s.favicon || '', h: s.homepage || '' });
}
function rdIsFav(s) { return !!s && rd.favs.some(f => f.id === s.id || f.url === s.url); }
function rdActive() { return !!(rdAudio.getAttribute('src') || rd.hls) && !rdAudio.paused; }
function rdIcon(s) {
  const el = document.createElement('span');
  el.className = 'rd-ico';
  el.textContent = '📻';
  const u = rdLogoUrl(s);
  if (u) {
    // Resim hemen sayfaya eklenir (yüklenene kadar görünmez, 📻 altta kalır): sayfada olmayan "lazy" resmi tarayıcı hiç yüklemiyor
    const img = document.createElement('img');
    img.loading = 'lazy'; img.alt = '';
    img.onload = () => { el.classList.add('has-img'); };
    img.onerror = () => img.remove();
    img.src = u;
    el.appendChild(img);
  }
  return el;
}
function rdMeta(s) {
  const bits = [];
  if (s.custom) bits.push('kendi adresin');
  else if (s.tags && s.tags.length) bits.push(s.tags.slice(0, 2).join(', '));
  if (rd.scope === 'world' && s.country && rd.view !== 'fav') bits.push(s.country);
  if (s.bitrate) bits.push(s.bitrate + ' kbps');
  return bits.join(' · ');
}

async function rdLoadState() {
  try {
    const j = await fetch('/api/radio/state').then(r => r.json());
    rd.favs = j.favorites || [];
    rdAudio.volume = j.volume == null ? 1 : j.volume;
    $rd('rd-volume').value = Math.round(rdAudio.volume * 100);
    if (!rd.cur && j.last) rdSelect(j.last, false);
  } catch {}
  // Son açık radyo görünümü (favoriler / popüler / tür, Türkiye / dünya)
  const ru = appState.ui && appState.ui.radio;
  if (ru) { rd.view = ru.view || 'fav'; rd.tag = ru.tag || ''; rd.scope = ru.scope || 'tr'; }
  if (!rd.favs.length && rd.view === 'fav') rd.view = 'top';
  // Sayfa radyo sekmesinde açıldıysa son radyoyu çal (tarayıcı izin vermezse ▶ ile başlar)
  if (rd.cur && startTab() === 'radio') { restoringRadio = true; rdPlay(rd.cur); restoringRadio = false; }
  rdRenderTiles();
  rdShowView();
}

function rdRow(s, opts = {}) {
  const row = document.createElement('div');
  row.className = 'rd-row';
  const b = document.createElement('button');
  b.className = 'mu-item' + (rd.cur && (rd.cur.id === s.id || rd.cur.url === s.url) ? ' playing' : '');
  b.appendChild(rdIcon(s));
  const tx = document.createElement('span'); tx.className = 'mu-tx rd-tx';
  const nm = document.createElement('span'); nm.className = 'rd-name'; nm.textContent = s.name; tx.appendChild(nm);
  const m = rdMeta(s);
  if (m) { const me = document.createElement('span'); me.className = 'rd-m'; me.textContent = m; tx.appendChild(me); }
  b.appendChild(tx);
  b.addEventListener('click', () => rdPlay(s));
  row.appendChild(b);
  if (opts.up) {
    const up = document.createElement('button');
    up.className = 'rd-btn rd-up'; up.title = 'Yukarı taşı'; up.textContent = '▲';
    up.addEventListener('click', () => rdMoveUp(s));
    row.appendChild(up);
  }
  const star = document.createElement('button');
  star.className = 'rd-btn'; star.title = 'Favori';
  star.textContent = rdIsFav(s) ? '★' : '☆';
  star.addEventListener('click', async () => { await rdToggleFav(s); });
  row.appendChild(star);
  return row;
}

let restoringRadio = false;
function rdSaveUi() { saveStateField('/api/state/ui', { radio: { view: rd.view, tag: rd.tag, scope: rd.scope } }); }
function rdShowView() {
  document.querySelectorAll('.rd-view').forEach(b => b.classList.toggle('active', b.dataset.view === rd.view && !rd.q));
  const sc = $rd('rd-scope');
  sc.textContent = rd.scope === 'world' ? '🌍 Dünya' : '🇹🇷 Türkiye';
  sc.classList.toggle('world', rd.scope === 'world');
  if (rd.q || rd.view === 'top' || (rd.view === 'tags' && rd.tag)) return rdFetch(true);
  if (rd.view === 'tags') return rdRenderTags();
  rdRenderList();
}

function rdRenderList() {
  const list = $rd('rd-list');
  const crumb = $rd('rd-crumb');
  list.innerHTML = '';
  if (rd.view === 'fav' && !rd.q) {
    crumb.textContent = rd.favs.length ? rd.favs.length + ' favori' : '';
    if (!rd.favs.length) {
      list.innerHTML = '<div class="mu-empty">Henüz favori radyo yok. "Popüler"den ya da aramadan bir radyonun yanındaki ☆ işaretine dokun.</div>';
      return;
    }
    rd.favs.forEach((s, i) => list.appendChild(rdRow(s, { up: i > 0 })));
    return;
  }
  const where = rd.scope === 'world' ? 'Dünya' : 'Türkiye';
  crumb.textContent = rd.q ? `"${rd.q}" · ${where}` : rd.tag ? `🏷 ${rd.tag} · ${where}` : `En çok dinlenenler · ${where}`;
  if (rd.tag && !rd.q) {
    const back = muItem('←', 'Türler', '', () => { rd.tag = ''; rdShowView(); }, 'mu-action');
    list.appendChild(back);
  }
  if (!rd.list.length) {
    list.insertAdjacentHTML('beforeend', '<div class="mu-empty">Bulunamadı</div>');
    return;
  }
  rd.list.forEach(s => list.appendChild(rdRow(s)));
  if (rd.more) list.appendChild(muItem('', 'Daha fazla göster', '', () => rdFetch(false), 'mu-more'));
}

async function rdFetch(reset) {
  const seq = ++rd.loadSeq;
  if (reset) { rd.offset = 0; rd.list = []; $rd('rd-list').innerHTML = '<div class="mu-empty">Yükleniyor…</div>'; }
  const p = new URLSearchParams({ scope: rd.scope, offset: String(rd.offset), limit: '80' });
  if (rd.q) p.set('q', rd.q);
  else if (rd.view === 'tags' && rd.tag) p.set('tag', rd.tag);
  try {
    const r = await fetch('/api/radio/stations?' + p);
    const j = await r.json();
    if (seq !== rd.loadSeq) return;
    if (!r.ok) throw new Error(j.error || r.status);
    rd.list = rd.list.concat(j.stations || []);
    rd.offset = rd.list.length;
    rd.more = !!j.more;
    rdRenderList();
  } catch (e) {
    if (seq !== rd.loadSeq) return;
    $rd('rd-list').innerHTML = '<div class="mu-empty">Radyo listesi alınamadı. İnternet bağlantısını kontrol et.</div>';
  }
}

async function rdRenderTags() {
  const list = $rd('rd-list');
  $rd('rd-crumb').textContent = 'Türler · Türkiye';
  list.innerHTML = '<div class="mu-empty">Yükleniyor…</div>';
  if (rd.scope === 'world') {
    // Dünya için sık kullanılan türler
    list.innerHTML = '';
    ['pop', 'rock', 'jazz', 'classical', 'news', 'talk', 'dance', 'chillout', 'lounge', 'arabic', 'quran', 'oldies', '80s', '90s', 'electronic', 'hip hop', 'country', 'blues']
      .forEach(t => list.appendChild(muItem('🏷', t, '', () => { rd.tag = t; rdShowView(); })));
    return;
  }
  try {
    const j = await fetch('/api/radio/tags').then(r => r.json());
    if (rd.view !== 'tags' || rd.tag || rd.q) return;
    list.innerHTML = '';
    (j.tags || []).forEach(t => list.appendChild(muItem('🏷', t.name, String(t.n), () => { rd.tag = t.name; rdShowView(); })));
    if (!(j.tags || []).length) list.innerHTML = '<div class="mu-empty">Tür bulunamadı</div>';
  } catch {
    list.innerHTML = '<div class="mu-empty">Türler alınamadı.</div>';
  }
}

function rdRenderTiles() {
  const box = $rd('rd-tiles');
  box.innerHTML = '';
  if (!rd.favs.length) { box.innerHTML = '<div class="mu-empty">Favori radyoların burada büyük düğmeler olarak görünür.</div>'; return; }
  rd.favs.forEach(s => {
    const b = document.createElement('button');
    b.className = 'rd-tile' + (rd.cur && (rd.cur.id === s.id || rd.cur.url === s.url) ? ' playing' : '');
    b.appendChild(rdIcon(s));
    const n = document.createElement('span'); n.textContent = s.name; b.appendChild(n);
    b.addEventListener('click', () => {
      if (rd.cur && rd.cur.id === s.id && rdActive()) rdStop(); else rdPlay(s);
    });
    box.appendChild(b);
  });
}

async function rdToggleFav(s) {
  if (!s) return;
  try {
    const r = await fetch('/api/radio/favorite-toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ station: s }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    rd.favs = j.favorites;
    showToast(j.added ? '★ Favorilere eklendi' : 'Favorilerden çıkarıldı');
  } catch (e) { showToast('Favori kaydedilemedi' + (e.message ? ': ' + e.message : '')); }
  rdRenderTiles(); rdSyncButtons(); rdRefreshList();
}
// Tür adları listesi açıkken onun üstüne istasyon listesi çizme
function rdRefreshList() { if (rd.view === 'tags' && !rd.tag && !rd.q) return; rdRenderList(); }
async function rdMoveUp(s) {
  const i = rd.favs.findIndex(f => f.id === s.id);
  if (i <= 0) return;
  const ids = rd.favs.map(f => f.id);
  [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
  try {
    const j = await fetch('/api/radio/favorites-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) }).then(r => r.json());
    rd.favs = j.favorites || rd.favs;
  } catch {}
  rdRenderList(); rdRenderTiles();
}

// Oynatma
function rdSelect(s, play) {
  rd.cur = s;
  $rd('rd-title').textContent = s.name;
  $rd('rd-sub').textContent = [s.tags && s.tags.slice(0, 3).join(', '), s.bitrate ? s.bitrate + ' kbps' : ''].filter(Boolean).join(' · ');
  $rd('rd-song').textContent = '';
  const logo = $rd('rd-logo');
  logo.style.backgroundImage = ''; logo.classList.remove('has-img');
  const u = rdLogoUrl(s);
  if (u) {
    const img = new Image();
    img.onload = () => { if (rd.cur === s) { logo.style.backgroundImage = `url("${u}")`; logo.classList.add('has-img'); } };
    img.src = u;
  }
  rdSyncButtons();
  if (play) rdPlay(s);
}
function rdTeardown() {
  clearTimeout(rd.retryTimer);
  if (rd.hls) { try { rd.hls.destroy(); } catch {} rd.hls = null; }
  rdAudio.pause();
  rdAudio.removeAttribute('src');
  rdAudio.load();
}
function rdPlay(s, isRetry) {
  if (!s) return;
  if (!isRetry) { rd.retries = 0; rd.direct = false; }
  const changed = !rd.cur || rd.cur.id !== s.id || rd.cur.url !== s.url;
  if (changed) rdSelect(s, false);
  rd.want = true;
  rdTeardown();
  rd.sid = Math.random().toString(36).slice(2, 12);
  rdStatus('Bağlanıyor…');
  const hls = s.hls || /\.m3u8(\?|$)/i.test(s.url);
  if (hls && window.Hls && Hls.isSupported()) {
    rd.hls = new Hls({ liveSyncDurationCount: 3 });
    rd.hls.on(Hls.Events.ERROR, (e, d) => { if (d && d.fatal) rdFail(); });
    rd.hls.loadSource(s.url);
    rd.hls.attachMedia(rdAudio);
  } else if (hls) {
    rdAudio.src = s.url;                       // Safari: HLS'i kendisi çalar
  } else if (rd.direct) {
    rdAudio.src = s.url;
  } else {
    rdAudio.src = '/api/radio/stream?u=' + encodeURIComponent(s.url) + '&sid=' + rd.sid;
  }
  rdAudio.play().catch(err => { if (err && err.name === 'NotAllowedError') { rd.want = false; rdStatus('Çalmak için ▶ düğmesine dokun'); } });
  if (!isRetry) {
    if (!restoringRadio) rdSaveUi();   // radyo hangi listeden açıldıysa sayfa yeniden açılınca o liste
    fetch('/api/radio/last', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ station: s }) }).catch(() => {});
    if (!s.custom) fetch('/api/radio/click', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: s.id }) }).catch(() => {});
  }
  rdRenderTiles();
  rdRefreshList();
}
function rdStop() {
  rd.want = false;
  rdTeardown();
  rdStatus('');
  rdSyncButtons();
}
function rdFail() {
  if (!rd.want || !rd.cur) return;
  const s = rd.cur;
  // Sunucu üzerinden olmadıysa https yayını doğrudan dene
  if (!rd.direct && !rd.hls && /^https:/i.test(s.url) && rd.retries === 0) { rd.direct = true; rd.retries++; return rdPlay(s, true); }
  if (rd.retries >= 6) { rd.want = false; rdTeardown(); rdStatus('Yayın açılamadı. Başka bir radyo dene.'); rdSyncButtons(); return; }
  rd.retries++;
  rdStatus(`Bağlantı koptu, yeniden bağlanılıyor (${rd.retries})…`);
  clearTimeout(rd.retryTimer);
  rd.retryTimer = setTimeout(() => { if (rd.want && rd.cur === s) rdPlay(s, true); }, Math.min(10000, 1500 * rd.retries));
}
function rdStep(dir) {
  const list = rd.favs.length ? rd.favs : rd.list;
  if (!list.length) return;
  let i = rd.cur ? list.findIndex(f => f.id === rd.cur.id || f.url === rd.cur.url) : -1;
  i = i < 0 ? 0 : (i + dir + list.length) % list.length;
  rdPlay(list[i]);
}
function rdStatus(t) { $rd('rd-status').textContent = t || ''; }
function rdSyncButtons() {
  setIco('rd-play', rdActive() || (rd.want && rd.cur) ? 'stop' : 'play');
  const fav = $rd('rd-fav');
  const on = rdIsFav(rd.cur);
  setIco('rd-fav', on ? 'starOn' : 'star');
  fav.classList.toggle('on', on);
}
async function rdPollNow() {
  if (!rdActive() || rd.hls || rd.direct || !rd.sid) return;
  try {
    const j = await fetch('/api/radio/now?sid=' + rd.sid).then(r => r.json());
    const t = (j && j.title) || '';
    if ($rd('rd-song').textContent !== (t ? '♪ ' + t : '')) {
      $rd('rd-song').textContent = t ? '♪ ' + t : '';
      rdMediaSession();
    }
  } catch {}
}
function rdMediaSession() {
  if (!('mediaSession' in navigator) || !rd.cur) return;
  try {
    const song = $rd('rd-song').textContent.replace(/^♪\s*/, '');
    const art = rdLogoUrl(rd.cur);
    navigator.mediaSession.metadata = new MediaMetadata({ title: song || rd.cur.name, artist: song ? rd.cur.name : 'Radyo', album: 'Radyo',
      artwork: art ? [{ src: new URL(art, location.href).href }] : [] });
  } catch {}
}

function rdInit() {
  document.querySelectorAll('.rd-view').forEach(b => b.addEventListener('click', () => {
    rd.view = b.dataset.view; rd.q = ''; rd.tag = ''; $rd('rd-search').value = ''; rdShowView();
  }));
  let st = null;
  $rd('rd-search').addEventListener('input', e => {
    clearTimeout(st);
    st = setTimeout(() => { rd.q = e.target.value.trim(); if (!rd.q && rd.view === 'fav') rdRenderList(); rdShowView(); }, 400);
  });
  $rd('rd-scope').addEventListener('click', () => {
    rd.scope = rd.scope === 'world' ? 'tr' : 'world';
    rd.tag = '';
    if (rd.view === 'fav' && !rd.q) rd.view = 'top';
    rdShowView();
  });
  $rd('rd-play').addEventListener('click', () => {
    if (rdActive() || rd.want) return rdStop();
    if (rd.cur) rdPlay(rd.cur); else if (rd.favs.length) rdPlay(rd.favs[0]); else if (rd.list.length) rdPlay(rd.list[0]);
  });
  $rd('rd-prev').addEventListener('click', () => rdStep(-1));
  $rd('rd-next').addEventListener('click', () => rdStep(1));
  $rd('rd-fav').addEventListener('click', () => rdToggleFav(rd.cur));
  let vt = null;
  $rd('rd-volume').addEventListener('input', e => {
    rdAudio.volume = e.target.value / 100;
    clearTimeout(vt);
    vt = setTimeout(() => fetch('/api/radio/last', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ volume: rdAudio.volume }) }).catch(() => {}), 600);
  });
  // Kendi adresini ekle
  const dlg = $rd('rd-dlg');
  $rd('rd-add-btn').addEventListener('click', () => { $rd('rd-add-name').value = ''; $rd('rd-add-url').value = ''; dlg.classList.remove('hidden'); $rd('rd-add-url').focus(); });
  $rd('rd-add-cancel').addEventListener('click', () => dlg.classList.add('hidden'));
  $rd('rd-add-save').addEventListener('click', async () => {
    const url = $rd('rd-add-url').value.trim();
    const name = $rd('rd-add-name').value.trim() || url.replace(/^https?:\/\//, '').split('/')[0];
    try {
      const r = await fetch('/api/radio/custom', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, url }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      rd.favs = j.favorites;
      dlg.classList.add('hidden');
      rd.view = 'fav'; rd.q = ''; $rd('rd-search').value = '';
      rdShowView(); rdRenderTiles();
      rdPlay(j.station);
    } catch (e) { showToast('Eklenemedi: ' + e.message); }
  });

  rdAudio.addEventListener('playing', () => { rd.retries = rd.direct ? rd.retries : 0; rdStatus(''); rdSyncButtons(); rdMediaSession(); rdPollNow(); });
  rdAudio.addEventListener('waiting', () => { if (rd.want) rdStatus('Arabelleğe alınıyor…'); });
  rdAudio.addEventListener('pause', rdSyncButtons);
  rdAudio.addEventListener('error', () => { if (rdAudio.getAttribute('src')) rdFail(); });
  rdAudio.addEventListener('ended', () => rdFail());   // canlı yayında "bitti" = bağlantı koptu
  rdAudio.addEventListener('stalled', () => { if (rd.want) rdStatus('Yayın bekleniyor…'); });
  rdAudio.addEventListener('play', () => {
    rdSyncButtons();
    document.querySelectorAll('video, audio').forEach(m => { if (m !== rdAudio && !m.paused) m.pause(); });
  });
  // Başka bir şey çalmaya başlarsa radyo dursun
  document.addEventListener('play', e => {
    if (e.target.id === 'bg-audio' && !bg) return;   // iPhone'un sessiz hazırlama sesi
    if (e.target !== rdAudio && e.target instanceof HTMLMediaElement && (rd.want || !rdAudio.paused)) rdStop();
  }, true);
  rd.nowTimer = setInterval(rdPollNow, 8000);
  rdLoadState();
}

// iPhone: "Sıradaki" / "Bölümler" düğmesi listeyi açar-kapatır (ekran küçük: liste ile kitaplar/şarkılar yer değiştirir)
document.querySelectorAll('.mq-toggle').forEach(h => h.addEventListener('click', () => {
  const lay = h.closest('.mu-layout');
  lay.classList.toggle('mq-open');
  const cur = lay.querySelector('#bk-chapters .playing, #mu-queue .playing');
  if (cur && lay.classList.contains('mq-open')) cur.scrollIntoView({ block: 'center' });
}));
// Başka bir kitap/şarkı seçilince liste görünümüne dön
document.addEventListener('click', e => {
  const card = e.target.closest('.bk-card, #mu-list .mu-item');
  if (card) { const lay = card.closest('.mu-layout'); if (lay) lay.classList.remove('mq-open'); }
});

// ===== Ayarlar (⚙, sekmelerin en sağında): sürüm ve büyük kumanda açık/kapalı =====
// TV uygulamasının kendi ⚙ düğmesi var; orada eklenmez.
(function settingsPanel() {
  if (currentPlatform === 'tv') return;
  const bar = document.querySelector('.tab-bar');
  const btn = document.createElement('button');
  btn.id = 'app-settings-btn';
  btn.className = 'tab-btn';
  btn.title = 'Ayarlar';
  btn.textContent = '⚙';
  bar.appendChild(btn);
  const dlg = document.createElement('div');
  dlg.id = 'app-settings';
  dlg.className = 'mu-dlg hidden';
  dlg.innerHTML = `<div class="mu-dlg-box set-box">
      <h3>Ayarlar</h3>
      <div class="set-row"><span>Büyük kumanda (Müzik / Radyo)</span><button id="set-car" class="set-tog"></button></div>
      <div class="mu-dlg-hint">Şarkı ya da radyo çalarken sekmeyi kaplayan dev ⏮ ▶ ⏭ düğmeleri. Bu tarayıcı için geçerlidir.</div>
      <div class="set-row set-preview"><span>Tesla görünümü (önizleme)</span><button id="set-preview" class="set-tog"></button></div>
      <div class="mu-dlg-hint set-preview">Mac'te Tesla ekranının nasıl göründüğünü görmek için. Sürüş modu ve direksiyon burada çalışmaz.</div>
      <div class="set-row"><span>Sürüm</span><span id="set-version" class="set-val">…</span></div>
      <div class="mu-dlg-actions"><button id="set-close" class="mu-primary">Kapat</button></div>
    </div>`;
  document.body.appendChild(dlg);
  const carOn = () => { let v = null; try { v = localStorage.getItem('tp-car-remote'); } catch {} return v === '1' || (v !== '0' && (currentPlatform === 'tesla' || document.body.classList.contains('tesla-preview'))); };
  const tog = dlg.querySelector('#set-car');
  const paint = () => { const on = carOn(); tog.textContent = on ? 'Açık' : 'Kapalı'; tog.classList.toggle('on', on); };
  const pv = dlg.querySelector('#set-preview');
  const pvOn = () => document.body.classList.contains('tesla-preview');
  if (currentPlatform !== 'desktop') dlg.querySelectorAll('.set-preview').forEach(x => x.remove());
  const paintPv = () => { if (pv.isConnected) { pv.textContent = pvOn() ? 'Açık' : 'Kapalı'; pv.classList.toggle('on', pvOn()); } };
  pv.addEventListener('click', () => {
    try { if (pvOn()) localStorage.removeItem('tp-tesla-preview'); else localStorage.setItem('tp-tesla-preview', '1'); } catch {}
    setTimeout(() => location.reload(), 200);
  });
  tog.addEventListener('click', () => {
    try { localStorage.setItem('tp-car-remote', carOn() ? '0' : '1'); } catch {}
    paint();
    setTimeout(() => location.reload(), 300);   // görünüm baştan kurulsun
  });
  btn.addEventListener('click', () => { paint(); paintPv(); dlg.classList.remove('hidden'); });
  dlg.querySelector('#set-close').addEventListener('click', () => dlg.classList.add('hidden'));
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.classList.add('hidden'); });
  fetch('/api/version').then(r => r.json()).then(d => {
    if (d && d.version) dlg.querySelector('#set-version').textContent = d.version.replace(/^(\d{4}-\d\d-\d\d)-/, '$1 · ');
  }).catch(() => {});
})();

// ===================== Araç kumandası: Müzik ve Radyo için büyük ekran (Tesla) =====================
// Tesla tarayıcısı küçük pencerede açıldığında normal düğmeler çok küçük kalıyor ve direksiyon medya tuşları
// tarayıcıya gelmiyor. Bu görünüm sekmenin tamamını kaplar: dev ⏮ ▶ ⏭ düğmeleri, kapak/logo, ad,
// sağa-sola kaydırarak değiştirme; radyoda favoriler büyük kutucuklar. "☰ Liste" ile normal görünüme dönülür.
// Tesla dışındaki cihazlarda ?buyuk=1 ile denenebilir (?buyuk=0 kapatır).
(function carRemote() {
  const q = new URLSearchParams(location.search).get('buyuk');
  try { if (q === '1') localStorage.setItem('tp-car-remote', '1'); else if (q === '0') localStorage.removeItem('tp-car-remote'); } catch {}
  let pref = null;
  try { pref = localStorage.getItem('tp-car-remote'); } catch {}
  const teslaLook = currentPlatform === 'tesla' || document.body.classList.contains('tesla-preview');
  if (pref === '0' || (!teslaLook && pref !== '1')) return;   // Ayarlar'dan kapatılabilir
  document.body.classList.add('car-remote-on');

  const isMusic = kind => kind === 'music';
  const hasMedia = kind => isMusic(kind) ? muCurrent() >= 0 : !!rd.cur;
  const playing = kind => isMusic(kind) ? !muAudio.paused && !!muAudio.getAttribute('src') : (rdActive() || (rd.want && !!rd.cur));
  const act = (kind, what) => {
    if (what === 'play') return (isMusic(kind) ? $mu('mu-play') : $rd('rd-play')).click();
    const dir = what === 'next' ? 1 : -1;
    if (isMusic(kind)) { if (dir > 0) muNext(false); else muPrev(); }
    else rdStep(dir);
  };
  // Kullanıcı listeyi mi istiyor? (sekme başına, bu tarayıcıda hatırlanır)
  const wantList = { music: false, radio: false };
  try { Object.assign(wantList, JSON.parse(localStorage.getItem('tp-car-list') || '{}')); } catch {}
  const saveWant = () => { try { localStorage.setItem('tp-car-list', JSON.stringify(wantList)); } catch {} };

  const els = {};
  function build(kind) {
    const tab = document.getElementById(kind);
    const ov = document.createElement('div');
    ov.className = 'car-rc hidden';
    ov.innerHTML = `
      <div class="car-top">
        <button class="car-list-btn">☰ Liste</button>
        <div class="car-status"></div>
        ${isMusic(kind) ? '<button class="car-mode car-shuffle"></button><button class="car-mode car-repeat"></button>' : ''}
      </div>
      <div class="car-now">
        <div class="car-cover">${isMusic(kind) ? '🎵' : '📻'}</div>
        <div class="car-info">
          <div class="car-title"></div>
          <div class="car-sub"></div>
        </div>
      </div>
      ${isMusic(kind) ? '<div class="car-prog"><span class="car-cur">0:00</span><div class="car-bar"><i></i></div><span class="car-dur">0:00</span></div>' : '<div class="car-favs"></div>'}
      <div class="car-ctl">
        <button class="car-btn car-prev">${ICO.prev}</button>
        <button class="car-btn car-play">${ICO.play}</button>
        <button class="car-btn car-next">${ICO.next}</button>
      </div>`;
    tab.appendChild(ov);
    // Liste görünümündeyken geri dönmek için büyük düğme
    const back = document.createElement('button');
    back.className = 'car-open-btn hidden';
    back.innerHTML = `${ICO.play}<span>Büyük kumanda</span>`;
    tab.appendChild(back);
    const e = els[kind] = { tab, ov, back, title: ov.querySelector('.car-title'), sub: ov.querySelector('.car-sub'),
      cover: ov.querySelector('.car-cover'), play: ov.querySelector('.car-play'), status: ov.querySelector('.car-status'),
      favs: ov.querySelector('.car-favs'), bar: ov.querySelector('.car-bar i'), cur: ov.querySelector('.car-cur'), dur: ov.querySelector('.car-dur') };
    ov.querySelector('.car-prev').addEventListener('click', () => { act(kind, 'prev'); setTimeout(sync, 50); });
    ov.querySelector('.car-next').addEventListener('click', () => { act(kind, 'next'); setTimeout(sync, 50); });
    e.play.addEventListener('click', () => { act(kind, 'play'); setTimeout(sync, 50); });
    ov.querySelector('.car-list-btn').addEventListener('click', () => { wantList[kind] = true; saveWant(); sync(); });
    if (isMusic(kind)) {
      ov.querySelector('.car-shuffle').addEventListener('click', () => { $mu('mu-shuffle').click(); sync(); });
      ov.querySelector('.car-repeat').addEventListener('click', () => { $mu('mu-repeat').click(); sync(); });
    }
    back.addEventListener('click', () => { wantList[kind] = false; saveWant(); sync(); });
    // Kapak/ad alanında sağa-sola kaydırma: sonraki / önceki
    const now = ov.querySelector('.car-now');
    let sx = null, sy = 0;
    now.addEventListener('pointerdown', ev => { sx = ev.clientX; sy = ev.clientY; });
    now.addEventListener('pointerup', ev => {
      if (sx === null) return;
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      sx = null;
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) { act(kind, dx < 0 ? 'next' : 'prev'); setTimeout(sync, 50); }
    });
    now.addEventListener('pointercancel', () => { sx = null; });
  }
  build('music');
  build('radio');

  const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const bgOf = el => (el && el.classList.contains('has-img') && el.style.backgroundImage) || '';
  let favSig = '';
  function renderFavs() {
    const box = els.radio.favs;
    const sig = rd.favs.map(f => f.id || f.url).join('|') + '#' + (rd.cur ? (rd.cur.id || rd.cur.url) : '');
    if (sig === favSig) return;
    favSig = sig;
    box.innerHTML = '';
    if (!rd.favs.length) { box.innerHTML = '<div class="car-empty">Favori radyo yok — ☰ Liste\'den ☆ ile ekle</div>'; return; }
    rd.favs.forEach(s => {
      const b = document.createElement('button');
      const on = rd.cur && (rd.cur.id === s.id || rd.cur.url === s.url);
      b.className = 'car-fav' + (on ? ' playing' : '');
      const ic = document.createElement('div');
      ic.className = 'car-fav-ico';
      ic.textContent = '📻';
      const url = rdLogoUrl(s);
      if (url) { const img = new Image(); img.onload = () => { ic.textContent = ''; ic.style.backgroundImage = `url("${url}")`; ic.classList.add('has-img'); }; img.src = url; }
      const nm = document.createElement('span');
      nm.textContent = s.name || '';
      b.append(ic, nm);
      b.addEventListener('click', () => { rdPlay(s); setTimeout(sync, 50); });
      box.appendChild(b);
      if (on) setTimeout(() => { try { b.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch {} }, 0);
    });
  }

  function sync() {
    ['music', 'radio'].forEach(kind => {
      const e = els[kind];
      const show = hasMedia(kind) && !wantList[kind];
      e.ov.classList.toggle('hidden', !show);
      e.back.classList.toggle('hidden', show || !hasMedia(kind));
      if (!show) return;
      const p = playing(kind);
      const ico = p ? (isMusic(kind) ? 'pause' : 'stop') : 'play';
      if (e.play.dataset.ico !== ico) { e.play.innerHTML = ICO[ico]; e.play.dataset.ico = ico; }
      e.play.classList.toggle('on', p);
      if (isMusic(kind)) {
        e.title.textContent = $mu('mu-title').textContent;
        e.sub.textContent = $mu('mu-sub').textContent;
        const bg = bgOf($mu('mu-cover'));
        if (e.cover.dataset.bg !== bg) { e.cover.dataset.bg = bg; e.cover.style.backgroundImage = bg; e.cover.classList.toggle('has-img', !!bg); }
        const d = muAudio.duration;
        e.cur.textContent = fmt(muAudio.currentTime);
        e.dur.textContent = isFinite(d) ? fmt(d) : '0:00';
        e.bar.style.width = (isFinite(d) && d > 0 ? Math.min(100, muAudio.currentTime / d * 100) : 0) + '%';
        e.status.textContent = '';
        const sh = e.ov.querySelector('.car-shuffle'), rp = e.ov.querySelector('.car-repeat');
        const shHtml = ICO.shuffle + '<span>' + (mu.shuffle ? 'Karışık' : 'Sırayla') + '</span>';
        if (sh.innerHTML !== shHtml) sh.innerHTML = shHtml;
        sh.classList.toggle('on', !!mu.shuffle);
        const rpHtml = ICO[mu.repeat === 'one' ? 'repeat1' : 'repeat'] + '<span>' + (mu.repeat === 'one' ? 'Bu şarkı' : mu.repeat === 'off' ? 'Tekrar yok' : 'Tekrarla') + '</span>';
        if (rp.innerHTML !== rpHtml) rp.innerHTML = rpHtml;
        rp.classList.toggle('on', mu.repeat !== 'off');
      } else {
        e.title.textContent = rd.cur ? rd.cur.name : '';
        e.sub.textContent = $rd('rd-song').textContent || $rd('rd-sub').textContent;
        const bg = bgOf($rd('rd-logo'));
        if (e.cover.dataset.bg !== bg) { e.cover.dataset.bg = bg; e.cover.style.backgroundImage = bg; e.cover.classList.toggle('has-img', !!bg); }
        e.status.textContent = $rd('rd-status').textContent;
        renderFavs();
      }
    });
  }
  window.carRemoteSync = sync;
  ['play', 'pause', 'playing', 'emptied', 'loadedmetadata'].forEach(ev => {
    muAudio.addEventListener(ev, sync);
    rdAudio.addEventListener(ev, sync);
  });
  setInterval(() => { const t = tvActiveTab(); if (t && (t.id === 'music' || t.id === 'radio')) sync(); }, 700);
  document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => setTimeout(sync, 30)));
  // Listeden şarkı/radyo seçilince büyük kumandaya geç
  document.addEventListener('click', ev => {
    const pick = ev.target.closest('#mu-list .mu-item[data-track], #mu-queue .mu-item, #rd-list .rd-row > .mu-item, #rd-tiles .rd-tile');
    if (!pick) return;
    const kind = pick.closest('#music') ? 'music' : 'radio';
    setTimeout(() => { if (hasMedia(kind)) { wantList[kind] = false; saveWant(); sync(); } }, 120);
  });
  sync();
})();

// Direksiyon tekerleği / ok tuşları: Müzik'te şarkı, Radyo'da istasyon değiştirir
// (canlı TV'deki kanal değiştirmeyle aynı yol; Tesla dışındaki cihazlarda yalnızca ?tus=1 ile).
if ((currentPlatform === 'tesla' && !steerOtherDevice) || steerTest) {
  const audioTarget = () => {
    const t = tvActiveTab();
    const id = t && t.id;
    if (id === 'music' && muCurrent() >= 0) return 'music';
    if (id === 'radio' && rd.cur) return 'radio';
    if (liveChannelPlaying() && !musicActive()) return '';   // canlı TV: mevcut kanal değiştirme çalışsın
    if (rdActive()) return 'radio';
    if (musicActive()) return 'music';
    return '';
  };
  const stepAudio = (kind, dir, how) => {
    if (kind === 'music') { if (dir > 0) muNext(false); else muPrev(); }
    else rdStep(dir);
    setTimeout(() => {
      const name = kind === 'music' ? (muCurrent() >= 0 ? muTitle(muCurrent()) : '') : (rd.cur ? rd.cur.name : '');
      showToast((dir > 0 ? '⏭ ' : '⏮ ') + name);
      if (window.carRemoteSync) window.carRemoteSync();
    }, 60);
    dbg(`direksiyon: ${how} -> ${kind} ${dir}`);
  };
  let lastStep = 0;
  window.addEventListener('wheel', e => {
    const kind = audioTarget();
    if (!kind) return;
    // Parmakla kaydırılan liste içindeyse dokunma (Tesla'da tekerlek olayı yalnızca direksiyondan gelir)
    if (e.target.closest && e.target.closest('.mu-dlg')) return;
    if (e.target.closest && e.target.closest('#mu-list, #rd-list, #mu-queue, #rd-tiles') && !document.body.classList.contains('car-remote-on')) return;
    if (Math.abs(e.deltaY) < Math.abs(e.deltaX) || !e.deltaY) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const now = Date.now();
    if (now - lastStep < 450) return;
    lastStep = now;
    stepAudio(kind, e.deltaY > 0 ? 1 : -1, 'tekerlek');
  }, { passive: false, capture: true });
  document.addEventListener('keydown', e => {
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    const dir = { ArrowDown: 1, PageDown: 1, ArrowRight: 1, MediaTrackNext: 1, ArrowUp: -1, PageUp: -1, ArrowLeft: -1, MediaTrackPrevious: -1 }[e.key];
    const kind = audioTarget();
    if (e.key === 'MediaPlayPause' && kind) { e.preventDefault(); (kind === 'music' ? $mu('mu-play') : $rd('rd-play')).click(); return; }
    if (!dir || !kind) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stepAudio(kind, dir, 'tuş ' + e.key);
  }, true);
}

// ===================== Tesla medya kartı (sol alttaki oynatıcı) =====================
// Tesla'nın medya kartı ve direksiyondaki ⏮ ⏭ tuşları tarayıcının "şimdi çalıyor" bilgisine (Media Session) bağlı.
// Sürüş modunda canlı TV / film sesi Web Audio ile çalıyor; ortada çalan bir <audio> olmadığı için kart son çalan
// radyoyu/şarkıyı gösteriyor, ⏭ de radyoyu açıyordu. Sürüş modunda sessiz bir <audio> döngüde çalar:
// kart kanalın adını gösterir, ⏮ ⏭ kanal değiştirir, ⏸ ▶ yayını durdurur/açar.
var msKeepEl = null, msKeepTimer = null, msKeepTitle = '', driveLivePaused = null;
function msKeepUrl() {
  // 10 sn, 8 kHz, 16 bit, neredeyse sessiz (tam sıfır ses bazı tarayıcılarda "medya" sayılmıyor)
  const rate = 8000, n = rate * 10, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, t) => [...t].forEach((c, k) => v.setUint8(o + k, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let k = 0; k < n; k++) v.setInt16(44 + k * 2, (k & 1) ? 1 : -1, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
function msKeepMeta() {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: msKeepTitle || 'Tesla Player', artist: movie.active ? 'Film' : 'Canlı TV',
      album: 'Tesla Player', artwork: [{ src: new URL('/icon-192.png', location.href).href, sizes: '192x192', type: 'image/png' }] });
    navigator.mediaSession.playbackState = 'playing';
  } catch {}
}
function msKeepStart(title) {
  if (currentPlatform !== 'tesla') return;
  clearTimeout(msKeepTimer);
  msKeepTitle = String(title || '').replace('★', '').trim();
  driveLivePaused = movie.active ? null : false;
  if (!msKeepEl) {
    msKeepEl = document.createElement('audio');
    msKeepEl.id = 'ms-keep';
    msKeepEl.loop = true;
    msKeepEl.src = msKeepUrl();
    msKeepEl.addEventListener('playing', msKeepMeta);
    document.body.appendChild(msKeepEl);
  }
  if (msKeepEl.paused) msKeepEl.play().catch(e => dbg('medya kartı: sessiz ses açılamadı ' + (e && e.name)));
  else msKeepMeta();
}
// driveStart da önce driveStop çağırıyor: kanal değişirken kart kapanıp açılmasın diye biraz beklenir
function msKeepStop() {
  clearTimeout(msKeepTimer);
  msKeepTimer = setTimeout(() => {
    if (drivePlayer || !msKeepEl || msKeepEl.paused) return;
    msKeepEl.pause();
    try { navigator.mediaSession.playbackState = 'paused'; } catch {}
  }, 1500);
}
// Karttan ⏸: canlı yayını durdur (▶ aynı kanalı yeniden açar)
function driveLivePause() {
  driveLivePaused = true;
  playToken++;
  driveStop();
  setStatus('Duraklatıldı — ▶ ile devam');
  clearTimeout(msKeepTimer);
  if (msKeepEl) msKeepEl.pause();
  try { navigator.mediaSession.playbackState = 'paused'; } catch {}
}
// Hangi şey çalıyorsa kart onun durumunu göstersin (oynuyor / duraklatıldı)
['play', 'pause'].forEach(ev => document.addEventListener(ev, e => {
  const el = e.target;
  if (!(el instanceof HTMLMediaElement) || el.id === 'bg-audio') return;
  setTimeout(() => {
    const any = [...document.querySelectorAll('video, audio')].some(m => !m.paused && m.id !== 'bg-audio');
    try { navigator.mediaSession.playbackState = any || drivePlayer ? 'playing' : 'paused'; } catch {}
  }, 0);
}, true));
