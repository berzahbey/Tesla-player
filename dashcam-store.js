// Dashcam kayıt deposu (dedplay sunucusu tarafı). Kutu, kameranın SD kartındaki her kaydı buraya gönderir (dashcam-sync.js).
//
//  - Klasör: DASHCAM_DIR (ör. /media/Dashcam; USB diskteki klasör bağlanır). İçinde ".dashcam-disk" adlı boş bir dosya
//    olmalı: USB disk takılı değilken Docker boş bir klasör açıp kayıtları sistem diskine yazmasın diye.
//  - DASHCAM_MAX_GB (500): kayıtların toplamı bunu geçmez. DASHCAM_MIN_FREE_GB (81): diskte en az bu kadar boş kalır.
//    Dolunca ilk çekilen kayıt silinir; acil kayıtlar hiç silinmez (elle silinir). Yalnızca kameranın adlandırdığı dosyalar (20261228130455….mp4) silinir.
//  - Düzen: <gün>/20261228130455….mp4 ve <gün>/Acil kayıtlar/…
const fs = require('fs');
const path = require('path');

const GB = 1e9;
const NAME = /^[\w.-]+\.(mp4|mov|ts|jpe?g)$/i;
const STAMP = /^20\d{12}/;
const MARKER = '.dashcam-disk';
const dayOf = n => STAMP.test(n) ? `${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 8)}` : 'Tarihsiz';
const FOLDERS = { record: '', event: 'Acil kayıtlar', bt_video: 'Kısa videolar', photo: 'Fotoğraflar' };

