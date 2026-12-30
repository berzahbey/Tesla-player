// MP4'ün dizini (moov) dosyanın sonundaysa oynatıcı önce başa, sonra sona, sonra yine başa bakmak zorunda: uzaktan (SIM + tünel)
// her gidiş geliş saniyeler sürüyor. Burada dosyaya dokunmadan, gönderirken dizin başa alınmış gibi sunulur (boyut aynı kalır).
//   layout(file) -> { size, parts: [{ buf } | { from, to }] } ya da null (dizin zaten başta / tanınmayan dosya: olduğu gibi gönder)
const fs = require('fs');
const { Readable } = require('stream');
const MAX_MOOV = 32 * 1024 * 1024;
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

async function boxes(fh, size) {
  const out = [], h = Buffer.alloc(16);
  for (let at = 0; at + 8 <= size;) {
    const { bytesRead } = await fh.read(h, 0, 16, at);
    if (bytesRead < 8) return null;
    let len = h.readUInt32BE(0);
    if (len === 1) { if (bytesRead < 16) return null; len = Number(h.readBigUInt64BE(8)); }
    else if (len === 0) len = size - at;
    if (len < 8 || at + len > size || out.length > 200) return null;
    out.push({ type: h.toString('latin1', 4, 8), at, len });
    at += len;
  }
  const last = out[out.length - 1];
  return last && last.at + last.len === size ? out : null;
}

// Görüntü/ses parçalarının dosyadaki yerleri: [start, end) aralığındakiler `by` kadar ileri kaydı
function shift(b, from, to, start, end, by) {
  let n = 0;
  for (let at = from; at < to;) {
    if (at + 8 > to) throw new Error('dizin bozuk');
    const len = b.readUInt32BE(at), type = b.toString('latin1', at + 4, at + 8);
    if (len < 8 || at + len > to) throw new Error('dizin bozuk');
    if (type === 'cmov') throw new Error('sıkıştırılmış dizin');
    if (CONTAINERS.has(type)) n += shift(b, at + 8, at + len, start, end, by);
    else if (type === 'stco' || type === 'co64') {
      const w = type === 'stco' ? 4 : 8, c = b.readUInt32BE(at + 12);
      if (16 + c * w > len) throw new Error('dizin bozuk');
      for (let i = 0, p = at + 16; i < c; i++, p += w) {
        const v = w === 4 ? b.readUInt32BE(p) : Number(b.readBigUInt64BE(p));
        if (v < start || v >= end) continue;
        if (w === 4) { if (v + by > 0xffffffff) throw new Error('4 GB sınırı'); b.writeUInt32BE(v + by, p); }
        else b.writeBigUInt64BE(BigInt(v + by), p);
      }
      n++;
    }
    at += len;
  }
  return n;
}

const cache = new Map();   // yol|boyut|tarih -> düzen
async function layout(file, st) {
  const key = file + '|' + st.size + '|' + st.mtimeMs;
  if (cache.has(key)) return cache.get(key);
  let res = null;
  const fh = await fs.promises.open(file, 'r');
  try {
    const list = await boxes(fh, st.size);
    const moov = list && list.find(x => x.type === 'moov'), mdat = list && list.find(x => x.type === 'mdat');
    if (moov && mdat && moov.at > mdat.at && moov.len <= MAX_MOOV && !list.some(x => x.type === 'moof')) {
      const buf = Buffer.alloc(moov.len);
      const { bytesRead } = await fh.read(buf, 0, moov.len, moov.at);
      if (bytesRead === moov.len && buf.readUInt32BE(0) === moov.len && shift(buf, 0, moov.len, mdat.at, moov.at, moov.len) > 0) {
        res = { size: st.size, parts: [{ from: 0, to: mdat.at }, { buf }, { from: mdat.at, to: moov.at }, { from: moov.at + moov.len, to: st.size }]
          .filter(p => p.buf || p.to > p.from) };
      }
    }
  } catch { res = null; } finally { await fh.close(); }
  cache.set(key, res);
  if (cache.size > 12) cache.delete(cache.keys().next().value);
  return res;
}

// Sanal dosyanın [start, end] (dahil) baytları
function read(file, lay, start, end) {
  return Readable.from((async function* () {
    let at = 0;
    for (const p of lay.parts) {
      const len = p.buf ? p.buf.length : p.to - p.from, a = Math.max(start - at, 0), b = Math.min(end + 1 - at, len);
      if (a < b) {
        if (p.buf) yield p.buf.subarray(a, b);
        else yield* fs.createReadStream(file, { start: p.from + a, end: p.from + b - 1 });
      }
      at += len;
    }
  })(), { objectMode: false });
}
module.exports = { layout, read };
