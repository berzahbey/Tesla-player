'use strict';
// Kutunun kendi AirPlay alıcısı: iPhone'un "Ekran Yansıtma" listesinde "dedplay" olarak görünür,
// görüntü /airplay sayfasında (Mac / Tesla tarayıcısı) gösterilir. Yalnızca kutuda (TP_BOX=1) kurulur.
//
//  iPhone → AirPlayReceiver (Java + cpp/airplay, 127.0.0.1:8082) → H.264 → buradaki ffmpeg → JPEG → tarayıcı
//                                                                  → AAC-ELD → ffmpeg → ham PCM → tarayıcı
//
//  Telefonda YouTube'un içindeki AirPlay simgesi (ayrı anahtar, "video"): görüntü telefondan gelmez. Telefon yalnızca
//  video listesini verir, sayfa videoyu internetten (kutu üzerinden) kendisi oynatır, telefon kumanda olur.
//
//  - Listede görünme (mDNS duyurusu) burada yapılır: Android'in kendi duyurusu kutunun hotspot'unu ağ saymıyor.
//    Hotspot'ta ve kutunun bağlı olduğu Wi-Fi'da birlikte duyurulur.
//  - iPhone anahtar kareyi yalnızca başta (ve ekran dönünce) yolladığından H.264 doğrudan tarayıcıya verilmez:
//    sonradan açılan sayfa hiç görüntü alamazdı. ffmpeg sürekli çözer, sayfa JPEG'leri sırayla ister.
//  - Her kare ve ses parçası iPhone'un zaman damgasıyla gider; sayfa ikisini de o saate göre çalar. Kareler Wi-Fi'da
//    düzensiz gelir (40 yerine 15-200 ms arayla), geldiği anda çizilirse görüntü takılıyor.

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const MDNS_ADDR = '224.0.0.251', MDNS_PORT = 5353;
const T = { A: 1, PTR: 12, TXT: 16, SRV: 33 };
const IN = 1, FLUSH = 0x8001;                       // FLUSH: "eski kaydı unut" işaretli IN
const AUD = Buffer.from([0, 0, 0, 1, 9, 0xf0]);     // kare sonu işareti: ffmpeg kareyi sonrakini beklemeden çözer
const MAX_FRAMES = 40;                              // sayfaların alması için tutulan son kareler (~1,5 sn)
const MAX_BEHIND = 8;                               // sayfa bundan çok gerideyse kareler seyreltilerek verilir
const MAX_PENDING = 24 * 1024 * 1024;

// ---- mDNS paketi ----
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
function label(s) {
  const b = Buffer.from(s, 'utf8');
  if (!b.length || b.length > 63) throw new Error('mDNS adı uygun değil: ' + s);
  return Buffer.concat([Buffer.from([b.length]), b]);
}
const encodeName = labels => Buffer.concat([...labels.map(label), Buffer.from([0])]);
function txtData(obj) {
  const bufs = Object.keys(obj).map(k => {
    const b = Buffer.from(k + '=' + obj[k], 'utf8');
    if (b.length > 255) throw new Error('mDNS TXT çok uzun: ' + k);
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return bufs.length ? Buffer.concat(bufs) : Buffer.from([0]);
}
/** adv: AirPlayReceiver /status cevabı {name, raopName, port, airplayTxt, raopTxt}. bye: "listeden sil" paketi */
function buildAnnounce(adv, ip, bye) {
  const host = ['teslaplayer-' + String(adv.airplayTxt.deviceid).replace(/:/g, '').slice(-6), 'local'];
  const ttl = n => (bye ? 0 : n);
  const recs = [];
  const service = (type, inst, txt) => {
    const full = [inst, type, '_tcp', 'local'];
    recs.push([[type, '_tcp', 'local'], T.PTR, IN, ttl(4500), encodeName(full)]);
    recs.push([full, T.SRV, FLUSH, ttl(120), Buffer.concat([u16(0), u16(0), u16(adv.port), encodeName(host)])]);
    recs.push([full, T.TXT, FLUSH, ttl(4500), txtData(txt)]);
  };
  service('_airplay', adv.name, adv.airplayTxt);
  service('_raop', adv.raopName, adv.raopTxt);
  recs.push([host, T.A, FLUSH, ttl(120), Buffer.from(ip.split('.').map(Number))]);
  return Buffer.concat([
    u16(0), u16(0x8400), u16(0), u16(recs.length), u16(0), u16(0),
    ...recs.map(([n, t, c, l, d]) => Buffer.concat([encodeName(n), u16(t), u16(c), u32(l), u16(d.length), d])),
  ]);
}

/**
 * Duyurunun yapılacağı adresler: kutunun hotspot'u ve bağlı olduğu Wi-Fi / kablolu ağ (ikisi birlikte açık olabilir).
 * Mobil veri (rmnet…) ve VPN (tun…) girmez: orada iPhone yok, üstelik onların adresi de 10.x olabiliyor.
 */
function localIps(ifs = os.networkInterfaces()) {
  const out = [];
  for (const name of Object.keys(ifs)) for (const a of ifs[name] || []) {
    if (a.family !== 'IPv4' || a.internal) continue;
    const lan = /^(wlan|swlan|ap|softap|wifi|eth|usb|rndis|br)/i.test(name) && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address);
    const hotspot = /^192\.168\.(43\.\d+|\d+\.1)$/.test(a.address);
    if ((lan || hotspot) && !out.includes(a.address)) out.push(a.address);
  }
  return out.sort((a, b) => /^192\.168\.43\./.test(b) - /^192\.168\.43\./.test(a));
}

/** H.264 parçasındaki SPS (görüntü biçimi) — yoksa null */
function findSps(b) {
  const end = Math.min(b.length - 4, 4096);         // biçim bilgisi hep parçanın başındadır
  for (let i = 0; i < end; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && (b[i + 3] & 31) === 7) {
      let e = b.indexOf(Buffer.from([0, 0, 1]), i + 3);
      if (e < 0) e = b.length;
      while (e > i + 3 && b[e - 1] === 0) e--;
      return b.subarray(i + 3, e);
    }
  }
  return null;
}

