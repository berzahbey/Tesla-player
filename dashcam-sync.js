// Dashcam aktarımı (kutu tarafı): kameranın SD kartına yazılan her kayıt sunucuya gider (dashcam-store.js).
//
//   kamera SD kartı --Wi-Fi--> kutu (geçici) --internet--> dedplay --(sunucu "tamam" deyince)--> kutudan silinir
//
//  - İndirme ve gönderme ayrı yürür: internet kesilse de kutuya inmeye, kamera kopsa da inenler gitmeye devam eder.
//  - Acil kayıtlar önce, sonra en yeniden eskiye (kamera dolunca en eskinin üstüne yazar: yetişilemezse en yeniler kurtulur).
//  - Yarım kalan dosya kaldığı bayttan devam eder. Kutu yeniden başlasa da kaldığı yerden sürer.
//  - Yalnızca bu sürüm kurulduktan sonra çekilenler gider (since).
//  - Acil kayıtlar her durumda gider: durdurulmuşken de, kutudaki bekleme alanı doluyken de; dakikada bir aranır, gelince
//    normal kayıtların gönderilmesi ona yol verir (kaldığı yerden sonra sürer). "Bekleyenleri sil" onlara dokunmaz.
//  - Bütün kayıtlar kutuya iner (Wi-Fi, SIM harcamaz), kutuda 10 GB boş yer kalana kadar. Yer bitince en eski normal kayıt
//    silinip yenisine yer açılır; sunucuya ulaşmamış acil kayıt silinmez.
//  - Kutudaki klasörler (ana dizinde Dashcam/): Gidecek (sırada), Acil (sırada), Gönderilmeyen (kutuda saklanır).
//  - Araç 3 dakikadan uzun süredir duruyorsa normal kayıtlar gönderilmez (kısa duraklamalar gider): önce kutunun GPS'ine bakılır,
//    GPS o sırada yoksa (kapalı otopark, tünel, kutu kapalı) görüntüye (dashcam-still.js). Duranlar Gönderilmeyen'e ayrılır.
//  - Durdur: devam edilene kadar normal kayıtlar sunucuya gitmez (kutu yeniden başlasa da) ama kutuya inmeye devam eder.
//    O arada çekilenler sonra da gönderilmez (Gönderilmeyen); durdurmadan önce sırada bekleyenler devam edince gider.
//  - Canlı izleme açıkken kameradan indirme bekler (kamera ikisini birlikte kaldırmıyor); kapanınca sürer.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Readable } = require('stream');

