// Sanal makineler (Apache Guacamole) Tesla Player'ın adresinden: /sanal/. Ayrı alan adı ve ikinci Cloudflare girişi yok.
// SANAL_URL: Guacamole'un ev ağındaki adresi. Boşsa kapalı. Hedef yalnızca bu ayardan gelir, istekten asla alınmaz.
// Guacamole'un kendi girişi aynen kalır. Yalnızca sunucuda; kutuya girmez.
const http = require('http'), https = require('https');
const PREFIX = '/sanal';

function readTarget(v) {
  try {
    const u = new URL(String(v || '').trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return { mod: u.protocol === 'https:' ? https : http, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, host: u.host, base: u.pathname.replace(/\/+$/, '') };
  } catch { return null; }
}

module.exports = (app, value) => {
  const target = readTarget(value);
  if (String(value || '').trim() && !target) console.log('SANAL_URL geçersiz: http://adres:port biçiminde olmalı');

  // Sunucu sayfasıyla aynı kilit: dışarıdan yalnızca Cloudflare girişi yapılan adres. Başka bir sitenin sayfası da
  // bağlantı açamaz ya da istek gönderemez (Origin, açılan adresle aynı olmalı).
  function denied(req, needOrigin) {
    const h = req.headers;
    if ((h['cf-ray'] || h['cf-connecting-ip'] || h['cdn-loop']) && !h['cf-access-jwt-assertion']) return true;
    if (!h.origin) return needOrigin;
    try { return new URL(h.origin).host !== h.host; } catch { return true; }
  }
  // url: /sanal kısmı atılmış yol
  function request(req, url) {
    const headers = {};
    // Çerezler (Cloudflare oturumu dahil) Guacamole'a gitmez; o oturumunu çerezle değil kendi jetonuyla tutar
    for (const [k, v] of Object.entries(req.headers)) if (!/^(cf-|cdn-loop$|cookie$|forwarded$|x-forwarded-|x-real-ip$)/.test(k)) headers[k] = v;
    headers.host = target.host;
    headers['x-forwarded-for'] = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
    return target.mod.request({ hostname: target.hostname, port: target.port, path: target.base + url, method: req.method, headers });
  }

  app.use(PREFIX, (req, res) => {
    if (!target) return res.status(404).type('text').send('Sanal makineler ayarlı değil (SANAL_URL).');
    if (denied(req, false)) return res.status(403).type('text').send('Bu sayfa yalnızca Cloudflare girişi yapılan adresten açılır.');
    // Sayfadaki adresler göreli: sondaki / olmazsa kökten aranırlar
    if (req.originalUrl.split('?')[0].length === PREFIX.length) return res.redirect(302, PREFIX + '/');
    const up = request(req, req.url);
    up.setTimeout(20000, () => { if (!res.headersSent) up.destroy(new Error('cevap yok')); });
    up.on('response', r => {
      const headers = { ...r.headers, 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
      delete headers['set-cookie'];
      if (headers.location) {
        try {
          const l = new URL(headers.location, 'http://' + target.host + target.base + req.url);
          if (l.host === target.host) headers.location = PREFIX + (l.pathname.startsWith(target.base + '/') ? l.pathname.slice(target.base.length) : '/') + l.search;
        } catch { delete headers.location; }
      }
      res.writeHead(r.statusCode, headers);
      r.on('error', () => res.destroy());
      r.pipe(res);
    });
    up.on('error', e => {
      if (res.headersSent) return res.destroy();
      res.status(502).type('text').send('Sanal makinelere ulaşılamadı: ' + (e.code || e.message));
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  });

  return {
    on: !!target,
    // server.on('upgrade'): istek bize aitse true
    upgrade(req, socket, head) {
      if (!/^\/sanal\//i.test(req.url)) return false;
      if (!target || denied(req, true)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return true; }
      const up = request(req, req.url.slice(PREFIX.length));
      socket.on('error', () => up.destroy());
      socket.on('close', () => up.destroy());
      up.setTimeout(20000, () => up.destroy());
      up.on('upgrade', (r, upSocket, upHead) => {
        up.setTimeout(0); upSocket.setTimeout(0); socket.setTimeout(0);
        socket.setNoDelay(true); upSocket.setNoDelay(true);   // fare ve klavye beklemeden gitsin
        let raw = 'HTTP/1.1 101 Switching Protocols\r\n';
        for (const [k, v] of Object.entries(r.headers)) if (k !== 'set-cookie') raw += `${k}: ${v}\r\n`;
        socket.write(raw + '\r\n');
        if (upHead && upHead.length) socket.write(upHead);
        if (head && head.length) upSocket.write(head);
        const kill = () => { socket.destroy(); upSocket.destroy(); };
        for (const s of [socket, upSocket]) { s.on('error', kill); s.on('close', kill); }
        upSocket.pipe(socket); socket.pipe(upSocket);
      });
      up.on('response', r => { r.resume(); socket.end(`HTTP/1.1 ${r.statusCode} Error\r\nConnection: close\r\n\r\n`); });
      up.on('error', () => socket.destroy());
      up.end();
      return true;
    }
  };
};
module.exports.readTarget = readTarget;
