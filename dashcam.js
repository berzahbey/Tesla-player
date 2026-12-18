// Dashcam canlı görüntü (Botslab V9H ve benzeri Novatek "360CARDVR" kameralar)
//
// Kamera kendi Wi-Fi'ını açar (varsayılan 192.168.42.1). Canlı görüntü için uygulamanın yaptığı taklit edilir:
//  1) TCP 7878 komut kanalı. Her mesaj: {"key":"j511","len":"000000NN"} + \0 + JSON gövde (NN = gövde uzunluğu)
//  2) msg 11 (cihaz bilgisi), msg 257 {token:0, m2} -> param = oturum numarası (token)
//  3) 10 sn'de bir kalp atışı: msg 268435457 {token}
//  4) Giriş yapılınca RTSP açılır: rtsp://<kamera>:554/qhcardvrlive?m2=<m2>  (H.264 848x480 30 fps)
//  5) Kayıt listesi: msg 1282 {param: sayfa boyu, start_uid, type: record | event | bt_video}
//     -> list[{name, uid, size, ts, time, reso, thumbnail}]. Dosyalar HTTP 9090'dan: /360CARDVR/<klasör>/<ad>?m2=…
//     (Range destekli; ?fmt=thumb küçük resim). Canlı izlerken kamera kayda devam ediyor.
// Görüntü ffmpeg ile MPEG-1'e çevrilir, tarayıcıda JSMpeg ile <canvas>'a çizilir (Tesla sürüşte de durdurmaz).
//
// Ayarlar (ortam değişkeni ya da kutu ayarı): DASHCAM_HOST (varsayılan 192.168.42.1),
// DASHCAM_M2 (kameraya özgü anahtar; uygulamanın trafiğinden alınır). Kamerada hiçbir ayar değiştirilmez.
const net = require('net');
const path = require('path');

const HEARTBEAT_ID = 268435457;

class CamSession {
  constructor(host, m2, port) {
    this.host = host; this.m2 = m2; this.port = port || 7878;
    this.sock = null; this.token = null; this.info = null; this.idx = 0;
    this.pending = new Map(); this.buf = Buffer.alloc(0); this.hb = null; this.connecting = null;
    this.lastError = '';
  }
  get ready() { return !!(this.sock && this.token != null); }