const NAME = /^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = function startSync(o) {
  const { dashcam, dataDir } = o;                 // o.target(): { url, boxKey } | null
  const T = Object.assign({ loop: 5000, list: 5 * 60000, listRetry: 30000, extra: 30 * 60000, event: 60000, retry: 15000, stall: 45000, chunk: 48 * 1024 * 1024, parallel: 3 }, o.timing);
  const GRACE = 3 * 60000;   // araç durduktan sonra bu kadar süre daha gönderilir
  const MIN_FREE = o.minFree || 10e9, MIN_FREE_EVENT = o.minFreeEvent || 5e8;
  const OLD = path.join(dataDir, 'dashcam-aktarim'), FILE = path.join(dataDir, 'dashcam-sync.json');
  const DIRS = { send: 'Gidecek', event: 'Acil', keep: 'Gönderilmeyen' };
  // Ana dizindeki klasöre yazılamıyorsa (dosya izni yok) uygulamanın kendi klasörü
  function base() {
    for (const d of [o.boxDir && o.boxDir(), OLD]) {
      if (!d) continue;
      try { for (const s of Object.values(DIRS)) fs.mkdirSync(path.join(d, s), { recursive: true }); fs.accessSync(path.join(d, DIRS.send), fs.constants.W_OK); return d; } catch {}
    }
    throw new Error('Kutuda dashcam klasörü açılamadı');
  }
  const kindOf = f => f.keep ? 'keep' : f.type === 'event' ? 'event' : 'send';
  const dirFor = f => path.join(base(), DIRS[kindOf(f)]);
  const partFor = f => path.join(dirFor(f), '.' + f.name + '.part');

  const st = { sent: {}, local: {}, count: 0, lastAt: 0, lastName: '', missed: 0, since: '', newest: '', stopped: false, holiday: false, stopAt: '', skips: [], pending: {},
    skipStill: true, still: 0, stillBytes: 0, sentBytes: 0, day: {}, dropped: 0, droppedUnsent: 0, clock: null, gps: {}, moved: {} };
  try { Object.assign(st, JSON.parse(fs.readFileSync(FILE, 'utf-8'))); } catch {}
  function save() {
    st.pending = Object.fromEntries(queue);
    const k = Object.keys(st.sent);
    if (k.length > 9000) k.sort().slice(0, k.length - 8000).forEach(n => delete st.sent[n]);
    try {   // önce diske tam yazılsın: elektrik aniden kesilse de (araç uyuyunca kutu kapanır) durdurma ve sıra kaybolmasın
      const fd = fs.openSync(FILE + '.tmp', 'w');
      try { fs.writeFileSync(fd, JSON.stringify(st)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(FILE + '.tmp', FILE);
    } catch (e) { console.log('Dashcam aktarım: durum yazılamadı: ' + e.message); }
  }
  // Yeniden başlatma: dosyası kaybolmuş bekleyenleri unut
  // Dosyası kaybolanlar: normal kayıt Dosyalar'dan elle silinmiştir (yeniden inmesin), acil kayıt kameradan yeniden alınır.
  // Klasörün kendisi yoksa (depolama henüz bağlanmamış) dokunma.
  function prune() {
    for (const [n, x] of Object.entries(st.local)) {
      if (fs.existsSync(x.file) || !fs.existsSync(path.dirname(x.file))) continue;
      if (x.type !== 'event') st.sent[n] = 1;
      delete st.local[n];
    }
  }
  prune();
  // Durum dosyasında olmayan kayıtları (ör. durum yazılamadan kapandıysa) klasörlerinden tanı
  function adopt() {
    let d; try { d = base(); } catch { return; }
    for (const [k, s] of Object.entries(DIRS)) for (const n of fs.readdirSync(path.join(d, s))) {
      const file = path.join(d, s, n);
      if (n.startsWith('.')) { if (n.endsWith('.part') && !st.pending[n.slice(1, -5)]) { try { fs.unlinkSync(file); } catch {} } continue; }
      if (!NAME.test(n) || !/^20\d{12}/.test(n) || st.local[n]) continue;
      if (st.sent[n]) { if (k !== 'keep') { try { fs.unlinkSync(file); } catch {} } continue; }
      st.local[n] = Object.assign({ type: k === 'event' ? 'event' : 'record', size: fs.statSync(file).size, file }, k === 'keep' ? { keep: 'still' } : {});
    }
    // Eski sürümün yarım dosyaları
    for (const n of fs.readdirSync(OLD)) if (n.endsWith('.part')) { try { fs.unlinkSync(path.join(OLD, n)); } catch {} }
  }
  try { fs.mkdirSync(OLD, { recursive: true }); adopt(); } catch (e) { console.log('Dashcam aktarım: kutudaki kayıtlar okunamadı: ' + e.message); }

  // Sıradakiler diskte de tutulur: kutu kapanıp açılınca kartın tamamını yeniden listelemek gerekmesin
  const queue = new Map(Object.entries(st.pending));
  let camOk = null, camErr = '', camAt = 0, srvOk = null, srvErr = '', store = null, wifi = null, notRecording = false;
  const ups = new Map();   // şu an gönderilenler
  const sentLog = [];      // son 1 dakikada giden parçalar (hız için)
  let down = null, pauseUntil = 0, abort = null, lastList = 0, lastExtra = 0, prevSeen = {}, bufferFull = false;
  let lastEvent = 0, checking = '';
  const isEvent = x => !!x && x.type === 'event';
  const blocked = () => dashcam.isLive() || Date.now() < pauseUntil;   // kamera başka işte: acil kayıt da alınamaz
  // Acil kayıt hep önde; hata veren acil kayıt biraz bekleyip yeniden öne geçer (o arada kuyruğu tıkamasın)
  const order = a => a.sort((x, y) => isEvent(y) - isEvent(x) || (x.tries || 0) - (y.tries || 0) || (x.name < y.name ? 1 : -1));
  const nextOf = a => order(a.filter(x => !((x.next || 0) > Date.now())))[0];
  const backoff = x => { x.tries = (x.tries || 0) + 1; if (isEvent(x)) x.next = Date.now() + Math.min(300000, x.tries * T.retry); };
  // Gönderilmeyi bekleyen (ya da gönderilen) acil kayıt varken normal kayıtlar yol verir
  // Kutudaki bir kayıt izleniyor: izlenen dosya gönderilip silinmesin; uzaktan izleniyorsa normal gönderim SIM'i ona bıraksın
  let watch = { name: '', until: 0, remote: false };
  const watched = n => Date.now() < watch.until && n === watch.name;
  const watchBusy = () => Date.now() < watch.until && watch.remote;
  const eventWaiting = () => Object.values(st.local).some(x => isEvent(x) && !((x.next || 0) > Date.now()));
  function countDay(key, n) {
    const d = new Date(), k = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    if (st.day.d !== k) st.day = { d: k, sent: 0, still: 0 };
    st.day[key] += n;
  }
  const skipped = n => st.skips.some(s => n > s.from && n < s.to);
  // Durdurulmuşken çekilenler kutuya iner ama gönderilmez
  const heldNow = n => skipped(n) || (st.stopped && !!st.stopAt && n > st.stopAt);
  // Kamera saati (dosya adları) ile kutu saati arasındaki fark: canlı izlerken ya da kamera yokken durdurup başlatınca
  // sınır kameraya sorulamaz, saatten bulunur. Yeni beliren kayıt az önce başlamıştır; en küçük fark en doğrusudur.
  const stampMs = n => { const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(n); return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : NaN; };
  const camStamp = t => new Date(t - st.clock).toISOString().replace(/\D/g, '').slice(0, 14);
  function learnClock(name) {
    const d = Date.now() - stampMs(name);
    if (!Number.isNaN(d) && (st.clock == null || d < st.clock || d - st.clock > 600000)) st.clock = d;
  }
  const away = () => blocked() || (wifi && !wifi.onCamera);
  const known = n => st.sent[n] || st.local[n] || queue.has(n);
  // Acil kayıt: aynı adla normal kayıt olarak alınmış ya da gönderilmiş olması yetmez (kamera kaydı sonradan acil klasörüne taşıyabilir).
  // st.sent: 2 = acil olarak gönderildi, 1 = normal kayıt ya da eski sürüm (sunucuya bir kez sorulur, oradaysa yeniden gitmez)
  const knownEvent = n => st.sent[n] === 2 || isEvent(st.local[n]) || isEvent(queue.get(n));
  // Kameradaki son acil kayıtlar (Dashcam sayfasında durumlarıyla görünür)
  let evSeen = null;
  const evState = n => st.sent[n] === 2 ? 'sent' : ups.has(n) ? 'sending' : st.local[n] ? 'box' : 'camera';
  function toEvent(f, size, dir) {
    const l = st.local[f.name];
    if (l) {
      if (ups.has(f.name) || checking === f.name) return;   // şu an okunuyor: sonraki bakışta
      const to = path.join(base(), DIRS.event, f.name);
      try { fs.renameSync(l.file, to); } catch (e) { console.log('Dashcam aktarım: acil kayıt ayrılamadı: ' + f.name + ': ' + e.message); return; }
      st.local[f.name] = { type: 'event', size: l.size, file: to };
    } else {
      if (down && down.name === f.name) return;
      delete st.sent[f.name];
      queue.set(f.name, { name: f.name, type: 'event', dir, size });
    }
    console.log('Dashcam aktarım: acil kayıt bulundu: ' + f.name + (l ? ' (kutudaydı, sunucuya gidecek)' : ''));
  }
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
  // ---- Araçta izleme önce gelir: kutudan video/kanal akarken ya da SIM'den bir şey izlenirken (Tesla'nın canlı kanalı kutunun
  // sunucusundan geçmez, SIM'in indirme hızından anlaşılır) normal kayıtların aktarımı yavaşlar. Acil kayıtlar etkilenmez.
  const TV = Object.assign({ hold: 30000, simBps: 1.2e6, simLow: 0.3e6, lowFor: 15000, camRate: 3e6, chunk: 2 * 1024 * 1024 }, o.tv);
  // Hotspot'taki cihazın indirmesi (ör. Tesla güncellemesi) zayıf SIM'de yavaş görünür: 15 saniye süren
  // düşük hız da yeter; tek tük arka plan trafiği yavaşlatmaz. Kendi gönderimimizin
  // geri dönen onay paketleri indirme sayılmasın diye gönderilenin %5'i düşülür.
  let tvUntil = 0, mediaUntil = 0, simLast = null, lowSince = 0;
  // ---- Tatil modu: SIM kotası az (yurt dışı); normal kayıtlar kutuda bekler, yalnızca kotasız Wi-Fi ya da kabloda gider.
  // Bağlantı türü bilinmiyorsa SIM sayılır.
  let net = null;
  const offSim = () => !!net && Date.now() - net.at < 20000 && net.internet && (net.via === 'wifi' || net.via === 'kablo') && net.metered === false;
  const waitWifi = () => st.holiday && !offSim();
  const tvBusy = () => Date.now() < tvUntil;
  const mediaBusy = () => Date.now() < mediaUntil;   // kutunun kendisi video veriyor: işlemciyi yoran inceleme de bekler
  async function pollTv() {
    if (o.mediaOpen && o.mediaOpen()) tvUntil = mediaUntil = Date.now() + TV.hold;
    const j = await device('/sysinfo');
    net = j && { at: Date.now(), via: j.via, internet: j.internet === true, metered: j.metered };
    if (!j || !(j.mobileRx >= 0) || !j.ts) { simLast = null; lowSince = 0; return; }
    const tx = j.mobileTx >= 0 ? j.mobileTx : 0;
    if (simLast && j.ts > simLast.ts) {
      const bps = (j.mobileRx - simLast.rx - Math.max(0, tx - simLast.tx) * 0.05) * 8000 / (j.ts - simLast.ts);
      if (bps <= TV.simLow) lowSince = 0;
      else if (!lowSince) lowSince = simLast.ts;
      if (bps > TV.simBps || (lowSince && j.ts - lowSince >= TV.lowFor)) tvUntil = Date.now() + TV.hold;
    }
    simLast = { rx: j.mobileRx, tx, ts: j.ts };
  }
  // ---- GPS (Android tarafı): hangi dakikada konum vardı, araç hareket etti mi ----
  // st.gps[dakika] = [konum görülen 5 sn'lik ölçüm sayısı, hareket 0/1]; 3 gün tutulur (geç inen kayıtlar için)
  let gps = null, gpsPruned = 0;
  // Kutu kapalıyken (fişi çekik, araç uykuda) kamera çekmeye devam eder. Kutu kapanmadan önceki son konumla açıldığındaki ilk konum
  // aynıysa aradaki dakikalar "duruyor" sayılır; işaret 1: araç gidip aynı yere dönmüş olabilir, görüntüye de bakılır.
  const bootAt = Date.now(), SAME_PLACE = 100, DROVE = 0.8;
  let gapDone = 0;
  function fillGap(g) {
    if (!(g.gapTo > 0) || g.gapTo === gapDone) return;
    gapDone = g.gapTo;
    if (!(g.gapMeters >= 0 && g.gapMeters <= SAME_PLACE) || !(g.gapFrom < g.gapTo) || g.gapTo - g.gapFrom > 3 * 86400000) return;
    for (let m = Math.floor(g.gapFrom / 60000); m <= Math.floor(g.gapTo / 60000); m++) {
      const x = st.gps[m];
      if (!x || (!x[1] && x[0] < 6)) st.gps[m] = [12, 0, 1];
    }
    let n = 0;   // görüntüyle "gitsin" denmiş ama henüz gitmemiş olanlara yeniden bak
    for (const [name, x] of Object.entries(st.local)) {
      const t = stampMs(name) + st.clock;
      if (x.type === 'record' && !x.keep && x.checked && !x.done && !ups.has(name) && t > g.gapFrom && t < g.gapTo && gpsMoved(name) === false) { x.checked = false; n++; }
    }
    save();
    if (g.gapTo - g.gapFrom > 120000) console.log('Dashcam aktarım: kutu kapalıyken araç yerinden oynamamış (' + Math.round((g.gapTo - g.gapFrom) / 60000) + ' dk)' + (n ? ', ' + n + ' kayda yeniden bakılacak' : ''));
  }
  const inGap = name => { const t = stampMs(name) + st.clock; for (let m = Math.floor(t / 60000); m <= Math.floor((t + 75000) / 60000); m++) if (st.gps[m] && st.gps[m][2]) return true; return false; };
  // Kutu açılmadan çekilmiş kayıt: ilk GPS konumu gelene kadar (en çok 10 dk) karar verme. Konum geldiği hâlde karşılaştırma
  // yoksa (saklanmış eski konum yok: ilk kurulum) bekleme.
  let fixes = 0;
  const gapWait = name => !!(gps && gps.supported && gps.permission && gps.enabled && gps.gapTo === 0 && fixes < 4) && Date.now() - bootAt < 600000
    && st.clock != null && stampMs(name) + st.clock < bootAt && gpsMoved(name) == null;
  async function pollGps() {
    const j = await device('/gps/status');
    gps = j && j.gps ? j.gps : null;
    if (!gps) return;
    fillGap(gps);
    const now = Date.now(), slot = t => { const m = Math.floor(t / 60000); return st.gps[m] || (st.gps[m] = [0, 0]); };
    if (gps.fixAgeMs >= 0 && gps.fixAgeMs < 5000) { slot(now)[0]++; fixes++; }
    if (gps.movingAgeMs >= 0 && gps.movingAgeMs < 15000) slot(now - gps.movingAgeMs)[1] = 1;
    if (now - gpsPruned > 60000) {
      gpsPruned = now;
      const old = Math.floor(now / 60000) - 3 * 1440;
      for (const m of Object.keys(st.gps)) if (m < old || m > now / 60000 + 5) delete st.gps[m];
      save();
    }
  }
  // true: gitsin (kayıt sırasında ya da öncesindeki 3 dakikada hareket var), false: 3 dakikadan uzun süredir duruyor, null: GPS bilmiyor.
  // Saat farkı en çok bir kayıt boyu şaşabilir: bir dakika daha geriye bakılır
  function gpsMoved(name) {
    const t = stampMs(name) + st.clock;
    if (st.clock == null || Number.isNaN(t)) return null;
    let all = true;
    for (let m = Math.floor((t - 60000 - GRACE) / 60000); m <= Math.floor((t + 75000) / 60000); m++) {
      const g = st.gps[m];
      if (g && g[1]) return true;
      if (!g || g[0] < 6) all = false;   // o dakikanın en az yarısında konum yoksa emin değiliz
    }
    return all ? false : null;
  }
  // GPS yokken aynı kural görüntüyle: önceki 3 dakikada hareketli kayıt var mı; öncekilerden incelenmeyen varsa null (bekle)
  function recentMove(name) {
    const t = stampMs(name), near = n => { const d = t - stampMs(n); return d > 0 && d <= GRACE + 30000; };
    if (Object.keys(st.moved).some(near)) return true;
    const open = [...queue.values()].some(x => x.type === 'record' && !x.keep && near(x.name))
      || Object.entries(st.local).some(([n, x]) => needsCheck(x) && !x.same && near(n));
    return open ? null : false;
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
  async function list(eventsOnly) {
    const types = eventsOnly ? ['event'] : ['record', 'event'];
    if (!eventsOnly && Date.now() - lastExtra > T.extra) types.push('bt_video', 'photo');
    const cur = {};
    for (let i = 0; i < types.length; i++) {
      const type = types[i], folder = dashcam.FOLDERS.find(f => f.type === type);
      // En yeniden geriye, bilinen (ya da kurulumdan eski) bir sayfaya gelene kadar
      let l;
      try { l = await dashcam.listFiles(type, 0, { stop: page => (!st.since && !T.all) || page.every(f => (type === 'event' ? knownEvent(f.name) : known(f.name)) || f.name < st.since) }); }
      catch (e) { if (type === 'record' || eventsOnly || !dashcam.connected()) throw e; console.log('Dashcam aktarım: ' + folder.name + ' okunamadı: ' + e.message); continue; }   // yan klasör okunamazsa döngü kayıtları yine gitsin
      // Kurulumdan önceki kayıtlar gitmez (dolu bir SD kart onlarca GB mobil veri harcardı): o an yazılmakta olandan başla
      if (type === 'event') evSeen = l.filter(f => NAME.test(f.name)).slice(0, 5).map(f => f.name);
      if (type === 'record' && l[0]) {
        if (st.stopAt && !st.stopped) {   // devam edildi: durdurma ile şu an yazılan kayıt arası atlanır
          if (l[0].name > st.stopAt) st.skips = st.skips.concat({ from: st.stopAt, to: l[0].name }).slice(-200);
          st.stopAt = '';
        }
        if (st.newest && l[0].name > st.newest && lastList && Date.now() - lastList < T.list * 2) learnClock(l[0].name);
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
        if (type === 'event') { if (stable && f.name >= st.since && !knownEvent(f.name)) toEvent(f, size, folder.dir); return; }
        if (stable && f.name >= st.since && !known(f.name)) queue.set(f.name, Object.assign({ name: f.name, type, dir: folder.dir, size }, heldNow(f.name) ? { keep: 'stop' } : {}));
      });
    }
    lastEvent = Date.now();
    if (eventsOnly) { Object.assign(prevSeen, cur); save(); return; }
    prevSeen = cur;
    if (types.length > 2) lastExtra = Date.now();
    lastList = Date.now(); save();
  }
  const camFail = e => { camOk = false; camErr = e.message; };

  async function freeSpace() { try { const s = await (o.statfs || fs.promises.statfs)(base()); return s.bavail * s.bsize; } catch { return null; } }
  // Yer aç: en eski normal kayıt silinir (acil kayıt, gönderilen ve incelenen dosya hariç). Daha eski bir kayıt için yenisi silinmez.
  async function makeRoom(f) {
    let free = await freeSpace();
    if (free == null) return true;
    const min = isEvent(f) ? MIN_FREE_EVENT : MIN_FREE;   // acil kayıt normal kayıtların yer sınırını beklemez
    while (free - f.size < min) {
      let old = '';
      for (const [n, x] of Object.entries(st.local)) if (!isEvent(x) && !ups.has(n) && n !== checking && (isEvent(f) || n < f.name) && (!old || n < old)) old = n;
      if (!old) return false;
      const x = st.local[old];
      try { fs.unlinkSync(x.file); } catch (e) { if (e.code !== 'ENOENT') { console.log('Dashcam aktarım: eski kayıt silinemedi: ' + e.message); return false; } }
      delete st.local[old]; st.sent[old] = 1; st.dropped++; if (!x.keep) st.droppedUnsent++;
      console.log('Dashcam aktarım: kutuda yer açmak için en eski kayıt silindi: ' + old + (x.keep ? '' : ' (sunucuya gitmemişti)'));
      save();
      free += x.size;
    }
    return true;
  }
  // Kaydı gönderilmeyenlere ayır
  async function hold(name, why) {
    const l = st.local[name], to = path.join(base(), DIRS.keep, name);
    l.keep = why;   // taşınmadan önce: o sırada gönderme sırasına alınmasın
    try { await fs.promises.rename(l.file, to); l.file = to; }
    catch (e) {
      if (e.code !== 'EXDEV') console.log('Dashcam aktarım: taşınamadı: ' + e.message);
      else { try { await fs.promises.copyFile(l.file, to); fs.unlinkSync(l.file); l.file = to; } catch (x) { console.log('Dashcam aktarım: taşınamadı: ' + x.message); } }
    }
  }
  async function download(f) {
    const part = partFor(f), final = path.join(dirFor(f), f.name);
    let off = 0; try { off = fs.statSync(part).size; } catch {}
    const ac = new AbortController();
    let why = '';
    abort = w => { why = w; ac.abort(); };
    let timer = setTimeout(() => abort('kamera veri göndermiyor'), T.stall);
    down = { name: f.name, type: f.type, done: off, total: f.size, moved: 0, t0: Date.now() };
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
      await require('stream/promises').pipeline(src, async function* (s) {
        for await (const b of s) {
          down.done += b.length; down.moved += b.length;
          clearTimeout(timer); timer = setTimeout(() => abort('kamera veri göndermiyor'), T.stall);
          yield b;
          // Kameranın Wi-Fi'ı hotspot ile aynı anteni paylaşıyor: izlerken kayıt hızının iki katıyla yetin
          if (tvBusy() && !isEvent(f)) await sleep(b.length / TV.camRate * 1000);
        }
      }, fs.createWriteStream(part, { flags: off ? 'a' : 'w' }), { signal: ac.signal });
      if (st.sent[f.name]) { try { fs.unlinkSync(part); } catch {} return; }
      const got = fs.statSync(part).size;
      if (!got || (total && got !== total)) { if (total && got > total) fs.unlinkSync(part); throw new Error('kayıt eksik indi'); }
      fs.renameSync(part, final);
      st.local[f.name] = Object.assign({ type: f.type, size: got, file: final }, f.keep ? { keep: f.keep } : {});
      queue.delete(f.name); save();
      if (isEvent(f)) console.log('Dashcam aktarım: acil kayıt kutuya indi: ' + f.name);
    } catch (e) {
      if (e.gone) { console.log('Dashcam aktarım: ' + (isEvent(f) ? 'ACİL ' : '') + 'kayıt kamerada bulunamadı: ' + f.name); queue.delete(f.name); st.missed++; try { fs.unlinkSync(part); } catch {} save(); return; }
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
    const q = queue.get(name);
    if (q) { try { fs.unlinkSync(partFor(q)); } catch {} }
    st.sent[name] = isEvent(l) || isEvent(q) ? 2 : 1;
    if (st.sent[name] === 2) console.log('Dashcam aktarım: acil kayıt sunucuda: ' + name);
    delete st.local[name]; queue.delete(name);
  }
  let chunkNow = Math.min(T.chunk, 8 * 1024 * 1024);
  async function upload(name, no) {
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
        if (!st.local[name]) throw new Error('silindi');
        if (!isEvent(l)) {
          if (st.stopped) throw new Error('durduruldu');
          if (waitWifi()) throw Object.assign(new Error('tatil modu'), { yielded: true });
          if (tvBusy() && no) throw Object.assign(new Error('araçta izleniyor'), { yielded: true });   // tek bağlantı kalsın
          if (watchBusy()) throw Object.assign(new Error('kayıt izleniyor'), { yielded: true });
          if (eventWaiting()) throw Object.assign(new Error('acil kayıt önce'), { yielded: true });
        }
        if (off >= size) off = 0;
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, chunkNow, size - off, tvBusy() && !isEvent(l) ? TV.chunk : Infinity), off);
        const t0 = Date.now();
        const r = await server('PUT', Object.assign({ offset: String(off) }, q), buf.subarray(0, bytesRead));
        if (r.conflict) { if (++conflicts > 5) throw new Error('Sunucudaki parça uyuşmuyor'); off = r.offset > size ? 0 : r.offset; continue; }
        // Parça boyu bağlantıya uyar: hızlıyken büyür (her parçada cevap beklemek yavaşlatıyor), yavaşken küçülür
        const ms = Date.now() - t0;
        sentLog.push({ t: Date.now(), ms, n: bytesRead });
        st.sentBytes += bytesRead; countDay('sent', bytesRead);
        if (ms < 6000 && bytesRead >= chunkNow) chunkNow = Math.min(T.chunk, chunkNow * 2);
        else if (ms > 30000) chunkNow = Math.max(1024 * 1024, chunkNow >> 1);
        if (r.done) { if (r.size !== size) throw new Error('Sunucudaki boyut farklı'); ok = true; }
        off = r.done ? size : r.offset; up.done = off;
        if (!ok && tvBusy() && !isEvent(l)) await sleep(Math.min(ms, 10000));   // SIM'in yarısı izleyene kalsın
      }
    } catch (e) { if (!e.yielded) chunkNow = Math.max(1024 * 1024, chunkNow >> 1); throw e; }
    finally { await fh.close(); ups.delete(name); }
    if (!st.local[name]) return;   // bu arada "Bekleyenleri sil"e basıldı
    markSent(name); upErr = '';
    if (l.type !== 'event') console.log('Dashcam aktarım: kayıt sunucuda, kutudan silindi: ' + name + ' (' + Math.round(size / 1e6) + ' MB)');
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
        try { if (blocked() || (wifi && !wifi.onCamera)) throw 0; await list(); } catch {}
        if (st.stopped && !st.stopAt) { st.stopAt = st.newest || '0'; save(); }
      }
      if (blocked() || (wifi && !wifi.onCamera)) continue;
      try {
        if (Date.now() - lastList > T.list) {
          if (Date.now() - lastTry < T.listRetry && camOk === false && lastList) continue;
          lastTry = Date.now();
          prune();
          await list();
          camOk = true; camErr = ''; camAt = Date.now();
        }
        const eventDue = () => st.since && Date.now() - lastEvent > T.event;
        if (eventDue()) { await list(true); camOk = true; camErr = ''; camAt = Date.now(); }
        while (!stopped && queue.size && !blocked() && !(st.stopped && !st.stopAt) && Date.now() - lastList < T.list) {
          if (eventDue()) await list(true);
          const f = nextOf([...queue.values()]);
          if (!f) break;
          bufferFull = !(await makeRoom(f));
          if (bufferFull) break;
          if (srvOk && !f.keep) { try { if ((await server('GET', { name: f.name, type: f.type, size: String(f.size) })).have) { markSent(f.name); save(); continue; } } catch {} }
          if (blocked()) break;
          try { await download(f); }
          catch (e) { if (!e.aborted) backoff(f); throw e; }   // sorunlu dosya kuyruğu tıkamasın
          camOk = true; camErr = ''; camAt = Date.now();
        }
      } catch (e) {
        if (e.aborted && blocked()) continue;
        camFail(e);
        console.log('Dashcam aktarım (kamera): ' + e.message);
        await sleep(T.loop);
      }
    }
  }
  // ---- Duran görüntü ----
  const needsCheck = x => x.type === 'record' && !x.keep && st.skipStill && !!o.isStill && !x.checked;
  // Kayıt biter bitmez inmiş olabilir: baktığımız dakikalar dolmadan GPS'e sorma
  const early = n => !!(gps && gps.permission && st.clock != null && Date.now() < stampMs(n) + st.clock + 140000);
  async function stillLoop() {
    while (!stopped) {
      await sleep(Math.min(T.loop, 2000));
      if (st.stopped) continue;
      const f = order(Object.entries(st.local).filter(([name, x]) => needsCheck(x) && !ups.has(name) && !early(name) && !gapWait(name) && !(mediaBusy() && !x.same && (gpsMoved(name) == null || (inGap(name) && gpsMoved(name) === false))) && !(x.same && recentMove(name) == null)).map(([name, x]) => ({ name, type: x.type, file: x.file, size: x.size })))[0];
      if (!f) continue;
      checking = f.name;
      const mv = gpsMoved(f.name);
      let r;
      if (mv === false && inGap(f.name)) {
        try { r = await o.isStill(f.file); } catch (e) { r = { failed: true, why: e.message }; }
        const same = r.still || (r.worst != null && r.worst < DROVE);   // yanından geçen insan/araba sayılmaz, sürüşte görüntünün tamamı değişir; karanlıkta (ayrıntı yok) konuma güvenilir
        r = { still: same, failed: r.failed, why: same ? 'kutu kapalıyken konum aynı' : r.why };
      } else if (mv != null) r = { still: !mv, why: 'GPS' };
      else if (st.local[f.name].same) r = { still: true, why: 'görüntü' };
      else try { r = await o.isStill(f.file); } catch (e) { r = { still: false, why: e.message, failed: true }; }
      checking = '';
      const l = st.local[f.name];
      if (!l) continue;   // bu arada silindi
      if (mv == null) {
        if (!r.still) {
          st.moved[f.name] = 1;
          const k = Object.keys(st.moved); if (k.length > 600) k.sort().slice(0, k.length - 500).forEach(n => delete st.moved[n]);
        } else {
          l.same = true;
          const near = recentMove(f.name);
          if (near == null) { save(); console.log('Dashcam aktarım: ' + f.name + ' duran görüntü, karar için önceki kayıtlar bekleniyor'); continue; }   // önceki kayıtlar incelenince karar verilir
          if (near) r = { still: false, why: 'kısa duraklama' };
        }
      }
      l.checked = true;
      if (r.still && st.skipStill) {
        await hold(f.name, 'still');
        st.still++; st.stillBytes += f.size; countDay('still', f.size);
      }
      console.log(`Dashcam aktarım: ${f.name} ${r.still ? 'araç 3 dakikadan uzun süredir duruyor, gönderilmiyor' : r.failed ? 'incelenemedi, gönderiliyor' : 'gönderiliyor'} (${r.why})`);
      save();
    }
  }
  let upErr = '';
  async function upLoop(no) {
    let lastInfo = 0;
    while (!stopped) {
      await sleep(Math.min(T.loop, 2000));
      if (!dashcam.enabled() || !o.target()) continue;
      let cur = null;
      try {
        // Normal kayıt: önce duran görüntü mü diye bakılmış olmalı; acil kayıt sırada ya da yoldaysa bekler
        const hold = waitWifi() || eventWaiting() || watchBusy() || (tvBusy() && no > 0);
        cur = nextOf(Object.entries(st.local).filter(([name, x]) => !ups.has(name) && !watched(name) && !x.keep && (isEvent(x) || (!hold && !st.stopped && !needsCheck(x)))).map(([name, x]) => ({ name, type: x.type, next: x.next })));
        if (cur) await upload(cur.name, no);
        else if (!no && !ups.size && Date.now() - lastInfo > 60000) { lastInfo = Date.now(); await server('GET', {}); }
      } catch (e) {
        if (e.code === 'ENOENT') { prune(); save(); continue; }
        if (e.yielded || e.message === 'silindi' || e.message === 'durduruldu') continue;
        const l = cur && st.local[cur.name];
        if (isEvent(l)) backoff(l);
        if (e.message !== upErr) { upErr = e.message; console.log('Dashcam aktarım: gönderilemedi, yeniden denenecek: ' + (cur ? cur.name + ': ' : '') + e.message); }
        srvOk = false;
        srvErr = /fetch failed|aborted|timeout/i.test(e.message) ? 'Sunucuya ulaşılamıyor (kutuda internet yok ya da sunucu kapalı)' : e.message;
        await sleep(T.retry);
      }
    }
  }
  // Wi-Fi durumu ayrı izlenir: uzun süren liste/indirme sırasında da güncel kalsın
  (async () => { while (!stopped) { if (dashcam.enabled()) await pollWifi(); await sleep(T.loop); } })();
  (async () => { while (!stopped) { if (dashcam.enabled()) try { await pollGps(); } catch {} await sleep(Math.min(T.loop, 5000)); } })();
  (async () => { while (!stopped) { if (dashcam.enabled()) try { await pollTv(); } catch {} await sleep(Math.min(T.loop, 5000)); } })();
  camLoop();
  if (o.isStill) stillLoop();
  for (let i = 0; i < T.parallel; i++) upLoop(i);   // aynı anda birkaç dosya: tek bağlantının hız sınırına takılmasın

  // Boş yer ve klasör: durum sayfası için arada bir ölçülür
  let boxFree = null, boxDir = '';
  (async () => { while (!stopped) { boxFree = await freeSpace(); try { boxDir = base(); } catch {} await sleep(Math.max(T.loop, 10000)); } })();
  const sum = a => ({ count: a.length, bytes: a.reduce((n, x) => n + x.size, 0) });

  function status() {
    const all = Object.values(st.local), local = all.filter(x => !x.keep);
    let level = 'ok', text;
    // Şu an gerçekten ne oluyor: "gidiyor" yalnızca dosya yoldayken
    const toCheck = Object.values(st.local).filter(needsCheck).length;
    const doing = ups.size ? 'gidiyor' : local.length > toCheck ? 'sirada' : toCheck ? 'inceleniyor' : [...queue.values()].some(x => !x.keep) ? 'iniyor' : '';
    const live = dashcam.isLive(), paused = Date.now() < pauseUntil;
    if (!dashcam.enabled()) { level = 'bad'; text = 'Kamera anahtarı girilmemiş'; }
    else if (!o.target()) { level = 'bad'; text = 'Kayıt yapılmıyor: Uzaktan erişim (dedplay) ayarlı değil'; }
    else if (st.stopped) { level = 'warn'; text = 'Durduruldu: yalnızca acil kayıtlar sunucuya gidiyor'; }
    else if (live) { level = 'warn'; text = 'Canlı izleme açık: kayıt aktarımı bekliyor'; }
    else if (paused) { level = 'warn'; text = 'Ara verildi: kayıt aktarımı bekliyor'; }
    else if (camOk === false) { level = 'bad'; text = wifi && wifi.onCamera ? 'Kamera bağlı ama kayıtlar okunamıyor' : 'Kamera bağlı değil: kayıt yapılmıyor'; }
    else if (srvOk === false) { level = 'bad'; text = 'Sunucuya kayıt yapılamıyor'; }
    else if (camOk == null || srvOk == null) { level = 'warn'; text = 'Kontrol ediliyor…'; }
    else if (notRecording) { level = 'bad'; text = 'Kamera yeni kayıt yazmıyor'; }
    else if (bufferFull) { level = 'warn'; text = 'Kutuda yer doldu: yeni kayıt alınamıyor'; }
    else if (st.holiday) text = offSim() ? "Tatil modu: Wi-Fi var, bekleyen kayıtlar da gidiyor" : "Tatil modu: SIM'den yalnızca acil kayıtlar gidiyor";
    else text = doing === 'gidiyor' ? 'Kayıtlar sunucuya gidiyor' : doing === 'inceleniyor' ? 'Kayıtlar inceleniyor, sürüşse sunucuya gidecek' : doing === 'sirada' ? 'Kayıtlar gönderilmek üzere sırada'
      : doing === 'iniyor' ? 'Kayıtlar kameradan kutuya iniyor' : 'Gönderilecek kayıtların hepsi sunucuda';
    const prog = x => x && { name: x.name, done: x.done, total: x.total, speed: speed(x) };
    return { level, text, live, stopped: st.stopped, holiday: st.holiday, holidayWait: waitWifi(), slow: tvBusy() || watchBusy(), eventFirst: eventWaiting(), toCheck, waitPrev: Object.values(st.local).filter(x => needsCheck(x) && x.same).length, doing, events: evSeen && evSeen.map(n => ({ name: n, state: n < st.since ? 'old' : evState(n) })), pausedUntil: paused ? pauseUntil : 0, camera: { ok: camOk, error: camErr, at: camAt }, server: { ok: srvOk, error: srvErr },
      onCamera: wifi ? !!wifi.onCamera : null, wifi, gps, onCamCount: queue.size, onBox: local.length, onBoxBytes: local.reduce((a, x) => a + x.size, 0),
      discardable: [...queue.values(), ...local].filter(x => !isEvent(x) && !x.keep).length,
      box: { dir: boxDir, free: boxFree, minFree: MIN_FREE, send: sum(local.filter(x => !isEvent(x))), event: sum(local.filter(isEvent)),
        still: sum(all.filter(x => x.keep === 'still')), stop: sum(all.filter(x => x.keep === 'stop')), dropped: st.dropped, droppedUnsent: st.droppedUnsent }, checking, skipStill: st.skipStill, still: st.still, stillBytes: st.stillBytes, sentBytes: st.sentBytes, day: st.day,
      count: st.count, lastAt: st.lastAt, lastName: st.lastName, missed: st.missed, down: prog(down), up: [...ups.values()].map(x => ({ name: x.name, done: x.done, total: x.total })), upSpeed: upSpeed(), store };
  }
  return { status, tvBusy,
    holdForLive() { lastEvent = 0; if (abort) abort('canlı izleme'); },
    watching(name, remote) { watch = { name, until: Date.now() + 60000, remote: !!remote }; },
    pause(min) { pauseUntil = min > 0 ? Date.now() + min * 60000 : 0; if (min > 0 && abort) abort('ara verildi'); },
    setStopped(on) {
      if (on === st.stopped) return;
      if (away() && st.clock != null) {
        if (on && !st.stopAt) { const c = camStamp(Date.now()); st.stopAt = c > st.newest ? c : st.newest; }
        // O an çekilmekte olan (en çok 1 dakika önce başlamış) kayıt gitsin
        else if (!on && st.stopAt) { st.skips = st.skips.concat({ from: st.stopAt, to: camStamp(Date.now() - 60000) }).slice(-200); st.stopAt = ''; }
      }
      st.stopped = on; save(); lastList = 0;
      console.log('Dashcam aktarım: ' + (on ? 'durduruldu' : 'devam ediyor'));
    },
    // Bekleyenleri sil (acil kayıtlar hariç): kutudakiler silinir, kamerada sıradakiler gönderilmez (kameranın SD kartına dokunulmaz)
    discard() {
      const names = new Set([...Object.entries(st.local), ...queue].filter(([, x]) => !isEvent(x) && !x.keep).map(([n]) => n));
      if (abort && down && names.has(down.name)) abort('bekleyenler silindi');
      for (const n of names) markSent(n);
      save();
      console.log('Dashcam aktarım: bekleyen ' + names.size + ' kayıt gönderilmeden silindi');
      return names.size;
    },
    // Gönderilmeyen klasöründen verilen adları sil (acil ve gidecek kayıtlara dokunmaz); kameradan yeniden inmezler
    deleteKept(names) {
      let n = 0, bytes = 0;
      for (const name of new Set(names)) {
        const l = Object.prototype.hasOwnProperty.call(st.local, name) ? st.local[name] : null;
        if (!l || !l.keep || isEvent(l)) continue;
        try { fs.unlinkSync(l.file); } catch (e) { if (e.code !== 'ENOENT') { console.log('Dashcam aktarım: silinemedi: ' + e.message); continue; } }
        delete st.local[name]; st.sent[name] = 1; n++; bytes += l.size || 0;
      }
      if (n) { save(); console.log('Dashcam aktarım: Gönderilmeyen klasöründen ' + n + ' kayıt elle silindi'); }
      return { removed: n, bytes };
    },
    setHoliday(on) { st.holiday = !!on; save(); console.log('Dashcam aktarım: tatil modu ' + (on ? 'açık' : 'kapalı')); },
    setSkipStill(on) { st.skipStill = !!on; save(); console.log('Dashcam aktarım: duran görüntüyü eleme ' + (on ? 'açık' : 'kapalı')); },
    refresh() { lastList = 0; },
    stop() { stopped = true; if (abort) abort('kapanıyor'); } };
};
