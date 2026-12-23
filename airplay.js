'use strict';
// Kutunun kendi AirPlay alıcısı: iPhone'un "Ekran Yansıtma" listesinde "dedplay" olarak görünür,
// görüntü /airplay sayfasında (Mac / Tesla tarayıcısı) gösterilir. Yalnızca kutuda (TP_BOX=1) kurulur.
//
//  iPhone → AirPlayReceiver (Java + cpp/airplay, 127.0.0.1:8082) → H.264 → buradaki ffmpeg → JPEG → tarayıcı
//
//  - Listede görünme (mDNS duyurusu) burada yapılır: Android'in kendi duyurusu kutunun hotspot'unu ağ saymıyor.
//  - iPhone anahtar kareyi yalnızca başta (ve ekran dönünce) yolladığından H.264 doğrudan tarayıcıya verilmez:
//    sonradan açılan sayfa hiç görüntü alamazdı. ffmpeg sürekli çözer, sayfa hep EN YENİ JPEG'i ister.

const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const MDNS_ADDR = '224.0.0.251', MDNS_PORT = 5353;
const T = { A: 1, PTR: 12, TXT: 16, SRV: 33 };
const IN = 1, FLUSH = 0x8001;                       // FLUSH: "eski kaydı unut" işaretli IN
const AUD = Buffer.from([0, 0, 0, 1, 9, 0xf0]);     // kare sonu işareti: ffmpeg kareyi sonrakini beklemeden çözer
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

