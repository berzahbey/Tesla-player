// Dashcam aktarımı (kutu tarafı): kameranın SD kartına yazılan her kayıt sunucuya gider (dashcam-store.js).
//
//   kamera SD kartı --Wi-Fi--> kutu (geçici) --internet--> dedplay --(sunucu "tamam" deyince)--> kutudan silinir
//
//  - İndirme ve gönderme ayrı yürür: internet kesilse de kutuya inmeye, kamera kopsa da inenler gitmeye devam eder.
//  - Acil kayıtlar önce, sonra en yeniden eskiye (kamera dolunca en eskinin üstüne yazar: yetişilemezse en yeniler kurtulur).
//  - Yarım kalan dosya kaldığı bayttan devam eder. Kutu yeniden başlasa da kaldığı yerden sürer.
//  - Yalnızca bu sürüm kurulduktan sonra çekilenler gider (since).
//  - Durdur: devam edilene kadar hiçbir şey gitmez (kutu yeniden başlasa da). O arada çekilenler sonra da gönderilmez;
//    durdurmadan önce sırada bekleyenler devam edince gider.
//  - Canlı izleme açıkken kameradan indirme bekler (kamera ikisini birlikte kaldırmıyor); kapanınca sürer.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Readable } = require('stream');

const NAME = /^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = function startSync(o) {
  const { dashcam, dataDir } = o;                 // o.target(): { url, boxKey } | null
  const T = Object.assign({ loop: 5000, list: 5 * 60000, listRetry: 30000, extra: 30 * 60000, retry: 15000, stall: 45000, chunk: 48 * 1024 * 1024, parallel: 3 }, o.timing);
  const MIN_FREE = 3e9, MAX_BUFFER = 20e9;
  const TMP = path.join(dataDir, 'dashcam-aktarim'), FILE = path.join(dataDir, 'dashcam-sync.json');
  fs.mkdirSync(TMP, { recursive: true });

  const st = { sent: {}, local: {}, count: 0, lastAt: 0, lastName: '', missed: 0, since: '', newest: '', stopped: false, stopAt: '', skips: [], pending: {} };
  try { Object.assign(st, JSON.parse(fs.readFileSync(FILE, 'utf-8'))); } catch {}
  function save() {
    st.pending = Object.fromEntries(queue);
    const k = Object.keys(st.sent);
    if (k.length > 9000) k.sort().slice(0, k.length - 8000).forEach(n => delete st.sent[n]);
    try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(st)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.log('Dashcam aktarım: durum yazılamadı: ' + e.message); }
  }
  // Yeniden başlatma: dosyası kaybolmuş bekleyenleri unut
  for (const n of Object.keys(st.local)) if (!fs.existsSync(st.local[n].file)) delete st.local[n];
  for (const n of fs.readdirSync(TMP)) if (!n.endsWith('.part') && !st.local[n]) { try { fs.unlinkSync(path.join(TMP, n)); } catch {} }

  // Sıradakiler diskte de tutulur: kutu kapanıp açılınca kartın tamamını yeniden listelemek gerekmesin
  const queue = new Map(Object.entries(st.pending));
  let camOk = null, camErr = '', camAt = 0, srvOk = null, srvErr = '', store = null, wifi = null, notRecording = false;
  const ups = new Map();   // şu an gönderilenler
  const sentLog = [];      // son 1 dakikada giden parçalar (hız için)
  let down = null, pauseUntil = 0, abort = null, lastList = 0, lastExtra = 0, prevSeen = {}, bufferFull = false;
  const waiting = () => st.stopped || dashcam.isLive() || Date.now() < pauseUntil;
  const order = a => a.sort((x, y) => (x.tries || 0) - (y.tries || 0) || (y.type === 'event') - (x.type === 'event') || (x.name < y.name ? 1 : -1));
  const skipped = n => st.skips.some(s => n > s.from && n < s.to);
  const known = n => st.sent[n] || st.local[n] || queue.has(n);
  function upSpeed() {
    const now = Date.now();
    while (sentLog.length && now - sentLog[0].t > 60000) sentLog.shift();
    if (!sentLog.length) return 0;
    const from = Math.min(...sentLog.map(x => x.t - x.ms));
    return Math.round(sentLog.reduce((a, x) => a + x.n, 0) / Math.max(1, (now - Math.max(from, now - 60000)) / 1000));
  }
  const speed = x => { const s = (Date.now() - x.t0) / 1000; return s > 1 ? Math.round(x.moved / s) : 0; };

  // ---- Kutunun Wi-Fi durumu (Android tarafı): kamera ağından çıkılınca hemen görünsün ----
  function device(p) {
    return new Promise(resolve => {
      const r = http.get({ host: '127.0.0.1', port: o.devicePort, path: p, timeout: 4000 }, res => {
        let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
      });
      r.on('timeout', () => r.destroy()); r.on('error', () => resolve(null));
    });
  }
  let wifiBusy = false;
  async function pollWifi() {
    if (wifiBusy) return; wifiBusy = true;
    const j = await device('/wifi/status');
    wifiBusy = false;
    const w = j && j.wifi ? j.wifi : null;
    if (w && w.onCamera && !(wifi && wifi.onCamera)) {   // yeni bağlandı: eski oturumu bırak, hemen listele
      if (wifi) dashcam.reset();
      lastList = 0; camOk = null; camErr = '';
    }
    if (w && !w.onCamera) { camOk = false; camErr = 'Kutu kameranın Wi-Fi ağında değil'; if (abort) abort('Wi-Fi koptu'); }
    wifi = w;
  }

  // ---- Kameradaki kayıtlar ----
  async function list() {
    const types = ['record', 'event'];
    if (Date.now() - lastExtra > T.extra) types.push('bt_video', 'photo');
    const cur = {};
    for (let i = 0; i < types.length; i++) {
      const type = types[i], folder = dashcam.FOLDERS.find(f => f.type === type);
      // En yeniden geriye, bilinen (ya da kurulumdan eski) bir sayfaya gelene kadar
      let l;
      try { l = await dashcam.listFiles(type, 0, { stop: page => (!st.since && !T.all) || page.every(f => known(f.name) || skipped(f.name) || f.name < st.since) }); }
      catch (e) { if (type === 'record' || !dashcam.connected()) throw e; console.log('Dashcam aktarım: ' + folder.name + ' okunamadı: ' + e.message); continue; }   // yan klasör okunamazsa döngü kayıtları yine gitsin
      // Kurulumdan önceki kayıtlar gitmez (dolu bir SD kart onlarca GB mobil veri harcardı): o an yazılmakta olandan başla
      if (type === 'record' && l[0]) {
        if (st.stopAt && !st.stopped) {   // devam edildi: durdurma ile şu an yazılan kayıt arası atlanır
          if (l[0].name > st.stopAt) st.skips = st.skips.concat({ from: st.stopAt, to: l[0].name }).slice(-200);
          st.stopAt = '';
        }
        st.newest = l[0].name; save();
      }
      if (type === 'record' && !st.since) { st.since = T.all || !l[0] ? '0' : l[0].name; save(); }
      if (type === 'record') {
        const n = l[0], p = prevSeen[n && n.name];
        notRecording = !!(n && p != null && p.size === n.size && Date.now() - p.at > 4 * 60000);
      }
      l.forEach((f, k) => {
        if (!NAME.test(f.name)) return;
        const size = Number(f.size) || 0, p = prevSeen[f.name];
        // En yenisi hâlâ yazılıyor olabilir: iki listede aynı boydaysa (ya da ardından yenisi geldiyse) al
        const stable = k > 0 || (p && p.size === size);
        if (k < 2) cur[f.name] = { size, at: p && p.size === size ? p.at : Date.now() };
        if (stable && f.name >= st.since && !skipped(f.name) && !known(f.name)) queue.set(f.name, { name: f.name, type, dir: folder.dir, size });
      });
    }
    prevSeen = cur;
    if (types.length > 2) lastExtra = Date.now();
    lastList = Date.now(); save();
  }
  const camFail = e => { camOk = false; camErr = e.message; };

  async function fits(size) {
    let sum = 0; for (const x of Object.values(st.local)) sum += x.size;
    let free = Infinity; try { const s = await fs.promises.statfs(TMP); free = s.bavail * s.bsize; } catch {}
    return sum + size <= MAX_BUFFER && free - size >= MIN_FREE;
  }
  async function download(f) {
    const part = path.join(TMP, f.name + '.part'), final = path.join(TMP, f.name);
    let off = 0; try { off = fs.statSync(part).size; } catch {}
    const ac = new AbortController();
    let why = '';
    abort = w => { why = w; ac.abort(); };
    let timer = setTimeout(() => abort('kamera veri göndermiyor'), T.stall);
    down = { name: f.name, done: off, total: f.size, moved: 0, t0: Date.now() };
    try {
      let r = await dashcam.fetchFile(f.dir, f.name, `bytes=${off}-`, false, ac.signal);
      if (r.status === 416 || (off && r.status !== 206)) {   // yarım parça kameradakiyle uyuşmuyor: baştan
        try { await r.body.cancel(); } catch {}
        off = 0; r = await dashcam.fetchFile(f.dir, f.name, 'bytes=0-', false, ac.signal);
      }
      if (r.status === 404) { try { await r.body.cancel(); } catch {} throw Object.assign(new Error('kayıt kamerada yok'), { gone: true }); }
      if (!r.ok) { try { await r.body.cancel(); } catch {} throw new Error('kamera dosyası: HTTP ' + r.status); }
      const m = /\/(\d+)$/.exec(r.headers.get('content-range') || '');
      const total = m ? Number(m[1]) : off + (Number(r.headers.get('content-length')) || 0);
      if (total) down.total = total;
      down.done = off;
      const src = Readable.fromWeb(r.body);
      src.on('data', b => { down.done += b.length; down.moved += b.length; clearTimeout(timer); timer = setTimeout(() => abort('kamera veri göndermiyor'), T.stall); });
      await require('stream/promises').pipeline(src, fs.createWriteStream(part, { flags: off ? 'a' : 'w' }), { signal: ac.signal });
      if (st.sent[f.name]) { try { fs.unlinkSync(part); } catch {} return; }
      const got = fs.statSync(part).size;
      if (!got || (total && got !== total)) { if (total && got > total) fs.unlinkSync(part); throw new Error('kayıt eksik indi'); }
      fs.renameSync(part, final);
      st.local[f.name] = { type: f.type, size: got, file: final };
      queue.delete(f.name); save();
    } catch (e) {
      if (e.gone) { queue.delete(f.name); st.missed++; try { fs.unlinkSync(part); } catch {} save(); return; }
      throw why ? Object.assign(new Error(why), { aborted: true }) : e;
    } finally { clearTimeout(timer); abort = null; down = null; }
  }

  // ---- Sunucu ----
  async function server(method, q, body) {
    const t = o.target();
    if (!t) throw new Error('Uzaktan erişim (dedplay) ayarlı değil');
    const r = await fetch(t.url.replace(/\/+$/, '') + '/api/box-tunnel/upload?' + new URLSearchParams(Object.assign({ dashcam: '1' }, q)), {
      method, body, redirect: 'manual', signal: AbortSignal.timeout(method === 'PUT' ? 180000 : 20000),
      headers: Object.assign({ 'x-tp-key': t.boxKey }, body ? { 'Content-Type': 'application/octet-stream' } : {})
    });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch { throw new Error('Sunucu: HTTP ' + r.status + (r.status === 404 || r.status === 200 ? ' (dedplay sunucusu güncel değil)' : '')); }
    if (r.status === 409) return { conflict: true, offset: Number(j.offset) || 0 };
    if (!r.ok || j.error) throw new Error(j.error || 'Sunucu: HTTP ' + r.status);
    srvOk = true; srvErr = '';
    if (j.store) store = j.store;
    return j;
  }
  function markSent(name) {
    const l = st.local[name];
    if (l) { try { fs.unlinkSync(l.file); } catch (e) { if (e.code !== 'ENOENT') console.log('Dashcam aktarım: kutudan silinemedi: ' + e.message); } }
    delete st.local[name]; queue.delete(name);
    try { fs.unlinkSync(path.join(TMP, name + '.part')); } catch {}
    st.sent[name] = 1;
  }
  let chunkNow = Math.min(T.chunk, 8 * 1024 * 1024);
  async function upload(name) {
    const l = st.local[name];
    const size = fs.statSync(l.file).size, q = { name, type: l.type, size: String(size) };
    const up = { name, done: 0, total: size };
    ups.set(name, up);
    const fh = await fs.promises.open(l.file, 'r');
    let ok = false;
    try {
      const c = await server('GET', q);
      let off = c.have ? size : c.offset > size ? 0 : c.offset || 0, conflicts = 0;
      ok = !!c.have;
      const buf = Buffer.alloc(Math.min(T.chunk, size));
      while (!ok) {
        if (st.stopped) throw new Error('durduruldu');
        if (!st.local[name]) throw new Error('silindi');
        if (off >= size) off = 0;
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, chunkNow, size - off), off);
        const t0 = Date.now();
        const r = await server('PUT', Object.assign({ offset: String(off) }, q), buf.subarray(0, bytesRead));
        if (r.conflict) { if (++conflicts > 5) throw new Error('Sunucudaki parça uyuşmuyor'); off = r.offset > size ? 0 : r.offset; continue; }
        // Parça boyu bağlantıya uyar: hızlıyken büyür (her parçada cevap beklemek yavaşlatıyor), yavaşken küçülür
        const ms = Date.now() - t0;
        sentLog.push({ t: Date.now(), ms, n: bytesRead });
        if (ms < 6000 && bytesRead >= chunkNow) chunkNow = Math.min(T.chunk, chunkNow * 2);
        else if (ms > 30000) chunkNow = Math.max(1024 * 1024, chunkNow >> 1);
        if (r.done) { if (r.size !== size) throw new Error('Sunucudaki boyut farklı'); ok = true; }
        off = r.done ? size : r.offset; up.done = off;
      }
    } catch (e) { chunkNow = Math.max(1024 * 1024, chunkNow >> 1); throw e; }
    finally { await fh.close(); ups.delete(name); }
    if (!st.local[name]) return;   // bu arada "Bekleyenleri sil"e basıldı
    markSent(name);
    st.count++; st.lastAt = Date.now(); st.lastName = name;
    save();
  }

  // ---- Döngüler ----
  let stopped = false;
  async function camLoop() {
    let lastTry = 0;
    while (!stopped) {
      await sleep(T.loop);
      if (!dashcam.enabled() || !o.target()) continue;
      if (st.stopped && !st.stopAt) {   // yeni durduruldu: nereye kadar gönderileceğini kameradan öğren
        try { if (wifi && !wifi.onCamera) throw 0; await list(); } catch {}
        if (st.stopped) { st.stopAt = st.newest || '0'; save(); }
        continue;
      }
      if (waiting() || (wifi && !wifi.onCamera)) continue;
      try {
        if (Date.now() - lastList > T.list) {
          if (Date.now() - lastTry < T.listRetry && camOk === false && lastList) continue;
          lastTry = Date.now();
          await list();
          camOk = true; camErr = ''; camAt = Date.now();
        }
        while (!stopped && queue.size && !waiting() && Date.now() - lastList < T.list) {
          const f = order([...queue.values()])[0];
          bufferFull = !(await fits(f.size));
          if (bufferFull) break;
          if (srvOk) { try { if ((await server('GET', { name: f.name, type: f.type, size: String(f.size) })).have) { markSent(f.name); save(); continue; } } catch {} }
          if (waiting()) break;
          try { await download(f); }
          catch (e) { if (!e.aborted) f.tries = (f.tries || 0) + 1; throw e; }   // sorunlu dosya kuyruğu tıkamasın
          camOk = true; camErr = ''; camAt = Date.now();
        }
      } catch (e) {
        if (e.aborted && waiting()) continue;
        camFail(e);
        console.log('Dashcam aktarım (kamera): ' + e.message);
        await sleep(T.loop);
      }
    }
  }
  async function upLoop(no) {
    let lastInfo = 0;
    while (!stopped) {
      await sleep(Math.min(T.loop, 2000));
      if (!dashcam.enabled() || !o.target() || st.stopped) continue;
      try {
        const names = order(Object.entries(st.local).filter(([name]) => !ups.has(name)).map(([name, x]) => ({ name, type: x.type })));
        if (names.length) await upload(names[0].name);
        else if (!no && !ups.size && Date.now() - lastInfo > 60000) { lastInfo = Date.now(); await server('GET', {}); }
      } catch (e) {
        if (e.code === 'ENOENT') { for (const n of Object.keys(st.local)) if (!fs.existsSync(st.local[n].file)) delete st.local[n]; save(); continue; }
        if (st.stopped || e.message === 'silindi') continue;
        srvOk = false;
        srvErr = /fetch failed|aborted|timeout/i.test(e.message) ? 'Sunucuya ulaşılamıyor (kutuda internet yok ya da sunucu kapalı)' : e.message;
        await sleep(T.retry);
      }
    }
  }
  // Wi-Fi durumu ayrı izlenir: uzun süren liste/indirme sırasında da güncel kalsın
  (async () => { while (!stopped) { if (dashcam.enabled()) await pollWifi(); await sleep(T.loop); } })();
  camLoop();
  for (let i = 0; i < T.parallel; i++) upLoop(i);   // aynı anda birkaç dosya: tek bağlantının hız sınırına takılmasın

  function status() {
    const local = Object.values(st.local);
    let level = 'ok', text;
    const live = dashcam.isLive(), paused = Date.now() < pauseUntil;
    if (!dashcam.enabled()) { level = 'bad'; text = 'Kamera anahtarı girilmemiş'; }
    else if (!o.target()) { level = 'bad'; text = 'Kayıt yapılmıyor: Uzaktan erişim (dedplay) ayarlı değil'; }
    else if (st.stopped) { level = 'warn'; text = 'Durduruldu: kayıtlar sunucuya gitmiyor'; }
    else if (live) { level = 'warn'; text = 'Canlı izleme açık: kayıt aktarımı bekliyor'; }
    else if (paused) { level = 'warn'; text = 'Ara verildi: kayıt aktarımı bekliyor'; }
    else if (camOk === false) { level = 'bad'; text = wifi && wifi.onCamera ? 'Kamera bağlı ama kayıtlar okunamıyor' : 'Kamera bağlı değil: kayıt yapılmıyor'; }
    else if (srvOk === false) { level = 'bad'; text = 'Sunucuya kayıt yapılamıyor'; }
    else if (camOk == null || srvOk == null) { level = 'warn'; text = 'Kontrol ediliyor…'; }
    else if (notRecording) { level = 'bad'; text = 'Kamera yeni kayıt yazmıyor'; }
    else if (bufferFull) { level = 'warn'; text = 'Kutuda yer doldu: önce bekleyenler gönderiliyor'; }
    else text = queue.size + local.length ? 'Kayıtlar sunucuya gidiyor' : 'Bütün kayıtlar sunucuda';
    const prog = x => x && { name: x.name, done: x.done, total: x.total, speed: speed(x) };
    return { level, text, live, stopped: st.stopped, pausedUntil: paused ? pauseUntil : 0, camera: { ok: camOk, error: camErr, at: camAt }, server: { ok: srvOk, error: srvErr },
      onCamera: wifi ? !!wifi.onCamera : null, wifi, onCamCount: queue.size, onBox: local.length, onBoxBytes: local.reduce((a, x) => a + x.size, 0),
      count: st.count, lastAt: st.lastAt, lastName: st.lastName, missed: st.missed, down: prog(down), up: [...ups.values()].map(x => ({ name: x.name, done: x.done, total: x.total })), upSpeed: upSpeed(), store };
  }
  return { status,
    holdForLive() { if (abort) abort('canlı izleme'); },
    pause(min) { pauseUntil = min > 0 ? Date.now() + min * 60000 : 0; if (min > 0 && abort) abort('ara verildi'); },
    setStopped(on) {
      if (on === st.stopped) return;
      st.stopped = on; save(); lastList = 0;
      if (on && abort) abort('durduruldu');
      console.log('Dashcam aktarım: ' + (on ? 'durduruldu' : 'devam ediyor'));
    },
    // Bekleyenleri sil: kutudakiler silinir, kamerada sıradakiler gönderilmez (kameranın SD kartına dokunulmaz)
    discard() {
      const names = new Set([...Object.keys(st.local), ...queue.keys()]);
      if (down) names.add(down.name);
      if (abort) abort('bekleyenler silindi');
      for (const n of names) markSent(n);
      save();
      console.log('Dashcam aktarım: bekleyen ' + names.size + ' kayıt gönderilmeden silindi');
      return names.size;
    },
    refresh() { lastList = 0; },
    stop() { stopped = true; if (abort) abort('kapanıyor'); } };
};
