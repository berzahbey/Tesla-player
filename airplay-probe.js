'use strict';
// Tesla Player kutusu: AirPlay KEŞİF PROBU (deneme amaçlı).
// Amaç: iPhone kutunun KENDİ hotspot'una bağlıyken, kutu kendini AirPlay
// alıcısı olarak duyurabiliyor mu? (AirScreen "yerel ağ yok" diye hotspot'ta
// başlamıyordu.) Bu modül kutunun hotspot arayüzünde mDNS (_airplay/_raop)
// duyurusu yapar; iPhone'un Ekran Yansıtma listesinde cihaz görünürse,
// hotspot keşfi çalışıyor demektir. Gerçek alıcı DEĞİL; yalnızca duyuru + dinleme.
// Harici npm bağımlılığı YOK (dgram + crypto).

const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };
const CLASS_IN = 1, FLUSH = 0x8000;

let state = null;      // çalışırken durum nesnesi
let sendSock = null, recvSock = null, timer = null;
let ident = null;      // deviceId/pk/instName/hostName (bir kez üretilir)

// ---- mDNS kodlama ----
function encodeName(name) {
  const parts = String(name).split('.').filter(s => s.length);
  const bufs = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8');
    if (b.length > 63) throw new Error('label too long: ' + p);
    bufs.push(Buffer.from([b.length]), b);
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}
function u16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }

function encodeRecord(r) {
  return Buffer.concat([encodeName(r.name), u16(r.type), u16(r.cls), u32(r.ttl), u16(r.rdata.length), r.rdata]);
}
function txtRdata(pairs) {
  if (!pairs.length) return Buffer.from([0]);
  const bufs = [];
  for (const s of pairs) {
    const b = Buffer.from(s, 'utf8');
    if (b.length > 255) throw new Error('txt too long');
    bufs.push(Buffer.from([b.length]), b);
  }
  return Buffer.concat(bufs);
}
function srvRdata(port, target) {
  return Buffer.concat([u16(0), u16(0), u16(port), encodeName(target)]);
}
function aRdata(ip) {
  return Buffer.from(ip.split('.').map(n => parseInt(n, 10) & 0xff));
}

function makeIdent(name) {
  const mac = [0x02, ...crypto.randomBytes(5)].map(b => b.toString(16).padStart(2, '0')).join(':');
  const pk = crypto.randomBytes(32).toString('hex');
  const inst = (name || 'Tesla Player').replace(/[^\x20-\x7e]/g, '').slice(0, 40) || 'Tesla Player';
  const host = 'teslaplayer-' + mac.replace(/:/g, '').slice(6);
  return { deviceId: mac, pk, instName: inst, hostName: host };
}

function buildAnnounce(ip) {
  const { deviceId, pk, instName, hostName } = ident;
  const airSrv = instName + '._airplay._tcp.local';
  const raopInst = deviceId.replace(/:/g, '') + '@' + instName;
  const raopSrv = raopInst + '._raop._tcp.local';
  const host = hostName + '.local';
  const PORT = 7000;
  const uuid = pk.slice(0, 8) + '-' + pk.slice(8, 12) + '-' + pk.slice(12, 16) + '-' + pk.slice(16, 20) + '-' + pk.slice(20, 32);

  const airplayTxt = txtRdata([
    'acl=0', 'deviceid=' + deviceId, 'features=0x5A7FFFF7,0x1E', 'rsf=0x3',
    'flags=0x4', 'model=AppleTV3,2', 'manufacturer=TeslaPlayer', 'protovers=1.1',
    'srcvers=220.68', 'pi=' + uuid, 'gid=' + uuid, 'pk=' + pk, 'vv=2',
  ]);
  const raopTxt = txtRdata([
    'txtvers=1', 'ch=2', 'cn=0,1,2,3', 'da=true', 'et=0,3,5', 'md=0,1,2',
    'sf=0x4', 'tp=UDP', 'vs=220.68', 'am=AppleTV3,2', 'sv=false', 'ek=1',
    'sr=44100', 'ss=16', 'vn=65537', 'pk=' + pk,
  ]);

  const answers = [
    { name: '_airplay._tcp.local', type: TYPE.PTR, cls: CLASS_IN, ttl: 4500, rdata: encodeName(airSrv) },
    { name: airSrv, type: TYPE.SRV, cls: CLASS_IN | FLUSH, ttl: 120, rdata: srvRdata(PORT, host) },
    { name: airSrv, type: TYPE.TXT, cls: CLASS_IN | FLUSH, ttl: 4500, rdata: airplayTxt },
    { name: '_raop._tcp.local', type: TYPE.PTR, cls: CLASS_IN, ttl: 4500, rdata: encodeName(raopSrv) },
    { name: raopSrv, type: TYPE.SRV, cls: CLASS_IN | FLUSH, ttl: 120, rdata: srvRdata(PORT, host) },
    { name: raopSrv, type: TYPE.TXT, cls: CLASS_IN | FLUSH, ttl: 4500, rdata: raopTxt },
    { name: host, type: TYPE.A, cls: CLASS_IN | FLUSH, ttl: 120, rdata: aRdata(ip) },
  ];
  // Yanıt (QR=1, AA=1), qd=0, an=answers
  const header = Buffer.concat([u16(0), u16(0x8400), u16(0), u16(answers.length), u16(0), u16(0)]);
  return Buffer.concat([header, ...answers.map(encodeRecord)]);
}

