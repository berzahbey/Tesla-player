// ===== 🎮 PlayStation: PS5'i Tesla Player'ın içinde oynama (PSRP, ayrı konteyner) =====
// Adres sunucudaki PLAYSTATION_URL'den gelir (ör. https://ps.dedplay.nl); yazılmazsa sekme görünmez.
// PSRP sayfası sekmenin içinde (iframe) açılır, ayrı pencere yok. Sekmeden çıkınca bağlantı kapanır:
// PS5 aynı anda tek bağlantı kabul eder ve oyunun sesi diğer sekmelerle karışmasın.
// Araçta yalnızca park halinde: açmadan önce sorulur, konum izni varsa araç hareket edince oyun kapanır.
(function () {
  const tab = document.getElementById('playstation');
  const btn = document.querySelector('.tab-btn[data-tab="playstation"]');
  const frame = document.getElementById('ps-frame');
  const card = document.getElementById('ps-card');
  const msg = document.getElementById('ps-msg');
  const go = document.getElementById('ps-go');
  const login = document.getElementById('ps-login');
  const inCar = currentPlatform === 'tesla';
  const MOVING = 2;   // m/sn (yaklaşık 7 km/s)
  let url = '', open = false, attempt = 0, geo = null;

  const READY = inCar ? 'Yalnızca araç park halindeyken oynanır.' : 'PS5 açık ya da dinlenme modunda olsun.';

  function show(text, needLogin) {
    msg.textContent = text;
    login.hidden = !needLogin;
    go.disabled = false;
    go.textContent = needLogin ? 'Tekrar dene' : (inCar ? 'Park halindeyim, bağlan' : 'Bağlan');
    card.hidden = false;
  }

  // Cloudflare girişi iframe içinde açılamaz. Giriş yapılmışsa PSRP'nin simgesi yüklenir, yapılmamışsa
  // istek giriş sayfasına yönlenir ve resim yüklenemez.
  function reachable() {
    return new Promise(resolve => {
      const img = new Image();
      const t = setTimeout(() => { img.src = ''; resolve(false); }, 10000);
      img.onload = () => { clearTimeout(t); resolve(true); };
      img.onerror = () => { clearTimeout(t); resolve(false); };
      img.src = url + '/pwa-64x64.png?t=' + Date.now();
    });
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
    show(text || READY, false);
  }

  async function start() {
    const mine = ++attempt;
    go.disabled = true;
    login.hidden = true;
    msg.textContent = 'Bağlanıyor…';
    const ok = await reachable();
    if (mine !== attempt) return;   // bu arada sekmeden çıkıldı
    if (!ok) return show('PlayStation sayfasına ulaşılamadı. Bu cihazda ilk kez açıyorsan önce giriş yap, sonra buraya geri dön.', true);
    driveYield();
    driveSilenceOthers();
    open = true;
    card.hidden = true;
    frame.hidden = false;
    frame.src = url + '/';
    watchCar();
  }

  go.addEventListener('click', start);
  login.addEventListener('click', () => { location.href = url + '/'; });
  frame.addEventListener('load', () => { if (open) frame.focus(); });   // kol/klavye oyuna gitsin
  document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => {
    if (b !== btn) stop();
  }));

  show(READY, false);
  fetch('/api/config').then(r => r.json()).then(cfg => {
    url = String(cfg.playstationUrl || '');
    if (url) btn.style.display = '';
  }).catch(() => {});
})();