  _frame(obj) {
    const body = Buffer.from(JSON.stringify(obj));
    const hdr = Buffer.from(JSON.stringify({ key: 'j511', len: String(body.length).padStart(8, '0') }));
    return Buffer.concat([hdr, Buffer.from([0]), body]);
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const z = this.buf.indexOf(0);
      if (z < 0) return;
      let len;
      try { len = parseInt(JSON.parse(this.buf.slice(0, z).toString()).len, 10); } catch { this.buf = this.buf.slice(z + 1); continue; }
      if (!(len >= 0) || this.buf.length < z + 1 + len) return;
      const body = this.buf.slice(z + 1, z + 1 + len); this.buf = this.buf.slice(z + 1 + len);
      let msg; try { msg = JSON.parse(body.toString()); } catch { continue; }
      const p = this.pending.get(msg.msg_index);
      if (p) { this.pending.delete(msg.msg_index); clearTimeout(p.t); p.resolve(msg); }
    }
  }

  send(obj, timeout = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.sock) return reject(new Error('kamera bağlı değil'));
      const i = ++this.idx;
      const t = setTimeout(() => { this.pending.delete(i); reject(new Error('kamera cevap vermedi')); }, timeout);
      this.pending.set(i, { resolve, t });
      // Kamera her komutta oturum numarasını (token) istiyor (uygulama da hep gönderiyor); yoksa cevap vermiyor
      const tok = obj.token == null && this.token != null ? { token: this.token } : {};
      this.sock.write(this._frame(Object.assign({}, obj, { msg_index: i }, tok)));
    });
  }

  close(why) {
    if (why) this.lastError = why;
    clearInterval(this.hb); this.hb = null;
    for (const p of this.pending.values()) clearTimeout(p.t);
    this.pending.clear();
    // Oturumu kapat (msg 258): kamera "uygulama bağlı" durumundan çıkıp kendi ekranını/menüsünü açsın
    const s = this.sock;
    if (s) {
      try { if (this.token != null && !s.destroyed) s.write(this._frame({ msg_id: 258, token: this.token, msg_index: ++this.idx })); } catch {}
      setTimeout(() => { try { s.destroy(); } catch {} }, 300);
    }
    this.sock = null; this.token = null; this.buf = Buffer.alloc(0);
  }

  connect() {
    if (this.ready) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port, timeout: 5000 });
      const fail = e => { this.close(e.message || String(e)); reject(e); };
      s.once('connect', async () => {
        s.setTimeout(0);
        this.sock = s;
        try {
          const info = await this.send({ msg_id: 11, token: 0 });
          this.info = { product: info.product_ver, fw: info.fw_ver, chip: info.chip };
          this.rawInfo = info;
          const r = await this.send({ msg_id: 257, token: 0, m2: this.m2 });
          if (r.rval !== 0 || r.param == null) throw new Error('kamera girişi kabul etmedi (rval ' + r.rval + ')');
          this.token = r.param;
          this.lastError = '';
          this.hb = setInterval(() => {
            this.send({ msg_id: HEARTBEAT_ID, token: this.token }).catch(e => this.close('kalp atışı: ' + e.message));
          }, 10000);
          console.log(`Dashcam: bağlandı (${this.info.product || '?'} ${this.info.fw || ''}, oturum ${this.token})`);
          resolve();
        } catch (e) { fail(e); }
      });
      s.on('data', d => this._onData(d));
      s.on('timeout', () => fail(new Error('kameraya ulaşılamadı (' + this.host + ')')));
      s.on('error', e => fail(new Error('kamera: ' + e.message)));
      s.on('close', () => { if (this.sock === s) this.close('kamera bağlantıyı kapattı'); });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }
}

// Media Player'da "📷 Dashcam" kaynağının klasörleri (sources.js kullanır)
const FOLDERS = [
  { name: 'Döngü kayıtları', type: 'record', dir: 'REC' },
  { name: 'Acil kayıtlar', type: 'event', dir: 'EMERGENCY' },
  { name: 'Kısa videolar', type: 'bt_video', dir: 'SVIDEO' },
  { name: 'Fotoğraflar', type: 'photo', dir: 'DCIM' }
];