module.exports = function createStore(opt) {
  const dir = String(opt.dir || '').trim();
  const maxBytes = (Number(opt.maxGb) || 500) * GB, minFree = (Number(opt.minFreeGb) || 81) * GB;
  let index = null;   // Map: tam yol -> { name, size }
  let used = 0, lastAt = 0;
  const err = (code, m) => Object.assign(new Error(m), { code });

  function ready() {
    if (!dir) throw err(503, 'Sunucuda dashcam klasörü ayarlı değil (DASHCAM_DIR)');
    if (!fs.existsSync(path.join(dir, MARKER))) { index = null; throw err(503, 'Sunucuda dashcam diski bulunamadı (USB disk takılı mı?)'); }
  }
  async function scan() {
    if (index) return;
    const m = new Map(); let sum = 0;
    const walk = async (d, depth) => {
      for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 3) await walk(f, depth + 1); continue; }
        if (!NAME.test(e.name) || e.name.startsWith('.')) continue;
        const st = await fs.promises.stat(f);
        m.set(f, { name: e.name, size: st.size }); sum += st.size;
      }
    };
    await walk(dir, 0);
    index = m; used = sum;
  }
  const freeBytes = async () => { const s = await (opt.statfs || fs.promises.statfs)(dir); return s.bavail * s.bsize; };
  // Acil kayıtlar kendiliğinden silinmez: yer açarken yalnızca diğerlerine bakılır
  const kept = f => path.basename(path.dirname(f)) === FOLDERS.event;
  const oldest = () => { let a = null; for (const [f, x] of index) if (!kept(f) && STAMP.test(x.name) && (!a || x.name < a.name)) a = { f, name: x.name, size: x.size }; return a; };

  // newerThan: yer ancak bundan daha yeni bir kayıt silinerek açılabiliyorsa vazgeç ({ old: true } hatası)
  async function makeRoom(need, newerThan) {
    let free = await freeBytes();
    while (used + need > maxBytes || free - need < minFree) {
      const o = oldest();
      if (!o) throw err(507, 'Sunucudaki dashcam diskinde yer yok ve silinebilecek eski kayıt kalmadı (acil kayıtlar silinmez)');
      if (newerThan && o.name > newerThan) throw Object.assign(new Error('eski kayıt'), { old: true });
      try { await fs.promises.unlink(o.f); } catch (e) { if (e.code !== 'ENOENT') throw err(500, 'Eski kayıt silinemedi: ' + e.message); }
      index.delete(o.f); used -= o.size;
      console.log('Dashcam deposu: yer açmak için en eski kayıt silindi: ' + o.name);
      for (let d = path.dirname(o.f); d !== dir && d.startsWith(dir + path.sep); d = path.dirname(d)) { try { await fs.promises.rmdir(d); } catch { break; } }
      free = Math.max(await freeBytes(), free + o.size);   // disk boş alanı geç bildirse de fazladan silme
    }
  }
  function target(q) {
    const name = String(q.name || '');
    if (!NAME.test(name) || name.startsWith('.')) throw err(400, 'Dosya adı hatalı');
    const sub = Object.prototype.hasOwnProperty.call(FOLDERS, q.type) ? FOLDERS[q.type] : '';
    const d = path.join(dir, dayOf(name), sub);
    return { name, d, final: path.join(d, name), part: path.join(d, '.' + name + '.upload') };
  }
  const sizeOf = f => { try { return fs.statSync(f).size; } catch { return -1; } };
  async function info() {
    ready(); await scan();
    const o = oldest();
    return { used, max: maxBytes, free: await freeBytes(), minFree, count: index.size, oldest: o ? o.name : '', lastAt };
  }

  let chain = Promise.resolve();   // istekler sırayla: yer açma ile yazma birbirine karışmasın
  const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  // GET ?name&type&size: bu kayıt var mı, yarım kaldıysa kaç bayt gelmiş. Adsız: yalnızca depo bilgisi
  async function check(q) {
    if (!q.name) return { ok: true, store: await info() };
    ready(); await scan();
    const t = target(q), size = Number(q.size) || 0;
    if (index.has(t.final) && (!size || sizeOf(t.final) === size)) return { ok: true, have: true, store: await info() };
    // Disk dolu ve bu kayıt arşivdeki en eskiden de eski: yer açmak için daha yenisi silinmesin, bu kayıt alınmasın
    const o = oldest();
    if (size && o && q.type !== 'event' && STAMP.test(t.name) && t.name < o.name && (used + size > maxBytes || await freeBytes() - size < minFree)) return { ok: true, have: true, old: true, store: await info() };
    return { ok: true, have: false, offset: Math.max(0, sizeOf(t.part)) };
  }
  // PUT ?name&type&size&offset: gövde = ham bayt. Boyut tamamlanınca dosya yerine konur
  // Yer açma ve dizin sırayla; dosya içerikleri aynı anda yazılır (kutu birkaç dosyayı birden gönderiyor)
  const active = new Map();   // yarım dosya -> { left, stop, done }: şu an yazılanlar
  async function put(q, req) {
    const size = Number(q.size), off = Number(q.offset) || 0;
    const w = await serial(async () => {
      ready(); await scan();
      const t = target(q);
      if (!(size > 0)) throw err(400, 'Boyut hatalı');
      // Aynı dosyanın kopmuş ama henüz kapanmamış eski isteği varsa onu bitir
      const old = active.get(t.part);
      if (old) { old.stop(); await old.done; }
      const have = Math.max(0, sizeOf(t.part));
      if (off !== 0 && off !== have) throw Object.assign(err(409, 'Parça sırası bozuk'), { offset: have });
      let others = 0; for (const a of active.values()) others += a.left;
      try { await makeRoom(size - off + others, q.type !== 'event' && STAMP.test(t.name) ? t.name : ''); }
      catch (e) {
        if (!e.old) throw e;
        try { await fs.promises.unlink(t.part); } catch {}
        return { old: true };
      }
      await fs.promises.mkdir(t.d, { recursive: true });
      const x = { t, left: size - off, stop() {}, end: null };
      x.done = new Promise(r => { x.end = r; });
      active.set(t.part, x);
      return x;
    });
    if (w.old) {   // arşiv daha yeni kayıtlarla dolu: alınmış say, kutu bir daha göndermesin
      await new Promise(r => { req.on('end', r); req.on('close', r); req.on('error', r); req.resume(); });
      return { ok: true, done: true, old: true, size };
    }
    const t = w.t;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(t.part, { flags: off > 0 ? 'a' : 'w' });
        let got = off, done = false;
        const fail = e => { if (done) return; done = true; out.once('close', () => reject(e)); out.destroy(); };
        w.stop = () => fail(err(499, 'Yeni istek geldi'));
        if (req.destroyed && !req.complete) return fail(err(499, 'Bağlantı yarıda kesildi'));
        req.on('data', b => { got += b.length; if (got > size) fail(err(400, 'Gelen veri dosyadan büyük')); });
        req.on('error', fail);
        req.on('close', () => { if (!req.complete) fail(err(499, 'Bağlantı yarıda kesildi')); });
        out.on('error', e => { if (!done) { done = true; reject(e); } });
        out.on('finish', () => { if (!done) { done = true; resolve(); } });
        req.pipe(out);
      });
    } finally { if (active.get(t.part) === w) active.delete(t.part); w.end(); }
    const now = sizeOf(t.part);
    if (now < size) return { ok: true, offset: now };
    return serial(async () => {
      await fs.promises.rename(t.part, t.final);
      if (index && index.has(t.final)) used -= index.get(t.final).size;
      if (index) { index.set(t.final, { name: t.name, size }); used += size; }
      lastAt = Date.now();
      return { ok: true, done: true, size, store: await info() };
    });
  }
  function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    (req.method === 'PUT' ? put(req.query, req) : serial(() => check(req.query))).then(j => res.json(j), e => {
      req.resume();
      const c = Number.isInteger(e.code) ? e.code : 500;
      if (c >= 500) console.log('Dashcam deposu: ' + e.message);
      if (!res.headersSent && !res.destroyed) res.status(c === 499 ? 400 : c).json({ error: e.message, offset: e.offset });
    });
  }
  return { handle, info, check, enabled: !!dir };
};
