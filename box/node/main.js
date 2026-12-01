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
require(path.join(__dirname, 'server.js'));