/** Kutunun hotspot adresi (Android'de genelde 192.168.43.1) */
function hotspotIp() {
  const ifs = os.networkInterfaces();
  let other = null;
  for (const name of Object.keys(ifs)) for (const a of ifs[name] || []) {
    if (a.family !== 'IPv4' || a.internal) continue;
    if (/^192\.168\.43\./.test(a.address)) return a.address;
    if (/^192\.168\.\d+\.1$/.test(a.address)) other = a.address;
  }
  return other;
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

module.exports = function airplay(app, { ffSpawn, FFMPEG_BIN, PUBLIC_DIR, DATA_DIR, DEVICE_PORT, RECEIVER_PORT = 8082 }) {
  const CFG = path.join(DATA_DIR, 'airplay.json');
  let wanted = false;                 // kullanıcı açtı mı (kutu yeniden başlayınca da sürer)
  try { wanted = !!JSON.parse(fs.readFileSync(CFG, 'utf8')).on; } catch {}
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

  // ---- Duyuru ----
  let sock = null, sockIp = null, rx = null, announceTimer = null;
  function closeSockets() {
    try { sock && sock.close(); } catch {}
    try { rx && rx.close(); } catch {}
    sock = rx = null; sockIp = null;
  }
  function openSockets(ip) {
    closeSockets();
    sockIp = ip;
    const s = sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('error', e => { lastError = 'Duyuru: ' + e.message; if (sock === s) closeSockets(); });
    s.bind(0, () => {
      try { s.setMulticastTTL(255); s.setMulticastInterface(ip); } catch (e) { lastError = 'Duyuru: ' + e.message; }
      send(false);
    });
    // iPhone'un aramasını duyarsak hemen cevap ver (duyamazsak da düzenli duyuru yetiyor)
    const r = rx = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    r.on('error', () => { try { r.close(); } catch {} if (rx === r) rx = null; });
    r.on('message', b => {
      if (b.length < 12 || (b[2] & 0x80)) return;   // yalnızca sorular
      const q = b.toString('latin1');
      if (q.includes('_airplay') || q.includes('_raop')) { queries++; send(false); }
    });
    r.bind(MDNS_PORT, () => { try { r.addMembership(MDNS_ADDR, ip); } catch {} });
  }
  function send(bye, cb) {
    if (!sock || !sockIp || !adv || !adv.running) return cb && cb();
    try {
      const pkt = buildAnnounce(adv, sockIp, bye);
      sock.send(pkt, MDNS_PORT, MDNS_ADDR, e => { if (e) lastError = 'Duyuru: ' + e.message; cb && cb(); });
      if (!bye) announces++;
    } catch (e) { lastError = 'Duyuru: ' + e.message; cb && cb(); }
  }
  function announce() {
    iface = hotspotIp();                            // hotspot kapanıp açılabilir: her seferinde bak
    if (!iface) return closeSockets();
    if (iface !== sockIp) openSockets(iface); else send(false);
  }

  // ---- Görüntü ----
  let video = null;                   // alıcıya açık /video bağlantısı
  let ff = null, sps = null;
  let jpeg = null, seq = 0, live = false, ffStarts = 0, dropped = 0;
  const waiters = new Set();
  const wake = () => { for (const w of [...waiters]) w(); };

  function stopDecoder() {
    const p = ff;
    ff = null; sps = null;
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
        jpeg = Buffer.from(buf.subarray(0, e + 2)); seq++;
        buf = buf.subarray(e + 2); from = 0;
      }
      wake();
    });
    p.stderr.on('data', d => { const s = String(d).trim(); if (s) console.log('airplay ffmpeg: ' + s.slice(0, 300)); });
    p.stdin.on('error', () => {});
    p.on('error', e => { lastError = 'ffmpeg: ' + e.message; if (ff === p) stopDecoder(); });
    p.on('exit', code => { if (ff === p) { lastError = 'ffmpeg durdu (kod ' + code + ')'; stopDecoder(); } });
  }
  function onFrame(b) {
    const s = findSps(b);
    if (s && (!ff || !sps || !s.equals(sps))) {     // başlangıç ya da ekran döndü: yeni boyut, yeni çözücü
      const keep = Buffer.from(s);
      stopDecoder();
      sps = keep;
      startDecoder();
    }
    if (!ff) { dropped++; return; }                 // anahtar kare gelmeden çözülemez
    if (ff.stdin.writableLength > MAX_PENDING) { lastError = 'Kutu görüntüyü yetiştiremedi'; dropped++; return stopDecoder(); }
    live = true;
    ff.stdin.write(Buffer.concat([b, AUD]));        // tek yazma: ayrı yazılınca ffmpeg bir kare geride kalıyor
  }
  function endMirror() { live = false; jpeg = null; stopDecoder(); wake(); }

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
          if (flag === 0) onFrame(data); else if (flag === 1) endMirror();
        }
        chunks = b.length ? [b] : []; have = b.length;
      });
      res.on('close', done);
      res.on('error', done);
    });
    r.setNoDelay(true);
    r.on('error', done);
    function done() { if (video === r) { video = null; endMirror(); } }
  }
  function closeVideo() { const r = video; video = null; if (r) r.destroy(); endMirror(); }

  // ---- Açma / kapama / ayakta tutma ----
  let busy = null;
  function up() {
    if (busy) return busy;
    busy = (async () => {
      await call(DEVICE_PORT, 'POST', '/airplay/ensure');
      let err;
      for (let i = 0; i < 20 && wanted; i++) {      // hizmet süreci ilk seferde birkaç saniyede açılır
        try {
          adv = await call(RECEIVER_PORT, 'POST', '/start');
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
  function save() { try { fs.writeFileSync(CFG, JSON.stringify({ on: wanted })); } catch (e) { lastError = e.message; } }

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
      on: wanted, running: !!s.running, name: s.name || 'dedplay', port: s.port || 0,
      error: lastError || s.error || '', iface, announces, queries,
      connections: s.connections || 0, mirroring: !!s.mirroring, frames: s.frames || 0,
      width: s.width || 0, height: s.height || 0, lastFrameAgoMs: s.lastFrameAgoMs == null ? -1 : s.lastFrameAgoMs,
      live, seq, decoder: !!ff, ffStarts, dropped, log: s.log || [],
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
  // En yeni kare: since'ten yenisi yoksa 2 sn'ye kadar bekler (204 = yeni kare yok)
  app.get('/api/box/airplay/frame', (req, res) => {
    noStore(res);
    const since = parseInt(req.query.since, 10) || 0;
    let timer = null;
    const reply = force => {
      if (jpeg && seq !== since) {
        finish();
        res.setHeader('X-Seq', String(seq));
        res.type('image/jpeg').end(jpeg);
      } else if (force || !live) {
        finish();
        res.setHeader('X-Live', live ? '1' : '0');
        res.status(204).end();
      }
    };
    const onWake = () => reply(false);
    const finish = () => { clearTimeout(timer); waiters.delete(onWake); };
    if (jpeg && seq !== since) return reply(false);
    if (!live) { res.setHeader('X-Live', '0'); return res.status(204).end(); }
    waiters.add(onWake);
    timer = setTimeout(() => reply(true), 2000);
    res.on('close', finish);
  });

  return { status, _buildAnnounce: buildAnnounce };
};
module.exports.buildAnnounce = buildAnnounce;
module.exports.findSps = findSps;