// ---- Ses paketlerini ffmpeg'e taşıyan en küçük Matroska (AAC-ELD'nin kendi dosya biçimi yok) ----
const mkSize = n => { const b = Buffer.alloc(8); b.writeUInt32BE(0x01000000); b.writeUInt32BE(n, 4); return b; };
const mk = (id, ...d) => { const b = Buffer.concat(d); return Buffer.concat([Buffer.from(id, 'hex'), mkSize(b.length), b]); };
const mkUint = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.round(n))); return b; };
const AUDIO_TYPES = {                                // AirPlay ses türü → Matroska adı, çözücü ayarı, paketteki örnek
  2: { codec: 'A_ALAC', conf: '00000160' + '0010280a0e0200ff' + '0000000000000000' + '0000ac44', samples: 352 },
  4: { codec: 'A_AAC', conf: '1210', samples: 1024 },
  8: { codec: 'A_AAC', conf: 'f8e85000', samples: 480 },   // AAC-ELD: ekran yansıtma hep bunu kullanır
};
function mkHeader(t) {
  const rate = Buffer.alloc(8); rate.writeDoubleBE(44100);
  return Buffer.concat([
    mk('1a45dfa3', mk('4282', Buffer.from('matroska')), mk('4287', mkUint(2)), mk('4285', mkUint(2))),
    Buffer.from('1853806701ffffffffffffff', 'hex'),  // Segment, uzunluğu belirsiz (canlı)
    mk('1549a966', mk('2ad7b1', mkUint(1e6)), mk('4d80', Buffer.from('tp')), mk('5741', Buffer.from('tp'))),
    mk('1654ae6b', mk('ae', mk('d7', mkUint(1)), mk('73c5', mkUint(1)), mk('83', mkUint(2)),
      mk('86', Buffer.from(t.codec)), mk('63a2', Buffer.from(t.conf, 'hex')), mk('e1', mk('b5', rate), mk('9f', mkUint(2))))),
  ]);
}
const mkBlock = (ms, d) => mk('1f43b675', mk('e7', mkUint(ms)), mk('a3', Buffer.from([0x81, 0, 0, 0x80]), d));