// ---- gelen paket çözme (yalnız dinleme/ispat için) ----
function decodeName(buf, off) {
  const labels = []; let jumped = false, safety = 0, next = off, o = off;
  while (safety++ < 128) {
    const len = buf[o];
    if (len === undefined) break;
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = o + 2;
      o = ((len & 0x3f) << 8) | (buf[o + 1] || 0);
      jumped = true; continue;
    }
    if (len === 0) { if (!jumped) next = o + 1; break; }
    labels.push(buf.toString('utf8', o + 1, o + 1 + len)); o += 1 + len;
  }
  return { name: labels.join('.'), next };
}
function parseQueryNames(buf) {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  let o = 12; const names = [];
  for (let i = 0; i < qd && o + 1 < buf.length; i++) {
    const d = decodeName(buf, o); names.push(d.name); o = d.next + 4;
  }
  return names;
}

// ---- hotspot arayüzü ----
function hotspotIp(override) {
  if (override && /^\d+\.\d+\.\d+\.\d+$/.test(override)) return override;
  const ifs = os.networkInterfaces();
  let any192 = null;
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^192\.168\.43\./.test(a.address)) return a.address;     // Android AP standardı
      if (/^192\.168\./.test(a.address) && a.address.endsWith('.1')) any192 = a.address;
    }
  }
  return any192;  // yedek
}

function start(override, name) {
  stop();
  if (!ident) ident = makeIdent(name);
  const ip = hotspotIp(override);
  state = {
    running: true, startedAt: Date.now(), iface: ip,
    rx: 0, rxAirplayQ: 0, sources: {}, lastQuery: null, lastRxAt: 0,
    announces: 0, recvBound: false, error: null,
    name: ident.instName, deviceId: ident.deviceId,
  };
  if (!ip) { state.error = 'Hotspot arayüzü bulunamadı (kutunun hotspot\'u açık mı?)'; state.running = false; return status(); }

  // Gönderme soketi
  try {
    sendSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sendSock.on('error', e => { if (state) state.error = 'send: ' + e.message; });
    sendSock.bind(0, () => {
      try { sendSock.setMulticastTTL(255); } catch (e) {}
      try { sendSock.setMulticastInterface(ip); } catch (e) {}
      announce(); announce();
    });
  } catch (e) { state.error = 'send bind: ' + e.message; }

  // Dinleme soketi (en iyi çaba; 5353 Android mdnsd ile çakışabilir)
  try {
    recvSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    recvSock.on('error', e => { try { recvSock.close(); } catch (_) {} recvSock = null; });
    recvSock.on('message', (buf, rinfo) => {
      if (!state) return;
      state.rx++; state.lastRxAt = Date.now();
      state.sources[rinfo.address] = (state.sources[rinfo.address] || 0) + 1;
      try {
        const names = parseQueryNames(buf);
        if (names.length) {
          const joined = names.join(', ');
          state.lastQuery = joined.slice(0, 200);
          if (/_airplay|_raop|_services|_dns-sd/i.test(joined)) {
            state.rxAirplayQ++;
            announce();  // sorguya hemen cevap ver
          }
        }
      } catch (e) {}
    });
    recvSock.bind(MDNS_PORT, () => {
      state.recvBound = true;
      try { recvSock.addMembership(MDNS_ADDR, ip); } catch (e) {}
    });
  } catch (e) { recvSock = null; }

  timer = setInterval(announce, 2500);
  return status();
}

function announce() {
  if (!sendSock || !state || !state.iface) return;
  try {
    const pkt = buildAnnounce(state.iface);
    sendSock.send(pkt, 0, pkt.length, MDNS_PORT, MDNS_ADDR, () => {});
    state.announces++;
  } catch (e) { if (state) state.error = 'announce: ' + e.message; }
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  try { if (sendSock) sendSock.close(); } catch (e) {}
  try { if (recvSock) recvSock.close(); } catch (e) {}
  sendSock = recvSock = null;
  if (state) state.running = false;
  return status();
}

function status() {
  if (!state) return { running: false };
  return {
    running: state.running,
    iface: state.iface,
    name: state.name,
    deviceId: state.deviceId,
    uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    announces: state.announces,
    recvBound: state.recvBound,
    rx: state.rx,
    rxAirplayQ: state.rxAirplayQ,
    sources: state.sources,
    lastQuery: state.lastQuery,
    lastRxAgoSec: state.lastRxAt ? Math.round((Date.now() - state.lastRxAt) / 1000) : null,
    error: state.error,
  };
}

module.exports = { start, stop, status, _buildAnnounce: buildAnnounce, _parseQueryNames: parseQueryNames, _hotspotIp: hotspotIp };
