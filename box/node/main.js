// Tesla Player Box: Android uygulamasının içindeki Node'un başlangıç dosyası.
// Android tarafı ortam ayarlarını bir JSON dosyasına yazar ve yolunu ilk argüman olarak verir.
'use strict';
const fs = require('fs');
const path = require('path');

const envFile = process.argv[2];
if (envFile) {
  try {
    const env = JSON.parse(fs.readFileSync(envFile, 'utf-8'));
    for (const [k, v] of Object.entries(env)) if (v != null) process.env[k] = String(v);
  } catch (e) {
    console.error('Kutu ortam dosyası okunamadı:', e.message);
  }
}
// Android'de /tmp yok: geçici dosyalar uygulamanın önbellek klasörüne
for (const k of ['TMPDIR', 'TP_TMPDIR']) {
  if (process.env[k]) { try { fs.mkdirSync(process.env[k], { recursive: true }); } catch {} }
}
if (process.env.DATA_DIR) {
  try { fs.mkdirSync(process.env.DATA_DIR, { recursive: true }); } catch {}
}
process.chdir(__dirname);

// ---- Hata kaydı ----
// Sunucu açılamazsa ya da çalışırken beklenmeyen bir hata olursa: hata data/crash.log'a yazılır.
// Açılışta hata olursa aynı porttan basit bir sayfa hatayı gösterir (kutu ekranı olmadan da görülebilsin).
const CRASH = path.join(process.env.DATA_DIR || __dirname, 'crash.log');
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function logCrash(kind, e) {
  const text = `[${stamp()}] ${kind}: ${e && e.stack ? e.stack : String(e)}\n`;
  console.error(text);
  try {
    let old = ''; try { old = fs.readFileSync(CRASH, 'utf-8'); } catch {}
    fs.writeFileSync(CRASH, (old + text).slice(-60000));
  } catch {}
}
let started = false;
// Çalışırken oluşan hata sunucuyu kapatmasın (kayda geçsin); açılışta oluşan hata yedek sayfayı açar
process.on('uncaughtException', e => { logCrash(started ? 'Beklenmeyen hata' : 'Açılış hatası', e); if (!started) fallback(e); });
process.on('unhandledRejection', e => logCrash('Yakalanmamış söz (promise)', e));

let fallbackOn = false;
function fallback(err) {
  if (fallbackOn) return;
  fallbackOn = true;
  const http = require('http');
  const port = Number(process.env.PORT) || 8080;
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const srv = http.createServer((req, res) => {
    let log = ''; try { log = fs.readFileSync(CRASH, 'utf-8'); } catch {}
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tesla Player Box – hata</title>
<body style="background:#111;color:#eee;font:17px system-ui;padding:20px;max-width:1100px;margin:auto">
<h2 style="color:#ff8a8a">Tesla Player sunucusu açılamadı</h2>
<p>Bu sayfanın ekran görüntüsünü gönder. Kutudaki <b>Tesla Player Box</b> uygulamasında <b>Güncellemeleri denetle</b> ile düzeltilmiş sürüm kurulabilir.</p>
<pre style="white-space:pre-wrap;background:#1c1c1c;padding:14px;border-radius:10px;font-size:14px">${esc(err && err.stack ? err.stack : err)}</pre>
<h3>Hata kaydı</h3><pre style="white-space:pre-wrap;background:#1c1c1c;padding:14px;border-radius:10px;font-size:13px;color:#aaa">${esc(log.slice(-15000))}</pre>
<p style="color:#888">Node ${esc(process.version)} · ${esc(process.platform)}/${esc(process.arch)}</p></body>`);
  });
  srv.on('error', () => {});
  srv.listen(port, '0.0.0.0');
}

try {
  require(path.join(__dirname, 'server.js'));
  // server.js dinlemeye başlayınca açılış bitmiş sayılır (kısa bir süre sonra)
  setTimeout(() => { started = true; }, 15000);
} catch (e) {
  logCrash('Açılış hatası', e);
  fallback(e);
}