module.exports = function airplay(app, { ffSpawn, FFMPEG_BIN, PUBLIC_DIR, DATA_DIR, DEVICE_PORT, RECEIVER_PORT = 8082 }) {
  const CFG = path.join(DATA_DIR, 'airplay.json');
  let wanted = false;                 // kullanıcı açtı mı (kutu yeniden başlayınca da sürer)
  let videoOn = false;                // YouTube'un AirPlay simgesi de kabul edilsin mi
  let hd = true;                      // yansıtma 1080p (kapalı: 720p)
  try { const c = JSON.parse(fs.readFileSync(CFG, 'utf8')); wanted = !!c.on; videoOn = !!c.video; hd = c.hd !== false; } catch {}
  let adv = null;                     // alıcının son durumu
  let lastError = '';
  let announces = 0, queries = 0, iface = null;

  function call(port, method, p) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: p, timeout: 15000 }, res => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', d => { s += d; });
        res.on('end', () => {
          let j = {};
          try { j = JSON.parse(s); } catch {}
          if (res.statusCode !== 200) reject(new Error(j.error || 'Hata ' + res.statusCode)); else resolve(j);
        });
        res.on('error', reject);
      });
      r.on('timeout', () => r.destroy(new Error('Alıcı cevap vermiyor')));
      r.on('error', reject);
      r.end();
    });
  }

  // ---- Kopma günlüğü: her yansıtma/video neden ve ne zaman bitti (kutu yeniden başlasa da kalır) ----
  const ENDS = path.join(DATA_DIR, 'airplay-ends.json');
  let ends = [];
  try { ends = JSON.parse(fs.readFileSync(ENDS, 'utf8')); } catch {}
  async function noteEnd(what, why, since) {
    const e = { at: Date.now(), what, why, secs: Math.round((Date.now() - since) / 1000), log: [] };
    ends.push(e); ends = ends.slice(-10);
    await new Promise(r => setTimeout(r, 1500));    // alıcının günlüğü biraz sonra tamamlanıyor
    try { e.log = ((await call(RECEIVER_PORT, 'GET', '/status')).log || []).slice(-10); } catch (x) { e.log = ['alıcıya ulaşılamadı: ' + x.message]; }
    fs.writeFile(ENDS, JSON.stringify(ends), () => {});
  }

  // ---- Duyuru ----
  // Her ağa kendi adresiyle, ayrı soketten: iPhone hangi ağdaysa kutunun o ağdaki adresini öğrenir
  const socks = new Map();            // adres → soket
  let rx = null, sentAt = 0, announceTimer = null;
  function closeSock(ip) {
    const s = socks.get(ip);
    socks.delete(ip);
    try { s && s.close(); } catch {}
  }
  function closeSockets() {
    for (const ip of [...socks.keys()]) closeSock(ip);
    try { rx && rx.close(); } catch {}
    rx = null;
  }
  function openSock(ip) {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socks.set(ip, s);
    s.on('error', e => { lastError = 'Duyuru: ' + e.message; if (socks.get(ip) === s) closeSock(ip); });
    s.bind(0, () => {
      try { s.setMulticastTTL(255); s.setMulticastInterface(ip); } catch (e) { lastError = 'Duyuru: ' + e.message; }
      sendOn(ip, false);
    });
  }
  // iPhone'un aramasını duyarsak hemen cevap ver (duyamazsak da düzenli duyuru yetiyor)
  function listen() {
    try { rx && rx.close(); } catch {}
    const r = rx = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    r.on('error', () => { try { r.close(); } catch {} if (rx === r) rx = null; });
    r.on('message', b => {
      if (b.length < 12 || (b[2] & 0x80)) return;   // yalnızca sorular
      const q = b.toString('latin1');
      if (!q.includes('_airplay') && !q.includes('_raop')) return;
      queries++;
      if (Date.now() - sentAt > 300) send(false);   // evdeki her Apple cihazı sorar: art arda cevap yollama
    });
    r.bind(MDNS_PORT, () => { for (const ip of socks.keys()) try { r.addMembership(MDNS_ADDR, ip); } catch {} });
  }
  function sendOn(ip, bye, cb) {
    const s = socks.get(ip);
    if (!s || !adv || !adv.running) return cb && cb();
    try {
      s.send(buildAnnounce(adv, ip, bye), MDNS_PORT, MDNS_ADDR, e => { if (e) lastError = 'Duyuru: ' + e.message; cb && cb(); });
      if (!bye) announces++;
    } catch (e) { lastError = 'Duyuru: ' + e.message; cb && cb(); }
  }
  function send(bye, cb) {
    sentAt = Date.now();
    let left = socks.size;
    if (!left) return cb && cb();
    for (const ip of [...socks.keys()]) sendOn(ip, bye, () => { if (!--left && cb) cb(); });
  }
  function announce() {
    const ips = localIps();                         // hotspot ya da Wi-Fi kapanıp açılabilir: her seferinde bak
    iface = ips.join(', ') || null;
    if (!ips.length) return closeSockets();
    const gone = [...socks.keys()].filter(ip => !ips.includes(ip)), fresh = ips.filter(ip => !socks.has(ip));
    gone.forEach(closeSock);
    if (fresh.length < ips.length) send(false);
    fresh.forEach(openSock);
    if (gone.length || fresh.length || !rx) listen();
  }

  // ---- Görüntü ----
  let video = null;                   // alıcıya açık /video bağlantısı
  let ff = null, sps = null;
  let recent = [], seq = 0, live = false, liveAt = 0, ffStarts = 0, dropped = 0;
  let decodeMs = 0, sent = [], spare = 0, outN = 0;   // çözücüdeki kareler [{ at, pts }], çözülme süresi
  // İzleyen her sayfa birkaç isteği art arda açık tutar; her isteğe SIRADAKİ kare gider (kareler zamanında
  // çizilsin diye sayfada kısa bir tampon var, araları atlamak takılma demek). Çok geride kalan sayfa öne alınır.
  const viewers = new Map();          // sayfa kimliği → { given, waiting: [], at }
  function wake() {
    for (const v of viewers.values()) {
      if (!live) for (const w of v.waiting.splice(0)) w();
      else while (v.waiting.length && nextFor(v)) v.waiting.shift()();
    }
  }
  /** Bu sayfaya verilecek kare (yoksa null) */
  function nextFor(v) {
    if (!recent.length || v.given >= seq) return null;
    const first = recent[0].seq;
    if (v.given < 0) return recent[recent.length - 1];
    let n = v.given + 1;
    // Bağlantı yavaşsa tek seferde değil, birer ikişer atla: toplu atlama donma gibi görünüyor
    if (seq - n > MAX_BEHIND) n += Math.ceil((seq - n - MAX_BEHIND) / 2);
    return recent[Math.max(n, first) - first];
  }

  function stopDecoder() {
    const p = ff;
    ff = null; sps = null; sent = []; decodeMs = 0; spare = Infinity; outN = 0;
    if (p) { try { p.stdin.destroy(); } catch {} try { p.kill('SIGKILL'); } catch {} }
  }
  function startDecoder() {
    // Dikkat: "-fflags nobuffer" KULLANMA: ffmpeg ilk (tek!) anahtar kareyi atıyor, görüntü hiç gelmiyor.
    // "-threads 1" (ikisinde de): birden çok iş parçacığı son kareyi bekletiyor, durgun ekranda eski kare kalıyor.
    const p = ff = ffSpawn(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error',
      '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-threads', '1',
      '-f', 'h264', '-framerate', '30', '-i', 'pipe:0', '-an',
      '-vf', 'scale=out_range=pc,format=yuvj420p', '-fps_mode', 'passthrough',
      '-c:v', 'mjpeg', '-q:v', '5', '-threads', '1', '-f', 'image2pipe', '-flush_packets', '1', 'pipe:1']);
    ffStarts++;
    let buf = Buffer.alloc(0), from = 0;
    p.stdout.on('data', d => {
      if (ff !== p) return;
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      // JPEG'ler ardı ardına: FFD8 … FFD9 (veri içinde FFD9 geçmez)
      for (;;) {
        const e = buf.indexOf(Buffer.from([0xff, 0xd9]), from);
        if (e < 0) { from = Math.max(0, buf.length - 1); break; }
        const from1 = sent.shift() || { at: 0, pts: Date.now() };
        recent.push({ seq: ++seq, pts: from1.pts, data: Buffer.from(buf.subarray(0, e + 2)) });
        if (recent.length > MAX_FRAMES) recent.shift();
        buf = buf.subarray(e + 2); from = 0;
        if (from1.at) decodeMs += (Date.now() - from1.at - decodeMs) * 0.1;
        // ffmpeg bozuk bir kareyi yutarsa damgalar bir kare kayar. Kuyruk uzun süre hiç boşalmıyorsa fazlası odur.
        spare = Math.min(spare, sent.length);
        if (++outN >= 90) { if (spare > 0 && decodeMs < 300) sent.splice(0, spare); spare = Infinity; outN = 0; }
      }
      wake();
    });
    p.stderr.on('data', d => { const s = String(d).trim(); if (s) console.log('airplay ffmpeg: ' + s.slice(0, 300)); });
    p.stdin.on('error', () => {});
    p.on('error', e => { lastError = 'ffmpeg: ' + e.message; if (ff === p) stopDecoder(); });
    p.on('exit', code => { if (ff === p) { lastError = 'ffmpeg durdu (kod ' + code + ')'; stopDecoder(); } });
  }
  function onFrame(packet) {
    if (packet.length < 9) return;
    const pts = packet.readDoubleBE(0), b = packet.subarray(8);
    const s = findSps(b);
    if (s && (!ff || !sps || !s.equals(sps))) {     // başlangıç ya da ekran döndü: yeni boyut, yeni çözücü
      const keep = Buffer.from(s);
      stopDecoder();
      sps = keep;
      startDecoder();
    }
    if (!ff) { dropped++; return; }                 // anahtar kare gelmeden çözülemez
    if (ff.stdin.writableLength > MAX_PENDING) { lastError = 'Kutu görüntüyü yetiştiremedi'; dropped++; return stopDecoder(); }
    if (!live) { live = true; liveAt = Date.now(); if (gap) setPlayer(null, 'ekran yansıtmaya geçildi'); }
    sent.push({ at: Date.now(), pts });
    ff.stdin.write(Buffer.concat([b, AUD]));        // tek yazma: ayrı yazılınca ffmpeg bir kare geride kalıyor
  }
  function endMirror(why) {
    if (live) noteEnd('yansıtma', why || 'iPhone tarafı bitirdi', liveAt);
    live = false; recent = []; stopDecoder(); stopAudio(); wake();
  }

  // ---- Ses ----
  let af = null, afType = 0, afN = 0, afGain = 1, afStarts = 0;
  let afBase = null;                  // ses akışının 0. anına düşen iPhone zamanı (paket damgalarından, yumuşatılmış)
  const listeners = new Set();
  function stopAudio() {
    const p = af; af = null; afType = 0;
    if (p) { try { p.stdin.destroy(); } catch {} try { p.kill('SIGKILL'); } catch {} }
  }
  function startAudio(type, t) {
    const p = af = ffSpawn(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error',
      '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-f', 'matroska', '-i', 'pipe:0', '-vn',
      '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 's16le', '-flush_packets', '1', 'pipe:1']);
    afType = type; afN = 0; afBase = null; afStarts++;
    let rest = Buffer.alloc(0), samples = 0;
    p.stdout.on('data', d => {
      if (af !== p) return;
      const b = rest.length ? Buffer.concat([rest, d]) : d;
      const use = b.length - (b.length % 4);
      rest = Buffer.from(b.subarray(use));
      const pts = (afBase || 0) + samples / 48;
      samples += use / 4;
      if (!use || !listeners.size) return;
      // Sayfaya: [uzunluk 4][zaman ms, double 8][PCM]
      const out = Buffer.alloc(12 + use);
      out.writeUInt32BE(use); out.writeDoubleBE(pts, 4);
      if (afGain >= 1) b.copy(out, 12, 0, use);
      else for (let i = 0; i < use; i += 2) out.writeInt16LE(Math.round(b.readInt16LE(i) * afGain), 12 + i);
      // Yavaş bağlantıda ses birikmesin: ~1 sn'den fazlası bekliyorsa bu parça atlanır
      for (const r of listeners) if (r.writableLength < 200000) r.write(out);
    });
    p.stderr.on('data', d => { const s = String(d).trim(); if (s) console.log('airplay ses: ' + s.slice(0, 300)); });
    p.stdin.on('error', () => {});
    p.on('error', e => { lastError = 'ses: ' + e.message; if (af === p) stopAudio(); });
    p.on('exit', () => { if (af === p) stopAudio(); });
    p.stdin.write(mkHeader(t));
  }
  function onAudio(b) {
    if (b.length < 11) return;
    const pts = b.readDoubleBE(0), type = b[8], t = AUDIO_TYPES[type];
    if (!t) return;
    afGain = b[9] / 255;
    if (af && afType !== type) stopAudio();
    if (!af) startAudio(type, t);
    if (af.stdin.writableLength > 1024 * 1024) return stopAudio();
    const at = afN++ * t.samples / 44.1, base = pts - at;
    afBase = afBase == null || Math.abs(base - afBase) > 150 ? base : afBase + (base - afBase) * 0.05;
    af.stdin.write(mkBlock(at, b.subarray(10)));
  }

  // ---- AirPlay video (YouTube simgesi) ----
  // player: telefonun istediği durum. Sayfa /player isteğiyle kendi konumunu bildirir, karşılığında bunu alır;
  // istek bir komut gelene kadar kısa süre açık kalır, böylece duraklat/sar hemen işler.
  let player = null, playerN = 0, cmdN = 0, playerWait = [], videoNote = '';
  const mediaKey = crypto.randomBytes(16);
  const sign = u => crypto.createHmac('sha256', mediaKey).update(u).digest('hex').slice(0, 24);
  const b64 = s => Buffer.from(s, 'utf8').toString('base64url');
  const unb64 = s => Buffer.from(String(s || ''), 'base64url').toString('utf8');
  const isList = u => /\.m3u8(\?|$)/i.test(u);
  function bump() { cmdN++; for (const w of playerWait.splice(0)) w(); }
  // gap: telefon videoyu durdurdu ama sıradakini (reklamdan sonra videoyu) yollayabilir; bu sürede sayfa oynatıcıda kalır
  let gap = null;
  function setPlayer(p, why, gapMs) {
    const began = player ? player.began : gap && gap.began;
    if (!p && began == null) return;
    if (gap) { clearTimeout(gap.timer); gap = null; }
    if (p && began != null) p.began = began;    // araya giren reklam aynı izlemenin parçası
    if (!p && gapMs) gap = { began, timer: setTimeout(() => setPlayer(null, why), gapMs) };
    else if (!p) noteEnd('video', why || 'alıcı kapandı', began);
    player = p; bump();
  }
  function onCommand(c) {
    if (c.cmd === 'play') {
      const u = new URL(c.url);
      videoNote = '';
      setPlayer({
        id: ++playerN, item: c.item || 0, ended: 0, src: mediaUrl(u.href), list: isList(u.pathname), start: c.pos > 0 ? c.pos : 0,
        seekN: 0, seek: 0, rateN: 0, rate: 1, volume: 255, page: '', at: Date.now(), began: Date.now(),
      });
    } else if (!player) return;
    else if (c.cmd === 'scrub') { player.seekN++; player.seek = c.pos; bump(); }
    else if (c.cmd === 'rate') { player.rateN++; player.rate = c.rate; bump(); }
    else if (c.cmd === 'volume') { player.volume = c.volume; bump(); }
    else if (c.cmd === 'stop') setPlayer(null, 'iPhone tarafı durdurdu', player.ended ? 15000 : 6000);
  }
  // Alıcı fazladan gelen "bitti"yi saymaz: istek kaybolduysa diye sıradaki gelene kadar yinelenir
  const tellEnded = () => call(RECEIVER_PORT, 'POST', `/playback?item=${player.item}&ended=1&dur=${player.dur.toFixed(3)}`).catch(() => {});
  // Sayfa kapandıysa telefon "oynuyor" sanmasın: son konumda duraklat
  setInterval(() => {
    // Video bitti, telefon sıradakini yollamadı
    if (player && player.ended && Date.now() - player.ended > 60000) return setPlayer(null, 'video bitti, iPhone sıradakini yollamadı');
    if (player && player.ended && Date.now() - player.ended < 10000) tellEnded();
    if (player && !player.ended && player.last && Date.now() - player.at > 5000) { report(player.item, player.last.pos, player.last.dur, 0, true); player.last = null; }
  }, 2000).unref();
  const report = (item, pos, dur, rate, ready) => call(RECEIVER_PORT, 'POST',
    `/playback?item=${item}&pos=${pos.toFixed(3)}&dur=${dur.toFixed(3)}&rate=${rate}&ready=${ready ? 1 : 0}`).catch(() => {});

  /** Sayfanın kullanacağı adres: alıcının listeleri (localhost) /hls, internetteki dosyalar imzalı /media üzerinden */
  function mediaUrl(u) {
    const p = new URL(u);
    if ((p.hostname === 'localhost' || p.hostname === '127.0.0.1') && adv && +p.port === adv.port)
      return '/api/box/airplay/hls?n=' + playerN + '&p=' + b64(u.slice(p.origin.length));
    return '/api/box/airplay/media?u=' + b64(u) + '&s=' + sign(u);
  }
  function rewriteList(text, base) {
    const fix = u => { const a = new URL(u, base).href; return /^https?:/i.test(a) ? mediaUrl(a) : u; };
    return text.split(/\r?\n/).map(l => {
      if (!l.trim()) return l;
      if (l[0] === '#') return l.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + fix(u) + '"');
      return fix(l.trim());
    }).join('\n');
  }
  const sendList = (res, text, base) => res.type('application/vnd.apple.mpegurl').send(rewriteList(text, base));

  /** Alıcıdaki liste. Telefon bazılarını ancak istenince yolluyor: o sırada 404 gelir, biraz sonra yeniden bakılır */
  function receiverList(p) {
    return new Promise((resolve, reject) => {
      // Host başlığı şart: alıcı bu isteği telefonunkinden onunla ayırıyor
      const r = http.get({ host: '127.0.0.1', port: adv.port, path: p, headers: { Host: 'localhost:' + adv.port }, agent: false, timeout: 5000 }, up => {
        const parts = [];
        up.on('data', d => parts.push(d));
        up.on('end', () => (up.statusCode === 200 && parts.length ? resolve(Buffer.concat(parts).toString('utf8')) : resolve(null)));
        up.on('error', reject);
      });
      r.on('timeout', () => r.destroy(new Error('Alıcı liste vermedi')));
      r.on('error', reject);
    });
  }
  const agents = { 'http:': new http.Agent({ keepAlive: true, maxSockets: 8 }), 'https:': new https.Agent({ keepAlive: true, maxSockets: 8 }) };
  function remote(u, headers, hops, cb) {
    const p = new URL(u);
    const r = (p.protocol === 'https:' ? https : http).get(u, { headers, agent: agents[p.protocol], timeout: 15000 }, up => {
      if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && hops > 0) {
        up.resume();
        let next;
        try { next = new URL(up.headers.location, u).href; } catch (e) { return cb(e); }
        return remote(next, headers, hops - 1, cb);
      }
      cb(null, up, u);
    });
    r.on('timeout', () => r.destroy(new Error('zaman aşımı')));
    r.on('error', e => cb(e));
    return r;
  }

  function openVideo() {
    if (video) return;
    const r = video = http.get({ host: '127.0.0.1', port: RECEIVER_PORT, path: '/video' }, res => {
      let chunks = [], have = 0, need = 5, head = null;
      res.on('data', d => {
        chunks.push(d); have += d.length;
        if (have < need) return;
        let b = chunks.length > 1 ? Buffer.concat(chunks) : d;
        for (;;) {
          if (!head) {
            if (b.length < 5) { need = 5; break; }
            head = { len: b.readUInt32BE(0), flag: b[4] };
            b = b.subarray(5);
          }
          if (b.length < head.len) { need = head.len; break; }
          const data = b.subarray(0, head.len), flag = head.flag;
          b = b.subarray(head.len); head = null;
          if (flag === 0) onFrame(data);
          else if (flag === 1) endMirror();
          else if (flag === 3) onAudio(data);
          else if (flag === 4) stopAudio();
          else if (flag === 5) { try { onCommand(JSON.parse(data.toString('utf8'))); } catch (e) { lastError = 'video: ' + e.message; } }
        }
        chunks = b.length ? [b] : []; have = b.length;
      });
      res.on('close', done);
      res.on('error', done);
    });
    r.setNoDelay(true);
    r.on('error', done);
    function done() { if (video === r) { video = null; const w = 'alıcı süreci ile bağlantı koptu'; endMirror(w); setPlayer(null, w); } }
  }
  function closeVideo() { const r = video; video = null; if (r) r.destroy(); endMirror('alıcı kapatıldı'); setPlayer(null, 'alıcı kapatıldı'); }

  // ---- Açma / kapama / ayakta tutma ----
  let busy = null;
  function up() {
    if (busy) return busy;
    busy = (async () => {
      await call(DEVICE_PORT, 'POST', '/airplay/ensure');
      let err;
      for (let i = 0; i < 20 && wanted; i++) {      // hizmet süreci ilk seferde birkaç saniyede açılır
        try {
          adv = await call(RECEIVER_PORT, 'POST', '/start?h=' + (hd ? 1080 : 720) + (videoOn ? '&video=1' : ''));
          if (!wanted) return;
          lastError = '';
          openVideo();
          if (!announceTimer) { announceTimer = setInterval(announce, 2500); }
          announce();
          return;
        } catch (e) { err = e; if (e.code !== 'ECONNREFUSED') break; await new Promise(r => setTimeout(r, 500)); }
      }
      if (err) throw err;
    })().catch(e => { lastError = e.message; throw e; }).finally(() => { busy = null; });
    return busy;
  }
  async function down() {
    clearInterval(announceTimer); announceTimer = null;
    await new Promise(r => send(true, r));          // iPhone listesinden hemen silinsin
    closeSockets();
    closeVideo();
    adv = null;
    await call(RECEIVER_PORT, 'POST', '/stop').catch(() => {});
  }
  function save() { try { fs.writeFileSync(CFG, JSON.stringify({ on: wanted, video: videoOn, hd })); } catch (e) { lastError = e.message; } }

  // Kutu 1080p'yi çözmeye yetişemiyorsa 720p'ye dön (yansıtma kopar, iPhone'dan yeniden seçilir)
  let hdNote = '', slow = 0;
  setInterval(() => {
    const late = sent.length ? Date.now() - sent[0].at : 0;
    slow = hd && live && Math.max(late, decodeMs) > 400 ? slow + 1 : 0;
    if (slow < 4) return;
    slow = 0; hd = false; hdNote = 'Kutu 1080p\'ye yetişemedi, 720p\'ye döndüm. iPhone\'dan yeniden yansıt.'; save();
    restart().catch(() => {});
  }, 2000).unref();
  // Alıcı ayarlarını yalnız açılırken okuyor; iPhone'un listesi de yenilensin diye kapatıp açılır
  async function restart() { if (wanted) { await down(); await up(); } }

  setInterval(async () => {
    if (!wanted || busy) return;
    try {
      const s = await call(RECEIVER_PORT, 'GET', '/status');
      if (!wanted) return;
      if (s.running) { adv = s; openVideo(); if (announceTimer) return; }
    } catch {}
    up().catch(() => {});                           // alıcı süreci kapanmış ya da kutu yeni açılmış
  }, 5000).unref();

  async function status() {
    let s = null;
    if (wanted) { try { s = await call(RECEIVER_PORT, 'GET', '/status'); } catch {} }
    s = s || {};
    return {
      on: wanted, hd, hdNote, video: videoOn, playing: !!player, videoNote, running: !!s.running, name: s.name || 'dedplay', port: s.port || 0,
      error: lastError || s.error || '', iface, announces, queries,
      connections: s.connections || 0, mirroring: !!s.mirroring, frames: s.frames || 0,
      width: s.width || 0, height: s.height || 0, lastFrameAgoMs: s.lastFrameAgoMs == null ? -1 : s.lastFrameAgoMs,
      audioPackets: s.audioPackets || 0, audioType: s.audioType || 0, audioDelayMs: s.audioDelayMs || 0,
      volume: s.volume == null ? 255 : s.volume, audioStarts: afStarts, decodeMs: Math.round(decodeMs), now: Date.now(),
      ends, live, seq, decoder: !!ff, ffStarts, dropped, log: s.log || [],
    };
  }

  const noStore = res => res.setHeader('Cache-Control', 'no-store');
  app.get('/airplay', (req, res) => { noStore(res); res.sendFile(path.join(PUBLIC_DIR, 'airplay.html')); });
  app.get('/api/box/airplay', async (req, res) => { noStore(res); res.json(await status()); });
  app.post('/api/box/airplay/start', async (req, res) => {
    noStore(res);
    wanted = true; save();
    try { await up(); res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/box/airplay/stop', async (req, res) => {
    noStore(res);
    wanted = false; save(); lastError = '';
    await down();
    res.json(await status());
  });
  app.post('/api/box/airplay/video', async (req, res) => {
    noStore(res);
    videoOn = req.query.on === '1'; videoNote = ''; save();
    try { await restart(); res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/box/airplay/quality', async (req, res) => {
    noStore(res);
    hd = req.query.hd === '1'; hdNote = ''; save();
    try { await restart(); res.json(await status()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Sıradaki kare: bu sayfaya (c) verilecek kare yoksa 2 sn'ye kadar bekler (204 = yeni kare yok)
  app.get('/api/box/airplay/frame', (req, res) => {
    noStore(res);
    const id = String(req.query.c || '').slice(0, 32);
    let v = viewers.get(id);
    if (!v) {
      for (const [k, o] of viewers) if (!o.waiting.length && Date.now() - o.at > 60000) viewers.delete(k);
      viewers.set(id, v = { given: -1, waiting: [], at: 0 });
    }
    v.at = Date.now();
    let timer = null;
    const reply = () => {
      clearTimeout(timer);
      const f = live && nextFor(v);
      if (f) {
        v.given = f.seq;
        res.setHeader('X-Seq', String(f.seq));
        res.setHeader('X-Pts', f.pts.toFixed(1));
        res.type('image/jpeg').end(f.data);
      } else {
        res.setHeader('X-Live', live ? '1' : '0');
        res.status(204).end();
      }
    };
    if (!live || (!v.waiting.length && nextFor(v))) return reply();
    if (v.waiting.length >= 6) return res.status(429).end();
    const drop = () => { clearTimeout(timer); const i = v.waiting.indexOf(reply); if (i >= 0) v.waiting.splice(i, 1); };
    v.waiting.push(reply);
    timer = setTimeout(() => { drop(); reply(); }, 2000);
    res.on('close', drop);
  });
  // Ses: süren PCM akışı (48 kHz, stereo, 16 bit)
  app.get('/api/box/airplay/audio', (req, res) => {
    noStore(res);
    res.setHeader('X-Accel-Buffering', 'no');
    res.type('application/octet-stream');
    if (res.socket) res.socket.setNoDelay(true);
    res.flushHeaders();
    listeners.add(res);
    res.on('close', () => listeners.delete(res));
  });

  // Oynatıcı sayfası: durumunu bildirir, telefonun istediğini alır
  app.get('/api/box/airplay/player', (req, res) => {
    noStore(res);
    const q = req.query, num = k => { const n = parseFloat(q[k]); return Number.isFinite(n) ? n : 0; };
    if (player && +q.id === player.id && !player.ended) {
      // Birden çok sayfa açıksa telefona yalnız biri konum bildirir
      if (!player.page || player.page === q.c || Date.now() - player.at > 4000) {
        player.page = String(q.c); player.at = Date.now();
        if (q.error) videoNote = String(q.error).slice(0, 200);
        if (q.error) { report(player.item, 0, -1, 0, false); setPlayer(null, 'sayfa: ' + videoNote); }
        else if (q.ended === '1') {
          // Reklam ya da video sonuna geldi: telefona bildir, bağlantı açık kalsın; sıradakini telefon yollar
          player.ended = Date.now(); player.dur = num('dur'); tellEnded();
        }
        else {
          report(player.item, num('pos'), num('dur'), num('rate'), q.ready === '1');
          if (q.ready === '1') player.start = num('pos');    // sayfa kapanıp açılırsa kaldığı yerden
          player.last = q.ready === '1' ? { pos: num('pos'), dur: num('dur') } : null;
        }
      }
    }
    const reply = () => {
      clearTimeout(timer);
      const p = player;
      res.json({ cmd: cmdN, note: videoNote, wait: !!gap, video: p && { id: p.id, src: p.src, list: p.list, start: p.start, ended: !!p.ended, seekN: p.seekN, seek: p.seek, rateN: p.rateN, rate: p.rate, volume: p.volume } });
    };
    let timer = null;
    if (+q.cmd !== cmdN) return reply();
    playerWait.push(reply);
    const drop = () => { clearTimeout(timer); const i = playerWait.indexOf(reply); if (i >= 0) playerWait.splice(i, 1); };
    timer = setTimeout(() => { drop(); reply(); }, player ? 700 : 8000);
    res.on('close', drop);
  });
  app.get('/api/box/airplay/hls', async (req, res) => {
    noStore(res);
    // Reklamın ve videonun listeleri aynı adreste: n, eski sayfanın yenisinin listesini almasını önler
    const p = unb64(req.query.p), id = +req.query.n;
    if (!player || player.id !== id || !adv || !adv.port || p[0] !== '/' || /[\r\n ]/.test(p)) return res.status(404).end();
    try {
      let text = null;
      for (let i = 0; i < 15 && !text && !res.destroyed; i++) {
        if (i) await new Promise(r => setTimeout(r, 400));
        text = await receiverList(p);
      }
      if (!text) { videoNote = 'telefon video listesini vermedi'; return res.status(404).end(); }
      sendList(res, text, 'http://localhost:' + adv.port + p);
    } catch (e) { videoNote = 'liste: ' + e.message; if (!res.headersSent) res.status(502).end(); }
  });
  app.get('/api/box/airplay/media', (req, res) => {
    const u = unb64(req.query.u);
    if (req.query.s !== sign(u) || !/^https?:/i.test(u)) return res.status(403).end();
    const headers = { 'User-Agent': 'AppleCoreMedia/1.0.0.11B554a (Apple TV; U; CPU OS 7_0_4 like Mac OS X; en_us)', Accept: '*/*' };
    if (req.headers.range) headers.Range = req.headers.range;
    let up = null;
    res.on('close', () => { if (up) up.destroy(); });
    remote(u, headers, 5, (e, r, at) => {
      if (res.destroyed) return r && r.destroy();
      if (e || r.statusCode >= 400) {
        videoNote = 'video sunucusu: ' + (e ? e.message : 'hata ' + r.statusCode);
        if (r) r.resume();
        return res.headersSent ? res.destroy() : res.status(e ? 502 : r.statusCode).end();
      }
      up = r;
      const type = r.headers['content-type'] || '';
      if (/mpegurl/i.test(type) || isList(new URL(at).pathname)) {
        const parts = [];
        r.on('data', d => parts.push(d));
        r.on('end', () => { noStore(res); try { sendList(res, Buffer.concat(parts).toString('utf8'), at); } catch { res.status(502).end(); } });
        r.on('error', () => res.destroy());
        return;
      }
      res.status(r.statusCode);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
  });

  return { status, _buildAnnounce: buildAnnounce };
};
module.exports.buildAnnounce = buildAnnounce;
module.exports.localIps = localIps;
module.exports.findSps = findSps;
