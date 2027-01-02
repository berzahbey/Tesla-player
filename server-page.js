// "Sunucu" sayfası (/sunucu, /api/server/*): ev sunucusunun durumu, ayarları ve uygulama kısayolları.
// Yalnızca sunucuda açılır (kutunun kendi Box sayfası var). Docker'a ya da sunucuya komut veren hiçbir yol yok:
// uygulama düğmeleri yalnızca elle girilen adresi açar.
// Giriş: Tesla Player ile aynı (Cloudflare Access). Cloudflare üzerinden gelip girişi kanıtlamayan istek reddedilir;
// böylece ileride Access'i unutulmuş bir adres eklense bile bu sayfa oradan açılmaz.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ICONS = ['globe', 'play', 'folder', 'photo', 'music', 'book', 'home', 'download', 'cloud', 'shield', 'chart', 'chat', 'code', 'server'];
const MAX_APPS = 60;
const DISKS_ROOT = path.resolve(process.env.DISKS_ROOT || '/diskler');   // sunucunun /media klasörü buraya bağlanır
// Yalnızca sunucunun kendi diskleri (USB dahil). Ağ ve bulut kaynakları (SMB, NFS, Google Drive, iCloud) okunmaz:
// cevap vermeyen biri okumayı süresiz bekletebilir.
const REAL_FS = /^(ext[234]|btrfs|xfs|zfs|f2fs|vfat|exfat|ntfs3?|fuseblk|hfsplus|fuse\.(mergerfs|ntfs-3g|exfat)|mergerfs|bcachefs)$/;

const readText = f => { try { return fs.readFileSync(f, 'utf-8'); } catch { return null; } };

