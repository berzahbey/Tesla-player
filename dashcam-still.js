// Duran görüntü (kutu tarafı): araba dururken çekilen, baştan sona aynı sahneyi gösteren kayıtlar SIM harcamasın diye
// gönderilmeden önce burada tanınır (dashcam-sync.js yalnızca normal döngü kayıtlarını sorar, acil kayıtları asla).
//
//  - Videonun yalnızca anahtar kareleri çözülür (4K'da da hafif), küçük gri resme çevrilir ve ilk kareyle karşılaştırılır.
//  - Yalnızca ayrıntılı (kenarı olan) yerlere bakılır: karanlık boş yolda "hiçbir şey değişmedi" sanılmasın.
//  - Araba giderken arka plan ilk kareye hiç dönmez. Dururken yoldan geçen biri kareyi kısa süre bozar, sonra aynı sahne gelir.
//  - Emin olunamayan her durumda cevap "duran değil"dir: kayıt gönderilir.
const W = 160, H = 90, BW = 16, BH = 10;      // 10 x 9 blok
const EDGE = 14, DIFF = 20;                   // ayrıntı sayılan komşu farkı, değişti sayılan parlaklık farkı
// Alttaki kaput, ön panel ve tarih yazısı sürerken de hep aynı: karar için üst kısımda da yeterli ayrıntı aranır
const UPPER = 60;
const MIN_FRAMES = 5, MIN_BLOCKS = 12;        // bundan az kare ya da ayrıntılı blok: karar verme
const BLOCK_MOVED = 0.3, SCENE_MOVED = 0.12;  // bloğun / sahnenin değişti sayıldığı oran
const SAME_FRAMES = 0.9;                      // karelerin en az bu kadarı ilk kareyle aynı olmalı

function edges(f) {
  const e = new Uint8Array(W * H);
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const i = y * W + x;
    if (Math.abs(f[i] - f[i + 1]) > EDGE || Math.abs(f[i] - f[i + W]) > EDGE) e[i] = 1;
  }
  return e;
}
const mean = f => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i]; return s / f.length; };

// İki kare arasında değişen ayrıntılı blokların oranı; yeterli ayrıntı yoksa null
function moved(a, b) {
  const shift = b.mean - a.mean;   // pozlama değişikliği hareket sayılmasın
  let blocks = 0, changed = 0, upBlocks = 0, upChanged = 0;
  for (let by = 0; by < H; by += BH) for (let bx = 0; bx < W; bx += BW) {
    let n = 0, d = 0;
    for (let y = by; y < by + BH; y++) for (let x = bx; x < bx + BW; x++) {
      const i = y * W + x;
      if (!a.edge[i] && !b.edge[i]) continue;
      n++;
      if (Math.abs(b.px[i] - a.px[i] - shift) > DIFF) d++;
    }
    if (n < 8) continue;
    const mv = d / n > BLOCK_MOVED ? 1 : 0;
    blocks++; changed += mv;
    if (by < UPPER) { upBlocks++; upChanged += mv; }
  }
  return upBlocks < MIN_BLOCKS ? null : Math.max(changed / blocks, upChanged / upBlocks);
}

function judge(raw) {
  const size = W * H, count = Math.floor(raw.length / size);
  if (count < MIN_FRAMES) return { still: false, why: 'az kare (' + count + ')' };
  const frame = k => { const px = raw.subarray(k * size, (k + 1) * size); return { px, mean: mean(px), edge: edges(px) }; };
  const first = frame(0);
  let same = 0, last = false, worst = 0;
  for (let k = 1; k < count; k++) {
    const m = moved(first, frame(k));
    if (m == null) return { still: false, worst, why: 'görüntüde yeterli ayrıntı yok' };   // worst: o ana kadar görülen
    last = m <= SCENE_MOVED;
    if (last) same++;
    worst = Math.max(worst, m);
  }
  const ratio = same / (count - 1);
  return { worst, still: last && ratio >= SAME_FRAMES, why: `aynı kare %${Math.round(ratio * 100)}, en çok değişen %${Math.round(worst * 100)}` };
}

module.exports = function isStill(file, { ffSpawn, bin, timeout }) {
  return new Promise(resolve => {
    const no = why => resolve({ still: false, why, failed: true });
    let p;
    try {
      p = ffSpawn(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2', '-skip_frame', 'nokey', '-i', file, '-map', '0:v:0', '-an',
        '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-vsync', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return no(e.message); }
    const out = []; let len = 0, err = '';
    const timer = setTimeout(() => { err = 'süre doldu'; try { p.kill('SIGKILL'); } catch {} }, timeout || 90000);
    p.stdout.on('data', d => { out.push(d); len += d.length; if (len > 60e6) { err = 'çok fazla kare'; try { p.kill('SIGKILL'); } catch {} } });
    p.stderr.on('data', d => { if (err.length < 300) err += d; });
    p.on('error', e => { clearTimeout(timer); no(e.message); });
    // Bozuk ya da yarım çözülen videoda karar verme
    p.on('close', code => { clearTimeout(timer); if (code !== 0 || err) return no((err || 'ffmpeg kod ' + code).trim().slice(0, 200)); resolve(judge(Buffer.concat(out))); });
  });
};
module.exports.judge = judge;
