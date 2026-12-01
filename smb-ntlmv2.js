// SMB girişi için NTLMv2. @marsaud/smb2'nin kullandığı "ntlm" paketi eski NTLMv1 yapıyor
// (güncel Samba/Windows reddeder) ve yeni Node'da kapalı olan MD4/DES'e ihtiyaç duyuyor.
// Bu dosya o paketin Type2 çözme ve Type3 oluşturma işlerini NTLMv2 ile değiştirir; MD4 saf JavaScript.
'use strict';
const crypto = require('crypto');

// ---- MD4 (RFC 1320) ----
function md4(msg) {
  const rotl = (x, n) => (x << n) | (x >>> (32 - n));
  const len = msg.length;
  const nBlocks = ((len + 8) >>> 6) + 1;
  const words = new Uint32Array(nBlocks * 16);
  for (let i = 0; i < len; i++) words[i >> 2] |= msg[i] << ((i % 4) * 8);
  words[len >> 2] |= 0x80 << ((len % 4) * 8);
  words[nBlocks * 16 - 2] = (len * 8) >>> 0;
  words[nBlocks * 16 - 1] = Math.floor(len / 0x20000000);
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const F = (x, y, z) => (x & y) | (~x & z);
  const G = (x, y, z) => (x & y) | (x & z) | (y & z);
  const H = (x, y, z) => x ^ y ^ z;
  for (let i = 0; i < words.length; i += 16) {
    const X = words.subarray(i, i + 16);
    const aa = a, bb = b, cc = c, dd = d;
    const r1 = (p, q, r, s, k, sh) => rotl((p + F(q, r, s) + X[k]) | 0, sh);
    const r2 = (p, q, r, s, k, sh) => rotl((p + G(q, r, s) + X[k] + 0x5a827999) | 0, sh);
    const r3 = (p, q, r, s, k, sh) => rotl((p + H(q, r, s) + X[k] + 0x6ed9eba1) | 0, sh);
    for (const k of [0, 4, 8, 12]) {
      a = r1(a, b, c, d, k, 3); d = r1(d, a, b, c, k + 1, 7); c = r1(c, d, a, b, k + 2, 11); b = r1(b, c, d, a, k + 3, 19);
    }
    for (const k of [0, 1, 2, 3]) {
      a = r2(a, b, c, d, k, 3); d = r2(d, a, b, c, k + 4, 5); c = r2(c, d, a, b, k + 8, 9); b = r2(b, c, d, a, k + 12, 13);
    }
    for (const k of [0, 2, 1, 3]) {
      a = r3(a, b, c, d, k, 3); d = r3(d, a, b, c, k + 8, 9); c = r3(c, d, a, b, k + 4, 11); b = r3(b, c, d, a, k + 12, 15);
    }
    a = (a + aa) | 0; b = (b + bb) | 0; c = (c + cc) | 0; d = (d + dd) | 0;
  }
  const out = Buffer.alloc(16);
  out.writeInt32LE(a, 0); out.writeInt32LE(b, 4); out.writeInt32LE(c, 8); out.writeInt32LE(d, 12);
  return out;
}

const hmac = (key, ...data) => { const h = crypto.createHmac('md5', key); data.forEach(x => h.update(x)); return h.digest(); };
const ucs2 = s => Buffer.from(String(s || ''), 'utf16le');

// Type2 (sunucunun meydan okuması): ham hali saklanır, Type3'te çözülür
function decodeType2(buf) {
  return Buffer.from(buf);
}

function parseType2(t2) {
  if (!Buffer.isBuffer(t2) || t2.length < 32 || t2.toString('ascii', 0, 7) !== 'NTLMSSP' || t2.readUInt32LE(8) !== 2) {
    throw new Error('NTLM: geçersiz sunucu cevabı');
  }
  const flags = t2.readUInt32LE(20);
  const challenge = t2.subarray(24, 32);
  let targetInfo = Buffer.alloc(0);
  if (t2.length >= 48) {
    const len = t2.readUInt16LE(40), off = t2.readUInt32LE(44);
    if (len && off + len <= t2.length) targetInfo = t2.subarray(off, off + len);
  }
  return { flags, challenge, targetInfo };
}

// Hedef bilgisinde sunucunun zamanı (MsvAvTimestamp) varsa onu kullan
function avTimestamp(info) {
  let p = 0;
  while (p + 4 <= info.length) {
    const id = info.readUInt16LE(p), len = info.readUInt16LE(p + 2);
    if (id === 0) break;
    if (id === 7 && len === 8) return info.subarray(p + 4, p + 12);
    p += 4 + len;
  }
  return null;
}
function fileTimeNow() {
  const t = BigInt(Date.now() + 11644473600000) * 10000n;
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(t);
  return b;
}

function encodeType3(username, hostname, domain, type2, password) {
  const { flags: srvFlags, challenge, targetInfo } = parseType2(type2);
  const ntHash = md4(ucs2(password));
  const ntowfv2 = hmac(ntHash, ucs2(String(username || '').toUpperCase() + String(domain || '')));
  const clientChallenge = crypto.randomBytes(8);
  const ts = avTimestamp(targetInfo) || fileTimeNow();
  const blob = Buffer.concat([
    Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), ts, clientChallenge, Buffer.alloc(4), targetInfo, Buffer.alloc(4)
  ]);
  const ntProof = hmac(ntowfv2, challenge, blob);
  const ntResp = Buffer.concat([ntProof, blob]);
  const lmResp = Buffer.concat([hmac(ntowfv2, challenge, clientChallenge), clientChallenge]);

  // UNICODE | REQUEST_TARGET | NTLM | ALWAYS_SIGN | EXTENDED_SESSIONSECURITY | TARGET_INFO
  const flags = ((srvFlags & 0x00888205) | 0x00000001 | 0x00000200 | 0x00080000) >>> 0;
  const dom = ucs2(domain), user = ucs2(username), host = ucs2(String(hostname || 'TESLAPLAYER').toUpperCase());
  const parts = [lmResp, ntResp, dom, user, host, Buffer.alloc(0)];
  const headerLen = 64;
  const header = Buffer.alloc(headerLen);
  header.write('NTLMSSP\0', 0, 'ascii');
  header.writeUInt32LE(3, 8);
  let off = headerLen;
  parts.forEach((p, i) => {
    const pos = 12 + i * 8;
    header.writeUInt16LE(p.length, pos);
    header.writeUInt16LE(p.length, pos + 2);
    header.writeUInt32LE(off, pos + 4);
    off += p.length;
  });
  header.writeUInt32LE(flags, 60);
  return Buffer.concat([header, ...parts]);
}

// "ntlm" paketini (smb2 bunu kullanıyor) NTLMv2 ile değiştir
function install() {
  const ntlm = require('ntlm');
  ntlm.decodeType2 = decodeType2;
  ntlm.encodeType3 = encodeType3;
}

module.exports = { install, md4, encodeType3, decodeType2 };