module.exports = function mountDashcam(app, o) {
  const { ffSpawn, FFMPEG_BIN, PUBLIC_DIR } = o;
  const redact = o.redact || (x => String(x));
  const host = () => String(process.env.DASHCAM_HOST || '192.168.42.1').trim();
  const m2 = () => String(process.env.DASHCAM_M2 || '').trim();

  // Kutu (Android): SIM açıkken Android bağlantıları SIM'den gönderiyor, kamera Wi-Fi'da: kutu uygulamasının
  // aktarıcısı (CamRelay.java) 127.0.0.1'de dinler ve kameraya Wi-Fi üzerinden bağlanır. Eski APK'da yoksa doğrudan.
  const DEVICE_PORT = parseInt(process.env.BOX_DEVICE_PORT || '8081', 10);
  let relayHost = null;   // aktarıcının açık olduğu kamera adresi
  function ensureRelay() {
    if (!o.BOX) return Promise.resolve(false);
    if (relayHost === host()) return Promise.resolve(true);
    return new Promise(resolve => {
      const body = Buffer.from(JSON.stringify({ host: host() }));
      const r = require('http').request({ host: '127.0.0.1', port: DEVICE_PORT, path: '/camrelay', method: 'POST', timeout: 5000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, res => {
        let b = ''; res.on('data', d => { b += d; });
        res.on('end', () => {
          let ok = false; try { ok = res.statusCode === 200 && JSON.parse(b).ok === true && !/açılamadı/.test(JSON.parse(b).message || ''); } catch {}
          if (ok) { relayHost = host(); console.log('Dashcam: kutu aktarıcısı kullanılıyor (Wi-Fi üzerinden)'); }
          else console.log('Dashcam: kutu aktarıcısı yok, doğrudan bağlanılıyor');
          resolve(ok);
        });
      });
      r.on('timeout', () => r.destroy());
      r.on('error', () => resolve(false));
      r.end(body);
    });
  }
  // Kameranın uçları (aktarıcı varsa 127.0.0.1 üzerinden)
  const ep = () => relayHost && relayHost === host()
    ? { host: '127.0.0.1', cmd: 17878, rtsp: 10554, http: 19090, relay: true }
    : { host: host(), cmd: 7878, rtsp: 554, http: 9090, relay: false };

  let cam = null;
  const getCam = () => {
    const e = ep();
    if (!cam || cam.host !== e.host || cam.port !== e.cmd || cam.m2 !== m2()) { if (cam) cam.close(); cam = new CamSession(e.host, m2(), e.cmd); }
    return cam;
  };
  const camReady = async () => { await ensureRelay(); const c = getCam(); await c.connect(); return c; };
  // İzleyen kalmayınca 30 sn sonra kameradan çıkılır
  let viewers = 0, idleTimer = null;
  const viewerIn = () => { viewers++; clearTimeout(idleTimer); };
  const scheduleIdle = () => {
    if (viewers) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!viewers && cam && cam.ready) { cam.close(); console.log('Dashcam: izleyen yok, bağlantı kapatıldı'); } }, 15000);
  };
  const viewerOut = () => { viewers = Math.max(0, viewers - 1); scheduleIdle(); };

  app.get('/dashcam', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, 'dashcam.html'));
  });

  app.get('/api/dashcam/status', async (req, res) => {
    if (!m2()) return res.json({ ok: false, error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil', host: host() });
    let c;
    try { c = await camReady(); res.json({ ok: true, host: host(), relay: ep().relay, info: c.info, token: c.token }); }
    catch (e) { res.json({ ok: false, host: host(), error: e.message }); }
    scheduleIdle();   // yalnızca durum sorulduysa 30 sn sonra kameradan çık
  });

  let proc = null;
  // Kayıt indirilirken canlı görüntü kapatılır: kamera ikisini aynı anda iyi kaldırmıyor (bağlantı kopuyor)
  let downloads = 0, pausedUntil = 0;
  const livePaused = () => downloads > 0 || Date.now() < pausedUntil;
  const killLive = () => { if (proc) { proc.superseded = true; try { proc.kill('SIGTERM'); } catch {} const p = proc; setTimeout(() => { try { p.exitCode == null && p.kill('SIGKILL'); } catch {} }, 2000); proc = null; } };
  const pauseFor = ms => { pausedUntil = Math.max(pausedUntil, Date.now() + ms); killLive(); };
  app.get('/api/dashcam/stream', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    if (livePaused()) return res.status(409).json({ paused: true, error: 'Kayıt indiriliyor, canlı görüntü bekliyor' });
    try { await camReady(); } catch (e) { return res.status(503).json({ error: e.message }); }
    // Tek akış: yeni izleyici öncekini kapatır (kamera az bağlantı kaldırıyor)
    if (proc) { proc.superseded = true; try { proc.kill('SIGTERM'); } catch {} proc = null; }
    viewerIn();
    const E = ep();
    const url = `rtsp://${E.host}:${E.rtsp}/qhcardvrlive?m2=${encodeURIComponent(m2())}`;
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let closed = false, ff = null, left = false;
    const leave = () => { if (!left) { left = true; viewerOut(); } };
    const run = transport => {
      const args = ['-hide_banner', '-loglevel', 'warning',
        '-fflags', 'nobuffer+discardcorrupt', '-flags', 'low_delay', '-probesize', '500000', '-analyzeduration', '1000000',
        '-rtsp_transport', transport, '-i', url, '-an',
        '-vf', 'format=yuv420p', '-c:v', 'mpeg1video', '-b:v', '1500k', '-maxrate', '1500k', '-bufsize', '500k',
        '-bf', '0', '-g', '15', '-f', 'mpegts', '-muxdelay', '0.001', 'pipe:1'];
      const p = ffSpawn(FFMPEG_BIN, args);
      ff = proc = p;
      console.log(`Dashcam: görüntü akışı başladı (RTSP ${transport})`);
      let bytes = 0;
      p.stdout.on('data', d => { bytes += d.length; if (!closed && !res.write(d)) { p.stdout.pause(); res.once('drain', () => p.stdout.resume()); } });
      p.stderr.on('data', d => { const s = redact(d).replace(/m2=[0-9a-f]+/gi, 'm2=…').trim(); if (s) console.log('dashcam ffmpeg: ' + s.slice(0, 300)); });
      p.on('exit', code => {
        if (proc === p) proc = null;
        if (closed || p.superseded) { try { res.end(); } catch {} return leave(); }
        // TCP ile hiç görüntü gelmediyse kameranın kullandığı UDP ile bir kez daha dene
        if (bytes < 4096 && transport === 'tcp' && !E.relay) { console.log(`Dashcam: TCP ile açılamadı (kod ${code}), UDP deneniyor`); return run('udp'); }
        console.log(`Dashcam: akış bitti (ffmpeg kod ${code})`);
        try { res.end(); } catch {}
        leave();
      });
      p.on('error', () => { try { res.end(); } catch {} leave(); });
    };
    run(String(req.query.t || '') === 'udp' && !E.relay ? 'udp' : 'tcp');
    const stop = () => {
      if (closed) return; closed = true;
      // SIGTERM: ffmpeg kameraya TEARDOWN gönderip kapanır; kapanmazsa 2 sn sonra zorla
      const p = ff; try { p && p.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { p && p.exitCode == null && p.kill('SIGKILL'); } catch {} }, 2000);
      if (proc === p) proc = null;
      leave();
    };
    req.on('close', stop);
    res.on('close', stop);
  });

  // ---- Kamera ayarları: msg 3 {type:options|settings} okur, msg 2 {type:<ayar>, param:<değer>} değiştirir
  // (Botslab uygulamasının yaptığı gibi; değiştirdikten sonra ayarlar yeniden okunup doğrulanır)
  // Mod değiştirme ve şifre ayarı dışarıda: kaydı durdurabilir ya da kameraya girişi kilitleyebilir.
  const SETTINGS_BLOCKED = new Set(['dv_current_mode', 'passwd_option', 'passwd']);
  async function readSettings(c) {
    const r = await c.send({ msg_id: 3, type: 'settings' }, 8000);
    if (r.rval !== 0 || !r.param) throw new Error('kamera ayarları alınamadı (rval ' + r.rval + ')');
    return r.param;
  }
  let optionsCache = null;
  app.get('/api/dashcam/settings', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    try {
      const c = await camReady();
      if (!optionsCache) {
        const o = await c.send({ msg_id: 3, type: 'options' }, 8000);
        if (o.rval !== 0 || !o.param) throw new Error('kamera ayar seçenekleri alınamadı');
        optionsCache = o.param;
      }
      const settings = await readSettings(c);
      const options = {};
      for (const [k, v] of Object.entries(optionsCache)) if (!SETTINGS_BLOCKED.has(k) && v && Array.isArray(v.options)) options[k] = v.options;
      res.json({ options, settings });
    } catch (e) { res.status(503).json({ error: e.message }); }
    scheduleIdle();
  });
  app.post('/api/dashcam/settings', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    const key = String((req.body || {}).key || ''), value = String((req.body || {}).value || '');
    if (SETTINGS_BLOCKED.has(key)) return res.status(400).json({ error: 'Bu ayar buradan değiştirilemez' });
    try {
      const c = await camReady();
      if (!optionsCache) { const o = await c.send({ msg_id: 3, type: 'options' }, 8000); optionsCache = o.param || {}; }
      const opt = optionsCache[key];
      if (!opt || !Array.isArray(opt.options) || !opt.options.includes(value)) return res.status(400).json({ error: 'Geçersiz ayar ya da değer' });
      await quietLive();
      const r = await c.send({ msg_id: 2, type: key, param: value }, 8000);
      const settings = await readSettings(c);
      const ok = r.rval === 0 && settings[key] === value;
      console.log(`Dashcam ayarı: ${key} = ${value} (${ok ? 'tamam' : 'kamera kabul etmedi, rval ' + r.rval})`);
      res.json({ ok, rval: r.rval, settings, error: ok ? undefined : 'Kamera bu değişikliği kabul etmedi' });
    } catch (e) { res.status(503).json({ error: e.message }); }
    scheduleIdle();
  });

  // ---- Kamera bilgisi, fotoğraf / kısa video çekme, saat eşitleme (uygulamanın güvenli işlevleri) ----
  app.get('/api/dashcam/info', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    try {
      const c = await camReady();
      const i = c.rawInfo || {};
      let sd = null;
      try { const r = await c.send({ msg_id: 10018, type: 'cardinfo' }, 8000); const b = r.body || {}; sd = { total: Number(b.sd_volume) || 0, free: Number(b.sd_space_left) || 0 }; } catch {}
      res.json({ brand: i.brand, product: i.product_ver, fw: i.fw_ver, chip: i.chip, sn: i.SN, mac: i.MAC, sd,
        canPhoto: i.capture_photo === 'on', canVideo: i.capture_video === 'on' });
    } catch (e) { res.status(503).json({ error: e.message }); }
    scheduleIdle();
  });
  // Fotoğraf: msg 769 {param:0, type:'photo'} (uygulamadan kaydedildi) -> {name, prefix:/360CARDVR/DCIM}
  // Kısa video: aynı komut type:'video' ile (uygulamada görülmedi; kamera kabul etmezse hata döner)
  app.post('/api/dashcam/capture', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    const kind = (req.body || {}).kind === 'video' ? 'video' : 'photo';
    try {
      const c = await camReady();
      const r = await c.send({ msg_id: 769, param: 0, type: kind }, kind === 'video' ? 30000 : 10000);
      console.log(`Dashcam: ${kind} çekildi (rval ${r.rval}${r.name ? ', ' + r.name : ''})`);
      if (r.rval !== 0) return res.status(400).json({ error: 'Kamera kabul etmedi (rval ' + r.rval + ')' });
      const dir = String(r.prefix || '').split('/').filter(Boolean).pop() || (kind === 'photo' ? 'DCIM' : 'SVIDEO');
      const folder = FOLDERS.find(f => f.dir === dir);
      res.json({ ok: true, name: r.name || '', dir, path: folder && r.name ? '@dashcam/' + folder.name + '/' + r.name : '' });
    } catch (e) { res.status(503).json({ error: e.message }); }
    scheduleIdle();
  });
  // Saat: tarayıcının saati ve saat dilimi (uygulamanın gönderdiği biçimde) kameraya
  app.post('/api/dashcam/time', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    const b = req.body || {};
    const pat = /^\d{1,2}-\d{1,2}-\d{4} \d{1,2}:\d{1,2}:\d{1,2}/;
    if (!pat.test(String(b.param || ''))) return res.status(400).json({ error: 'Saat biçimi hatalı' });
    const msg = { msg_id: 2, type: 'datetime', param: String(b.param).slice(0, 40), timeZoneOffset: String(b.timeZoneOffset || '0:00').slice(0, 8),
      timezoneId: String(b.timezoneId || 'UTC').slice(0, 60), supportDst: !!b.supportDst, isNowDst: !!b.isNowDst,
      dstOffsetMs: Number(b.dstOffsetMs) || 0 };
    if (b.dstStart && pat.test(b.dstStart)) msg.dstStart = String(b.dstStart).slice(0, 30);
    if (b.dstEnd && pat.test(b.dstEnd)) msg.dstEnd = String(b.dstEnd).slice(0, 30);
    try {
      const c = await camReady();
      const r = await c.send(msg, 8000);
      if (r.rval !== 0) return res.status(400).json({ error: 'Kamera kabul etmedi (rval ' + r.rval + ')' });
      res.json({ ok: true });
    } catch (e) { res.status(503).json({ error: e.message }); }
    scheduleIdle();
  });

  // ---- Kayıtlar (Media Player kaynağı için) ----
  // Kameranın listesi sayfa sayfa gelir (uygulama 10'ar istiyor); hepsi toplanır, en yeni önce.
  // Canlı yayın (RTSP) açıkken kayıt listesi (msg 1282) ya da ayar değişikliği istenirse kamera yayını kesiyor,
  // döngü kaydını durduruyor ve bir süre sonra komutlara da cevap vermiyor (2026-12-18, kutu kaydı). Uygulama da
  // listeye girmeden önce canlı görüntüyü kapatıyor. Bu yüzden: önce canlı akışı kapat, biraz bekle, sonra iste.
  async function quietLive(ms) {
    const wasLive = !!proc;
    pauseFor(ms || 15000);
    if (wasLive) await new Promise(r => setTimeout(r, 2000));
  }
  async function listFiles(type, limit) {
    await quietLive();
    const c = await camReady();
    scheduleIdle();
    const out = [], seen = new Set();
    let start = '';
    for (let page = 0; page < 60; page++) {
      const r = await c.send({ msg_id: 1282, param: limit && limit < 50 ? Math.max(limit, 10) : 50, start_uid: start, type }, 10000);
      if (r.rval !== 0) throw new Error('kamera listesi alınamadı (rval ' + r.rval + ')');
      const list = Array.isArray(r.list) ? r.list : [];
      let added = 0;
      for (const f of list) {
        if (!f || !f.name || seen.has(f.name)) continue;
        seen.add(f.name); out.push(f); added++;
      }
      const total = Number(r.total_size) || 0;
      if (!added || !list.length || (total && out.length >= total) || (limit && out.length >= limit)) break;
      start = String(list[list.length - 1].uid);
    }
    // Uygulama listeden canlı görüntüye dönerken msg 6 {type:total} ve ayarları istiyor (2026-12-18 kaydı);
    // kameranın kayıt moduna dönmesi bununla olabilir: aynısını yap
    try {
      const t = await c.send({ msg_id: 6, type: 'total' }, 5000);
      console.log('Dashcam: listeden çıkış (msg 6 rval ' + t.rval + ')');
      await c.send({ msg_id: 3, type: 'settings' }, 5000);
    } catch (e) { console.log('Dashcam: listeden çıkış komutu: ' + e.message); }
    return out;
  }
  // Deneme: kameranın HTTP sunucusu klasör listesi veriyor mu? (Liste komutu kaydı durduruyor; HTTP listesi durdurmayabilir)
  app.get('/api/dashcam/probe-dir', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı ayarlı değil' });
    const out = [];
    try { await camReady(); } catch (e) { return res.status(503).json({ error: e.message }); }
    const E = ep();
    for (const p of ['/360CARDVR/REC/', '/360CARDVR/REC', '/360CARDVR/']) {
      try {
        const r = await fetch(`http://${E.host}:${E.http}${p}?m2=${encodeURIComponent(m2())}`, { signal: AbortSignal.timeout(8000) });
        const raw = await r.text(), clean = raw.replace(/\u0000+/g, '');
        out.push({ path: p, status: r.status, type: r.headers.get('content-type'), length: raw.length, textLength: clean.length, body: clean.slice(0, 1500) });
      } catch (e) { out.push({ path: p, error: e.message }); }
    }
    scheduleIdle();
    res.json(out);
  });
  function fileUrl(dir, name, thumb) {
    const E = ep();
    return `http://${E.host}:${E.http}/360CARDVR/${dir}/${encodeURIComponent(name)}?${thumb ? 'fmt=thumb&' : ''}m2=${encodeURIComponent(m2())}`;
  }
  // Dosyayı kameradan iste (Range destekli). Önce 7878 girişi (kamera dosya sunucusunu oturumla açıyor olabilir).
  async function fetchFile(dir, name, range, thumb) {
    if (!range && !thumb) pauseFor(15000);   // bağlanırken de canlı akış kameraya yük olmasın
    await camReady();
    scheduleIdle();
    const r = await fetch(fileUrl(dir, name, thumb), { headers: range ? { Range: range } : {} });
    if (!r.ok && r.status !== 206) { try { await r.body.cancel(); } catch {} throw new Error('kamera dosyası: HTTP ' + r.status); }
    if (!r.body) return r;
    // İndirme/oynatma sürerken kamera oturumu açık kalsın (kalp atışı); akış bitince/iptal olunca bırak
    viewerIn();
    const dl = !range && !thumb;   // dosyanın tamamı = kutuya kopyalama: bu sürede canlı görüntü kapalı
    if (dl) { downloads++; killLive(); }
    let done = false;
    const fin = () => { if (!done) { done = true; clearTimeout(guard); viewerOut(); if (dl) downloads = Math.max(0, downloads - 1); } };
    const guard = setTimeout(fin, 20 * 60 * 1000);   // takılı kalan akış kamerayı sonsuza dek meşgul etmesin
    const ts = new TransformStream({ flush: fin });
    r.body.pipeTo(ts.writable).catch(fin);
    return new Response(ts.readable, { status: r.status, headers: r.headers });
  }
  // Oto kayıt için: ayar oku / değiştir (doğrulamalı)
  async function getSetting(key) { const c = await camReady(); scheduleIdle(); return (await readSettings(c))[key]; }
  async function setSetting(key, value) {
    await quietLive();
    const c = await camReady(); scheduleIdle();
    const r = await c.send({ msg_id: 2, type: key, param: value }, 8000);
    const now = (await readSettings(c))[key];
    if (r.rval !== 0 || now !== value) throw new Error(`kamera ${key}=${value} ayarını kabul etmedi`);
    return now;
  }
  // Kaydı başlat: msg 513 (bu protokol ailesinde 513 = kayıt başlat, 514 = durdur; uygulamada görülmedi).
  // Çözünürlük değişince kamera döngü kaydını durduruyor, app bağlıyken kendiliğinden başlatmıyor.
  async function startRecord() {
    const c = await camReady(); scheduleIdle();
    const r = await c.send({ msg_id: 513 }, 8000);
    console.log('Dashcam: kayıt başlat komutu (rval ' + r.rval + ')');
    return r.rval;
  }
  app.post('/api/dashcam/record', async (req, res) => {
    if (!m2()) return res.status(503).json({ error: 'Kamera anahtarı (DASHCAM_M2) ayarlı değil' });
    try { const rval = await startRecord(); res.json({ ok: rval === 0, rval }); }
    catch (e) { res.status(503).json({ error: e.message }); }
  });
  // Kamerayı hemen bırak (canlı akış ve oturum kapanır; inen dosyalar varsa onlar bitince)
  app.post('/api/dashcam/release', (req, res) => {
    killLive();
    if (!downloads && cam && cam.ready) { viewers = 0; cam.close(); console.log('Dashcam: kamera bırakıldı'); }
    res.json({ ok: true, busy: downloads > 0 });
  });
  const sessionInfo = () => ({ connected: !!(cam && cam.ready), viewers, downloads });
  return { sessionInfo, enabled: () => !!m2(), FOLDERS, listFiles, fetchFile, pauseFor, livePaused, getSetting, setSetting, startRecord };
};
