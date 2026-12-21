// ===== 🎮 PlayStation: PS5'i Tesla Player'ın içinde oynama (PSRP, ayrı konteyner) =====
// Sunucuda PLAYSTATION_URL ayarlıysa sekme görünür. PSRP, Jellyfin gibi bu sitenin kendi adresinden geçer
// (server.js): sekmenin içinde açılır, ayrı pencere ya da ikinci Cloudflare girişi yok. Sekmeden çıkınca bağlantı kapanır:
// PS5 aynı anda tek bağlantı kabul eder ve oyunun sesi diğer sekmelerle karışmasın.
// Araçta yalnızca park halinde: açmadan önce sorulur, konum izni varsa araç hareket edince oyun kapanır.
(function () {
  const tab = document.getElementById('playstation');
  const btn = document.querySelector('.tab-btn[data-tab="playstation"]');
  const frame = document.getElementById('ps-frame');
  const card = document.getElementById('ps-card');
  const msg = document.getElementById('ps-msg');
  const go = document.getElementById('ps-go');
  const inCar = currentPlatform === 'tesla';
  const MOVING = 2;   // m/sn (yaklaşık 7 km/s)
  let open = false, attempt = 0, geo = null;

  const READY = inCar ? 'Yalnızca araç park halindeyken oynanır.' : 'PS5 açık ya da dinlenme modunda olsun.';

  function show(text) {
    msg.textContent = text;
    go.disabled = false;
    go.textContent = inCar ? 'Park halindeyim, bağlan' : 'Bağlan';
    card.hidden = false;
  }

  // PSRP ayakta mı? (kapalıysa sekmede boş sayfa yerine açıklama çıksın)
  function reachable() {
    return fetch('/devices', { cache: 'no-store' }).then(async r => r.ok && /id="root"/.test(await r.text())).catch(() => false);
  }

  function watchCar() {
    if (!inCar || !navigator.geolocation || geo !== null) return;
    geo = navigator.geolocation.watchPosition(p => {
      if (p.coords.speed > MOVING) stop('Araç hareket ediyor, oyun kapatıldı. Park edince yeniden bağlanabilirsin.');
    }, () => {}, { enableHighAccuracy: true, maximumAge: 2000 });
  }

  function stop(text) {
    attempt++;
    if (geo !== null) { navigator.geolocation.clearWatch(geo); geo = null; }
    if (open) { open = false; frame.hidden = true; frame.src = 'about:blank'; }
    show(text || READY);
  }

  async function start() {
    const mine = ++attempt;
    go.disabled = true;
    msg.textContent = 'Bağlanıyor…';
    const ok = await reachable();
    if (mine !== attempt) return;   // bu arada sekmeden çıkıldı
    if (!ok) return show('PlayStation sunucusuna ulaşılamadı. PSRP çalışıyor mu ve PLAYSTATION_URL doğru mu, kontrol et.');
    driveYield();
    driveSilenceOthers();
    open = true;
    card.hidden = true;
    frame.hidden = false;
    frame.src = '/devices';
    watchCar();
  }

  go.addEventListener('click', start);
  frame.addEventListener('load', () => { if (open) frame.focus(); });   // kol/klavye oyuna gitsin
  document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => {
    if (b !== btn) stop();
  }));

  show(READY);
  fetch('/api/config').then(r => r.json()).then(cfg => {
    if (cfg.playstation) btn.style.display = '';
  }).catch(() => {});
})();
