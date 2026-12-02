// Şarkı dosyasına gömülü kapak resmini okur (ffmpeg gerekmez):
//   MP3  -> ID3v2 (2.2 / 2.3 / 2.4) APIC/PIC çerçevesi
//   FLAC -> METADATA_BLOCK_PICTURE
//   M4A/MP4/AAC(mp4) -> moov/udta/meta/ilst/covr/data
// Dönüş: { mime, data } ya da null
'use strict';
const fs = require('fs');

const MAX_READ = 16 * 1024 * 1024;

async function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fd.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}
const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

function sniffMime(data, hint) {
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data[0] === 0x89 && data[1] === 0x50) return 'image/png';
  if (data.slice(0, 4).toString('latin1') === 'RIFF' && data.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data[0] === 0x47 && data[1] === 0x49) return 'image/gif';
  return hint && /^image\//.test(hint) ? hint : null;
}

// Metin sonunu bul (kodlamaya göre 1 ya da 2 bayt sıfır)
function skipText(b, o, enc) {
  if (enc === 1 || enc === 2) {
    while (o + 1 < b.length && !(b[o] === 0 && b[o + 1] === 0)) o += 2;
    return o + 2;
  }
  while (o < b.length && b[o] !== 0) o++;
  return o + 1;
}

async function fromId3(fd) {
  const h = await readAt(fd, 0, 10);
  if (h.length < 10 || h.toString('latin1', 0, 3) !== 'ID3') return null;
  const ver = h[3], flags = h[5];
  const size = syncsafe(h, 6);
  if (size <= 0 || size > MAX_READ) return null;
  let tag = await readAt(fd, 10, size);
  // Eski "unsynchronisation": FF 00 -> FF
  if (flags & 0x80 && ver < 4) {
    const out = [];
    for (let i = 0; i < tag.length; i++) { out.push(tag[i]); if (tag[i] === 0xff && tag[i + 1] === 0) i++; }
    tag = Buffer.from(out);
  }
  let o = 0;
  if (flags & 0x40 && ver >= 3) { // genişletilmiş başlık
    const ext = ver === 4 ? syncsafe(tag, 0) : tag.readUInt32BE(0) + 4;
    o += ext;
  }
  let best = null;
  while (o + (ver === 2 ? 6 : 10) <= tag.length) {
    let id, fsz, hdr;
    if (ver === 2) {
      id = tag.toString('latin1', o, o + 3);
      fsz = (tag[o + 3] << 16) | (tag[o + 4] << 8) | tag[o + 5];
      hdr = 6;
    } else {
      id = tag.toString('latin1', o, o + 4);
      fsz = ver === 4 ? syncsafe(tag, o + 4) : tag.readUInt32BE(o + 4);
      hdr = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || fsz <= 0 || o + hdr + fsz > tag.length) break;
    const f = tag.subarray(o + hdr, o + hdr + fsz);
    if (id === 'APIC' || id === 'PIC') {
      const enc = f[0];
      let p = 1, mime;
      if (id === 'PIC') { const fmt = f.toString('latin1', 1, 4).toLowerCase(); mime = fmt === 'png' ? 'image/png' : 'image/jpeg'; p = 4; }
      else { const e = f.indexOf(0, 1); mime = f.toString('latin1', 1, e); p = e + 1; }
      const picType = f[p];
      p = skipText(f, p + 1, enc);
      const data = f.subarray(p);
      const m = sniffMime(data, mime);
      if (m && data.length > 100) {
        // Ön kapak (3) varsa onu tercih et
        if (!best || picType === 3) best = { mime: m, data: Buffer.from(data) };
        if (picType === 3) break;
      }
    }
    o += hdr + fsz;
  }
  return best;
}

async function fromFlac(fd) {
  const h = await readAt(fd, 0, 4);
  if (h.toString('latin1') !== 'fLaC') return null;
  let pos = 4;
  for (let i = 0; i < 64; i++) {
    const bh = await readAt(fd, pos, 4);
    if (bh.length < 4) return null;
    const last = bh[0] & 0x80, type = bh[0] & 0x7f;
    const len = (bh[1] << 16) | (bh[2] << 8) | bh[3];
    if (type === 6 && len < MAX_READ) {
      const b = await readAt(fd, pos + 4, len);
      let p = 4;
      const ml = b.readUInt32BE(p); p += 4;
      const mime = b.toString('latin1', p, p + ml); p += ml;
      const dl = b.readUInt32BE(p); p += 4 + dl + 16;
      const n = b.readUInt32BE(p); p += 4;
      const data = b.subarray(p, p + n);
      const m = sniffMime(data, mime);
      if (m) return { mime: m, data: Buffer.from(data) };
    }
    pos += 4 + len;
    if (last) return null;
  }
  return null;
}

// MP4 kutuları (atom): konumdan konuma gezerek covr'u bul
async function fromMp4(fd, fileSize) {
  const h = await readAt(fd, 4, 4);
  if (h.toString('latin1') !== 'ftyp') return null;
  async function boxes(start, end) {
    const out = [];
    let pos = start;
    while (pos + 8 <= end && out.length < 500) {
      const b = await readAt(fd, pos, 16);
      if (b.length < 8) break;
      let size = b.readUInt32BE(0);
      const type = b.toString('latin1', 4, 8);
      let hdr = 8;
      if (size === 1) { size = Number(b.readBigUInt64BE(8)); hdr = 16; }
      else if (size === 0) size = end - pos;
      if (size < hdr) break;
      out.push({ type, start: pos + hdr, end: Math.min(pos + size, end) });
      pos += size;
    }
    return out;
  }
  const find = (list, t) => list.find(x => x.type === t);
  const moov = find(await boxes(0, fileSize), 'moov');
  if (!moov) return null;
  const udta = find(await boxes(moov.start, moov.end), 'udta');
  if (!udta) return null;
  const meta = find(await boxes(udta.start, udta.end), 'meta');
  if (!meta) return null;
  const ilst = find(await boxes(meta.start + 4, meta.end), 'ilst'); // meta: 4 bayt sürüm/bayrak
  if (!ilst) return null;
  const covr = find(await boxes(ilst.start, ilst.end), 'covr');
  if (!covr) return null;
  const data = find(await boxes(covr.start, covr.end), 'data');
  if (!data || data.end - data.start > MAX_READ) return null;
  const b = await readAt(fd, data.start + 8, data.end - data.start - 8); // tür + yerel ayar
  const m = sniffMime(b, null);
  return m ? { mime: m, data: b } : null;
}

async function extractCover(file) {
  let fd;
  try {
    fd = await fs.promises.open(file, 'r');
    const st = await fd.stat();
    return (await fromId3(fd)) || (await fromFlac(fd)) || (await fromMp4(fd, st.size));
  } catch {
    return null;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
}

module.exports = { extractCover };