// Elle yazılan adres: yalnızca http/https, içinde kullanıcı adı/şifre olmadan
function cleanUrl(s) {
  let v = String(s || '').trim();
  if (!v) throw new Error('Adres boş');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = (/^(localhost|\d{1,3}(\.\d{1,3}){3})([:/]|$)/.test(v) ? 'http://' : 'https://') + v;
  let u;
  try { u = new URL(v); } catch { throw new Error('Adres geçersiz'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Adres http:// ya da https:// ile başlamalı');
  if (u.username || u.password) throw new Error('Adrese kullanıcı adı ya da şifre yazma');
  if (u.href.length > 500) throw new Error('Adres çok uzun');
  return u.href;
}

// /proc/self/mountinfo: konteynere bağlanan klasörler, bulundukları diske göre gruplanır
function parseMounts(text) {
  const un = s => s.replace(/\\(\d{3})/g, (x, o) => String.fromCharCode(parseInt(o, 8)));
  const disks = new Map();
  for (const line of String(text || '').split('\n')) {
    const [a, b] = line.split(' - ');
    if (!b) continue;
    const f = a.split(' '), t = b.split(' ');
    const mount = un(f[4]), type = t[0], dev = un(t[1] || '');
    // /dev/sda1 gibi yerel aygıtlar dosya sistemi türü tanınmasa da sayılır
    const local = REAL_FS.test(type) || (/^\/dev\/(?!fuse|loop)/.test(dev) && !/^(squashfs|erofs|iso9660)$/.test(type));
    if (!local || /^\/(etc|proc|sys|dev)(\/|$)/.test(mount)) continue;
    const key = dev || f[2];
    if (!disks.has(key)) disks.set(key, { dev, type, mounts: [] });
    disks.get(key).mounts.push({ path: mount, from: un(f[3]) });
  }
  return [...disks.values()];
}

// Sunucunun /media klasörü konteynere /diskler olarak bağlanınca ZimaOS'un bütün diskleri kendi adıyla görünür
// (/diskler/<disk adı>). Bağlı değilse disk, içinden bağlanan klasörlerin adını alır.
function diskName(mounts, dataDir, inMedia) {
  if (inMedia) return inMedia;
  const own = mounts.find(m => path.dirname(m.path) === DISKS_ROOT);
  if (own) return path.basename(own.path);
  const names = mounts.map(m => (path.resolve(m.path) === path.resolve(dataDir) ? 'Uygulama verisi' : m.path === DISKS_ROOT ? 'Sistem' : path.basename(m.path) || '/'));
  return [...new Set(names)].join(', ');
}

// Depolama'da görünmeyen disk neden görünmüyor: /diskler altındaki her ad ve durumu. Klasörlerin içine bakılmaz
// (takılan bir ağ kaynağı bekletmesin), yalnızca adlar ve bağlama tablosu okunur.
function diskNotes(text, names) {
  const un = s => s.replace(/\\(\d{3})/g, (x, o) => String.fromCharCode(parseInt(o, 8)));
  const at = new Map();
  for (const l of String(text || '').split('\n')) { const [a, b] = l.split(' - '); if (b) at.set(un(a.split(' ')[4]), b.split(' ')[0]); }
  const shown = new Set(parseMounts(text).flatMap(d => d.mounts.map(m => m.path)));
  const all = new Set(names);
  for (const p of at.keys()) if (path.dirname(p) === DISKS_ROOT) all.add(path.basename(p));
  return { bound: at.has(DISKS_ROOT), skipped: [...all].filter(n => !shown.has(DISKS_ROOT + '/' + n)).map(n => ({ name: n, type: at.get(DISKS_ROOT + '/' + n) || '' })) };
}

// Medya klasörünün içine bağlanmış başka diskler (ör. USB → /media/SanDisk): Dosyalar'da kendi konumu olur.
// Aynı diskten ayrıca bağlanan klasörler (ör. /media/Dashcam) Medya'da gizlenir, diskin içinde zaten var.
function mediaDisks(list, mediaRoot) {
  const root = path.resolve(mediaRoot), out = { own: new Map(), hide: new Set() };
  for (const d of list) {
    if (d.mounts.some(m => m.path === root)) continue;
    const inside = d.mounts.filter(m => path.dirname(m.path) === root && m.path !== root);
    const whole = inside.find(m => m.from === '/' && path.basename(m.path) !== 'Medya');
    if (!whole) continue;
    out.own.set(path.basename(whole.path), d);
    for (const m of inside) out.hide.add(path.basename(m.path));
  }
  return out;
}

const DISK_PREFIX = 'Disk · ';   // Dosyalar'daki yol: "Disk · <ad>/klasör/film.mkv"

module.exports = (app, { PUBLIC_DIR, DATA_DIR, MEDIA_ROOT, writeFileDurable, sanalOn, boxStatus, settings }) => {
  const FILE = path.join(DATA_DIR, 'server-apps.json');

  const secure = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const h = req.headers;
    const viaCloudflare = h['cf-ray'] || h['cf-connecting-ip'] || h['cdn-loop'];
    if (viaCloudflare && !h['cf-access-jwt-assertion']) {
      const t = 'Bu sayfa yalnızca Cloudflare girişi yapılan adresten açılır.';
      return req.baseUrl === '/api/server' ? res.status(403).json({ error: t }) : res.status(403).type('text').send(t);
    }
    // Değişiklikler yalnızca bu sayfadan: başka bir site bu başlığı ekleyemez
    if (req.method !== 'GET' && req.method !== 'HEAD' && h['x-tp-sunucu'] !== '1') return res.status(403).json({ error: 'Yasak' });
    next();
  };

  app.get(['/sunucu', '/sunucu.html'], secure, (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.sendFile(path.join(PUBLIC_DIR, 'sunucu.html'), { cacheControl: false });
  });
  app.use('/api/server', secure);

  // Kutuyla ortak sayfalar sunucuda: geri düğmesi Box yerine Sunucu'ya döner (sayfa dosyası, yani kutudaki hali değişmez)
  const SHARED = [
    [/disabled = !n \|\| s\.some\(x => isRemote\(x\.path\)\)/g, 'disabled = !n || s.some(x => isRemote(x.path) || !canWrite(x))'],
    [/'<div class="cats">' \+ CATS/g, `(lastInfo.diskNote ? '<div class="note" style="margin:14px 0;text-align:left">' + esc(lastInfo.diskNote) + '</div>' : '') + '<div class="cats">' + CATS`],
    [/if \(local\) ops\.push\(\['move', 'Taşı'/g, "if (local && canWrite(it)) ops.push(['move', 'Taşı'"],
    [/\|\| x\.type === 'root' \|\|/g, "|| (x.type === 'root' && x.writable !== false) ||"],
    [/Bu kaynak yalnızca okunur: dosyaları/g, 'Burası yalnızca okunur: dosyaları'],
    [/href="\/box"/g, 'href="/sunucu"'],
    [/<\/svg>Box<\/a>/g, '</svg>Sunucu</a>'],
    [/ile kutuya ya da bir SMB/g, 'ile sunucuya ya da bir SMB'],
    [/Şifreler kutuda saklanır/g, 'Şifreler sunucuda saklanır'],
    [/Kaynak, kutunun bağlı olduğu ağdan \(evde Wi‑Fi, yolda telefon hotspot'u\) erişilebilir olmalı/g, 'Kaynak, sunucunun bağlı olduğu ağdan erişilebilir olmalı'],
    [/Kutunun depolaması okunamıyor: kutuda "Dosya erişimi" izni verilmeli/g, 'Sunucunun medya klasörü okunamıyor'],
    [/boş bırak: kutu kendisi bulur/g, 'boş bırak: sunucu kendisi bulur']
  ];
  app.get(['/dosya', '/dosya.html'], (req, res) => {
    let t = fs.readFileSync(path.join(PUBLIC_DIR, 'dosya.html'), 'utf-8');
    for (const [from, to] of SHARED) t = t.replace(from, to);
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(t);
  });
  // ---- Dosyalar: USB ve ek diskler Medya'nın yanında, yalnızca okunur ----
  const diskRoot = p => browse.get(String(p || '').split('/').filter(Boolean)[0]);
  // Yol bir diskteyse gerçek yolu, değilse null. Diskin dışına çıkan yol ve kısayol (symlink) reddedilir
  function resolveDisk(p) {
    const root = diskRoot(p);
    if (!root) return null;
    const target = path.normalize(path.join(root, String(p).split('/').filter(Boolean).slice(1).join('/')));
    const inside = x => x === root || x.startsWith(root + '/');
    if (!inside(target) || !inside(fs.realpathSync(target))) throw new Error('Geçersiz yol');
    return target;
  }
  const isDisk = p => !!diskRoot(p);
  app.use('/api/files', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const b = req.body || {}, copy = /^\/copy\/?$/i.test(req.path);
    if ([(req.query || {}).path, b.path, b.dest, copy ? '' : b.src].some(isDisk)) { req.resume(); return res.status(403).json({ error: 'Bu disk yalnızca okunur' }); }
    next();
  });
  app.get('/api/fm/list', async (req, res, next) => {
    const p = String(req.query.path || ''), json = res.json.bind(res);
    if (!p.split('/').filter(Boolean).length) {
      await Promise.race([readDisks().catch(() => {}), new Promise(ok => setTimeout(ok, 1500))]);
      res.json = j => {
        if (j && j.roots) {
          const at = j.items.findIndex(x => x.type !== 'root');
          // Yol oynatıcıdakiyle aynı kalır ("SanDisk/film.mkv"): izleme geçmişi ve listeler etkilenmez
          const own = [...inMedia.own].map(([name, m]) => {
            const d = disks.find(x => x.dev === m.dev) || {};
            return { name, type: 'root', path: name, writable: true, free: d.free, total: d.total };
          });
          const add = own.concat([...browse].map(([key, dir]) => {
            const d = disks.find(x => x.mounts.some(m => m.path === dir)) || {};
            return { name: path.basename(dir), type: 'root', path: key, writable: false, free: d.free, total: d.total };
          }));
          j.items.splice(at < 0 ? j.items.length : at, 0, ...add);
          if (own.length) return json(j);
          if (!notes.bound) j.diskNote = 'USB ve ek diskler için ZimaOS\'ta Tesla Player\'ın Volumes bölümüne satır ekle: Host /media, Container /diskler, salt okunur.';
          else if (!add.length) j.diskNote = '/diskler bağlı ama açılabilecek başka disk bulunamadı. Nedeni Sunucu → Depolama\'da yazar.';
        }
        return json(j);
      };
    } else if (/^\/*Medya\/*$/.test(p)) res.json = j => json(j && j.items ? { ...j, items: j.items.filter(x => !inMedia.hide.has(x.name)) } : j);
    else if (isDisk(p)) res.json = j => json(j && j.items ? { ...j, writable: false } : j);
    next();
  });

  // Başka yerde kalmış eski Box bağlantıları da Sunucu sayfasına gelsin
  app.get('/box', (req, res) => res.redirect(302, '/sunucu'));

  // ---- Durum ----
  let cpuPrev = null, cpuLast = null, cpuAt = 0;
  function cpu() {
    if (Date.now() - cpuAt < 1000) return cpuLast;   // birkaç cihaz aynı anda bakınca ölçüm aralığı kısalmasın
    cpuAt = Date.now();
    let idle = 0, total = 0;
    for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
    if (cpuPrev && total > cpuPrev.total) cpuLast = Math.max(0, Math.min(100, Math.round(100 * (1 - (idle - cpuPrev.idle) / (total - cpuPrev.total)))));
    cpuPrev = { idle, total };
    return cpuLast;
  }
  function temp() {
    let best = null;
    for (let i = 0; i < 20; i++) {
      const t = parseInt(readText(`/sys/class/thermal/thermal_zone${i}/temp`), 10);
      if (!(t > 0)) { if (i > 3) break; continue; }
      const c = t / 1000, type = readText(`/sys/class/thermal/thermal_zone${i}/type`) || '';
      if (c < 15 || c > 120) continue;
      if (/x86_pkg|cpu|soc/i.test(type)) return Math.round(c);
      best = Math.max(best || 0, c);
    }
    return best == null ? null : Math.round(best);
  }
  function net() {
    const t = readText('/proc/net/dev');
    if (!t) return null;
    let rx = 0, tx = 0, host = false;
    for (const l of t.split('\n').slice(2)) {
      const m = l.trim().match(/^([^:]+):\s*(.*)$/);
      if (!m || m[1] === 'lo') continue;
      // Sanal köprüler aynı trafiği ikinci kez sayar; görünüyorlarsa konteyner "host" ağındadır
      if (/^(docker|br-|veth|virbr|tun|tap)/.test(m[1])) { host = true; continue; }
      const v = m[2].split(/\s+/).map(Number);
      rx += v[0] || 0; tx += v[8] || 0;
    }
    return { rx, tx, host, ts: Date.now() };
  }
  // Disk okuması arka planda ve tek seferde bir tane: takılan bir ağ diski yayını bekletmesin
  let notes = { bound: false, skipped: [] };
  // Cevap vermeyen disk en çok 3 sn bekletir; bitene kadar aynı disk yeniden sorulmaz (yayınların iş parçacıkları dolmasın)
  const pending = new Set();
  function bounded(key, fn) {
    if (pending.has(key)) return Promise.reject(new Error('disk cevap vermiyor'));
    pending.add(key);
    const p = fn();
    p.catch(() => {}).then(() => pending.delete(key));
    let t;
    return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('disk cevap vermiyor')), 3000); })]).finally(() => clearTimeout(t));
  }
  // Dosyalar'da açılabilen diskler: USB ve ek diskler. Sistem diski açılmaz: AppData'da uygulamaların ayarları ve şifreleri var
  let browse = new Map(), inMedia = { own: new Map(), hide: new Set() };
  async function openable(d, own) {
    if (/^ZimaOS-HD$/i.test(path.basename(own.path)) || d.mounts.some(m => path.resolve(m.path) === path.resolve(DATA_DIR))) return false;
    try { await bounded('app ' + own.path, () => fs.promises.access(path.join(own.path, 'AppData'))); return false; } catch (e) { return e.code === 'ENOENT'; }
  }
  let disks = [], disksAt = 0, disksBusy = false;
  async function readDisks() {
    if (disksBusy || Date.now() - disksAt < 30000) return;
    disksBusy = true;
    try {
      const info = readText('/proc/self/mountinfo');
      let list = parseMounts(info);
      notes = diskNotes(info, await fs.promises.readdir(DISKS_ROOT).catch(() => []));
      if (!list.length) list = [{ dev: '', type: '', mounts: [{ path: fs.existsSync(MEDIA_ROOT) ? MEDIA_ROOT : DATA_DIR, from: '' }] }];
      inMedia = mediaDisks(list, MEDIA_ROOT);
      const out = [], open = new Map(), media = new Set(inMedia.own.values());
      for (const d of list) {
        try {
          const s = await bounded('stat ' + d.mounts[0].path, () => fs.promises.statfs(d.mounts[0].path));
          if (!s.blocks) continue;
          const own = d.mounts.find(m => path.dirname(m.path) === DISKS_ROOT);
          if (own && !media.has(d) && await openable(d, own)) open.set(DISK_PREFIX + path.basename(own.path), own.path);
          out.push({ ...d, name: diskName(d.mounts, DATA_DIR, ([...inMedia.own].find(x => x[1] === d) || [])[0]), total: s.blocks * s.bsize, free: s.bavail * s.bsize });
        } catch {}
      }
      out.sort((a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true }));
      browse = open;
      disks = out; disksAt = Date.now();
    } finally { disksBusy = false; }
  }
  app.get('/api/server/stats', async (req, res) => {
    const p = readDisks().catch(() => {});
    if (!disksAt) await Promise.race([p, new Promise(r => setTimeout(r, 1500))]);
    const c = os.cpus();
    res.json({
      cpu: cpu(), cores: c.length, cpuModel: c[0] ? c[0].model.trim() : '', temp: temp(),
      memTotal: os.totalmem(), memAvail: os.freemem(), uptime: Math.round(os.uptime()), appUptime: Math.round(process.uptime()),
      kernel: os.release(), disks, diskNotes: notes, net: net(), version: process.env.APP_VERSION || 'dev', box: boxStatus ? boxStatus() : null
    });
  });
  app.get('/api/server/settings', (req, res) => res.json({ settings: settings() }));

  // ---- Uygulama kısayolları ----
  function readApps() {
    let t;
    try { t = fs.readFileSync(FILE, 'utf-8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const a = JSON.parse(t);   // bozuksa hata ver: üstüne boş liste yazılmasın
    if (!Array.isArray(a)) throw new Error('Uygulama listesi okunamadı');
    return a;
  }
  const change = fn => (req, res) => {
    let apps;
    try { apps = readApps(); } catch (e) { return res.status(500).json({ error: 'Uygulama listesi okunamadı: ' + e.message }); }
    try { apps = fn(apps, req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
    try { writeFileDurable(FILE, JSON.stringify(apps, null, 2)); } catch (e) { return res.status(500).json({ error: 'Kaydedilemedi: ' + e.message }); }
    res.json({ apps });
  };
  const find = (apps, id) => { const i = apps.findIndex(a => a.id === id); if (i < 0) throw new Error('Uygulama bulunamadı'); return i; };
  app.get('/api/server/apps', (req, res) => {
    try { res.json({ apps: readApps(), icons: ICONS, sanal: !!sanalOn }); } catch (e) { res.status(500).json({ error: 'Uygulama listesi okunamadı: ' + e.message }); }
  });
  app.post('/api/server/apps', change((apps, b) => {
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) throw new Error('Ad boş');
    const item = { name, url: cleanUrl(b.url), icon: ICONS.includes(b.icon) ? b.icon : 'globe' };
    if (b.id) { const i = find(apps, b.id); apps[i] = { id: apps[i].id, ...item }; return apps; }
    if (apps.length >= MAX_APPS) throw new Error('En fazla ' + MAX_APPS + ' uygulama eklenebilir');
    return [...apps, { id: require('crypto').randomBytes(6).toString('hex'), ...item }];
  }));
  // Toplu ekleme: [{ name, url, icon }]; listede zaten olan adres atlanır, biri hatalıysa hiçbiri eklenmez
  app.post('/api/server/apps/import', change((apps, b) => {
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) throw new Error('Liste boş');
    for (const it of items.slice(0, MAX_APPS + 1)) {
      const name = String((it && it.name) || '').trim().slice(0, 40);
      if (!name) throw new Error('Ad boş');
      let url;
      try { url = cleanUrl(it.url); } catch (e) { throw new Error(name + ': ' + e.message); }
      if (apps.some(a => a.url === url)) continue;
      if (apps.length >= MAX_APPS) throw new Error('En fazla ' + MAX_APPS + ' uygulama eklenebilir');
      apps.push({ id: require('crypto').randomBytes(6).toString('hex'), name, url, icon: ICONS.includes(it.icon) ? it.icon : 'globe' });
    }
    return apps;
  }));
  app.post('/api/server/apps/delete', change((apps, b) => { apps.splice(find(apps, b.id), 1); return apps; }));
  app.post('/api/server/apps/move', change((apps, b) => {
    const i = find(apps, b.id), j = i + (b.dir < 0 ? -1 : 1);
    if (j >= 0 && j < apps.length) [apps[i], apps[j]] = [apps[j], apps[i]];
    return apps;
  }));
  app.use('/api/server', (req, res) => res.status(404).json({ error: 'Yok' }));
  readDisks().catch(() => {});
  return { resolveDisk, isDisk };
};
module.exports.cleanUrl = cleanUrl;
module.exports.parseMounts = parseMounts;
module.exports.diskName = diskName;
module.exports.diskNotes = diskNotes;
module.exports.mediaDisks = mediaDisks;
