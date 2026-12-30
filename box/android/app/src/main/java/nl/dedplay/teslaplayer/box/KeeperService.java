package nl.dedplay.teslaplayer.box;

import android.app.ActivityManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

/**
 * Kutunun "bekçisi": ön planda sürekli çalışır.
 *  - Sunucuyu (NodeService) ayakta tutar: kapanırsa Android onu yeniden kurar, cevap vermezse yeniden başlatır
 *  - Hotspot kapalıysa açar (30 sn'de bir bakar)
 *  - Tesla'nın açabildiği ek adresi (CarAddressVpn) açık tutar
 *  - Cihazın uyumasını engeller
 *  - Günde birkaç kez güncelleme olup olmadığına bakar
 */
public class KeeperService extends Service {
    static final String TAG = "TeslaPlayerBox";
    private static final String CHANNEL = "keeper";
    private static final int NOTIF_ID = 1;
    private static final long TICK_MS = 30_000;
    private static final long UPDATE_EVERY_MS = 6 * 60 * 60 * 1000L;

    private HandlerThread thread;
    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private boolean bound = false;
    private int failedChecks = 0;
    private long startedAt;
    private long lastHotspotTry = 0;
    private long lastWifiNudge = 0;
    private long lastWifiOff = 0;
    private int offTries = 0;                 // Wi-Fi açıkken (bağlı değilken) yapılan hotspot denemeleri
    private boolean wifiOnByUs = false, lastWifiOnState = false, userWifiOn = false;
    private long wifiOnSince = 0, lastWifiConnAt = 0;

    private boolean isWifiOn() {
        try { return ((WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE)).isWifiEnabled(); } catch (Throwable t) { return false; }
    }
    private long hotspotOnAt = 0;
    private String startedBy = "";
    private long bootAt = System.currentTimeMillis();   // bekçinin başladığı an (sunucu yeniden başlasa da değişmez)
    // Açılışta hotspot sık denenir (ilk 3 dk 5 sn'de bir), sonra 30 sn'de bir
    private static final long FAST_MS = 5_000, FAST_FOR_MS = 180_000;

    static void start(Context c) { start(c, "uygulama"); }

    static void start(Context c, String why) {
        Intent i = new Intent(c, KeeperService.class).putExtra("why", why);
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
            else c.startService(i);
        } catch (Throwable t) {
            Log.e(TAG, "Bekçi başlatılamadı", t);
        }
    }

    private final ServiceConnection conn = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder service) {
            Log.i(TAG, "Sunucu süreci bağlandı");
        }
        // Sunucu süreci kapandı: bağlantı (BIND_AUTO_CREATE) durdukça Android onu yeniden kurar
        @Override public void onServiceDisconnected(ComponentName name) {
            Log.w(TAG, "Sunucu süreci kapandı, yeniden kuruluyor");
            startedAt = System.currentTimeMillis();
        }
        @Override public void onBindingDied(ComponentName name) {
            Log.w(TAG, "Sunucu bağlantısı koptu, yeniden bağlanılıyor");
            rebind();
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        self = this;
        goForeground();
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TeslaPlayerBox:keeper");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "TeslaPlayerBox:wifi");
            wifiLock.setReferenceCounted(false);
            wifiLock.acquire();
        } catch (Throwable ignored) {}

        thread = new HandlerThread("keeper");
        thread.start();
        handler = new Handler(thread.getLooper());
        startedAt = System.currentTimeMillis();
        bindNode();
        // Kutu ayarları sayfasının kullandığı yerel kontrol kapısı (127.0.0.1:8081)
        LocalApi.start(this);
        holdWifi();
        handler.post(tick);
        handler.post(fastHotspot);
        BootJob.arm(this);
    }

    private final Runnable fastHotspot = new Runnable() {
        @Override public void run() {
            try { checkHotspot(); } catch (Throwable t) { Log.w(TAG, "Hotspot", t); }
            if (System.currentTimeMillis() - bootAt < FAST_FOR_MS && hotspotOnAt == 0) handler.postDelayed(this, FAST_MS);
        }
    };

    /** Kutu ayarları sayfasında gösterilir: son açılışta bekçi ne zaman/ne ile başladı, hotspot ne zaman açıldı */
    private void saveBootInfo() {
        long upSec = android.os.SystemClock.elapsedRealtime() / 1000;
        String hs = hotspotOnAt > 0 ? (" · hotspot " + ((hotspotOnAt - bootAt) / 1000) + " sn sonra açıldı") : " · hotspot henüz açılmadı";
        String wifi = Wifi.connected(this) ? " · Wi-Fi bağlı" : " · Wi-Fi bağlı değil";
        Prefs.get(this).edit().putString("bootInfo", "Bekçi " + startedBy + " ile başladı (kutu açıldıktan "
                + (upSec - (System.currentTimeMillis() - bootAt) / 1000) + " sn sonra)" + hs + wifi).apply();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground();
        if (startedBy.isEmpty()) {
            startedBy = intent != null && intent.getStringExtra("why") != null ? intent.getStringExtra("why") : "sistem";
            Log.i(TAG, "Bekçi başladı: " + startedBy);
            saveBootInfo();
        }
        if (!bound) bindNode();
        return START_STICKY;
    }

    private void bindNode() {
        Intent i = new Intent(this, NodeService.class);
        int flags = BIND_AUTO_CREATE | BIND_IMPORTANT;
        bound = bindService(i, conn, flags);
        Log.i(TAG, "Sunucuya bağlanma: " + bound);
    }

    private void rebind() {
        if (bound) {
            try { unbindService(conn); } catch (Throwable ignored) {}
            bound = false;
        }
        bindNode();
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            try {
                checkServer();
                checkHotspot();
                if (camAuto() && Wifi.isOn(KeeperService.this)) checkWifi();   // hotspot'la birlikte açık: tarat, Android bağlansın
                tapCamera(false);
                seekCamera();
                CarAddressVpn.ensure(KeeperService.this);
                Gps.ensure(KeeperService.this);
                SimLog.tick(KeeperService.this);
                // Açılışta Android hizmeti kendisi bağlar: önce 1 dk süre tanı
                if (System.currentTimeMillis() - bootAt > 60_000) Status.repairAccessibility(KeeperService.this);
                checkUpdate();
                BootJob.arm(KeeperService.this);   // yedek başlatıcıyı ileri ertele (kutu açıkken çalışmasın)
                saveBootInfo();
                updateNotification();
            } catch (Throwable t) {
                Log.e(TAG, "Bekçi turu hatası", t);
            }
            handler.postDelayed(this, TICK_MS);
        }
    };

    private void checkServer() {
        // Açılışta sunucuya hazırlanması için süre tanı (ilk açılışta dosyalar diske açılıyor)
        if (System.currentTimeMillis() - startedAt < 90_000) return;
        if (Util.serverAlive()) {
            failedChecks = 0;
            return;
        }
        failedChecks++;
        Log.w(TAG, "Sunucu cevap vermiyor (" + failedChecks + ")");
        if (failedChecks >= 3) {
            failedChecks = 0;
            killNodeProcess();
            startedAt = System.currentTimeMillis();
        }
    }

    private void killNodeProcess() {
        ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
        if (am.getRunningAppProcesses() == null) return;
        for (ActivityManager.RunningAppProcessInfo p : am.getRunningAppProcesses()) {
            if (p.processName != null && p.processName.endsWith(":node")) {
                Log.w(TAG, "Takılan sunucu süreci kapatılıyor");
                android.os.Process.killProcess(p.pid);
            }
        }
    }

    /*
     * Kural: "Bildiği bir Wi-Fi varsa Wi-Fi, yoksa hotspot."
     * Bu kutu çoğu ağda (5 GHz) Wi-Fi'a bağlıyken hotspot açamıyor; 2.4 GHz ağda ikisi birlikte olabiliyor.
     *  - Elektrik gelince ~40 sn kayıtlı bir Wi-Fi'a bağlanması beklenir (otelde aynı yerdeysen Wi-Fi'da kalır).
     *    Bağlanamazsa hotspot açılır (gerekirse Wi-Fi kapatılır).
     *  - Wi-Fi 2 dk'dan uzun koparsa (otelden ayrıldın) hotspot'a geçilir.
     *  - Box Wi-Fi'ı kendisi kapattıysa bir sonraki açılışta yeniden açar ve önce Wi-Fi'ı dener.
     *  - Kullanıcı Wi-Fi'ı elle açtıysa ağ seçip şifre yazması için 5 dk beklenir.
     *  - Kamera daha önce görüldüyse (camSeen) açılışta biraz daha uzun beklenir ve hotspot'a geçildikten sonra da
     *    arada bir aranır (seekCamera): hotspot açıkken Wi-Fi kapalı olduğundan Android kamerayı kendisi göremez.
     *  - Hedef: kameraya bağlanınca hotspot da hemen açılır ve ikisi birlikte açık kalır. Kutu bunu yapamıyor da hotspot
     *    açılınca kamera kopuyorsa hotspot kalır, kamera bir süre sonra (10 dk … 1 saat) yeniden denenir.
     */
    private static final long BOOT_WIFI_WAIT_MS = 40_000, LOST_WIFI_MS = 120_000, USER_WIFI_GRACE_MS = 300_000;
    // Wi-Fi'a bağlanırken bekçi hotspot'u açıp bağlantıyı bozmasın:
    //  - Box sayfasından "Wi-Fi'a bağlan" denince hotspot 10 dk kapalı tutulur (hotspotPauseUntil)
    //  - Android bir ağın şifresini doğrularken (kimlik doğrulanıyor) ve sonraki 90 sn hotspot'a dokunulmaz
    static volatile long hotspotPauseUntil = 0;
    private long lastWifiAttemptAt = 0;
    private static final long WIFI_ATTEMPT_GRACE_MS = 90_000;

    // Kamerayı arama: hotspot kısa süre kapatılır, Wi-Fi açılır; kamera yoksa hotspot hemen geri açılır.
    // Aralar bulunamadıkça uzar. Hotspot'tan Player'ı kullanan varsa ya da az önce kullandıysa aranmaz.
    private static final long CAM_BOOT_WAIT_MS = 75_000, SEEK_MS = 60_000, SEEK_IDLE_SEC = 600;
    private static final long[] SEEK_GAPS_MS = { 180_000, 300_000, 600_000, 1_200_000, 1_800_000 };
    private long seekUntil = 0, lastSeekEnd = 0;
    private int seekTries = 0;
    private boolean seekWifiWasOff = false;
    private int connTries = 0;               // Wi-Fi bağlıyken yapılan hotspot denemeleri
    private long connTryAt = 0;              // sonuncusu (hotspot açılınca kamera koptu mu anlamak için)
    private boolean connTryCam = false;      // o sırada bağlı ağ kamera mıydı
    // Hotspot açılınca kamera koptuysa: tek kopma rastlantı olabilir. Bir süre beklenip yeniden denenir (10 dk, 20 dk … en çok 1 saat)
    private int camConflicts = 0;
    private long camBlockedUntil = 0, lastWifiOnTry = 0;
    // Dashcam sayfasındaki "Bağlan": sonucu sayfa /wifi/status ile okur
    private static volatile KeeperService self;
    private static volatile long camTryUntil = 0;

    static boolean camSearching() { KeeperService k = self; return System.currentTimeMillis() < camTryUntil || (k != null && k.seekUntil != 0); }

    /** Kameraya şimdi bağlanmayı dene. Dönen: "" = deneniyor, değilse elle bağlanmak gerektiren neden */
    static String connectCamera(Context c) {
        final KeeperService k = self;
        if (k == null) return "Bekçi çalışmıyor";
        if (Wifi.connected(c)) return CamRelay.onCameraNet() ? "" : "Kutu şu an başka bir Wi-Fi ağına bağlı";
        if (!Wifi.isOn(c) && AutoConfirmService.instance == null) return "Wi-Fi kapalı ve Otomatik onay izni yok";
        camTryUntil = System.currentTimeMillis() + SEEK_MS + 10_000;
        k.handler.post(() -> {
            try {
                k.camBlockedUntil = 0;
                k.seekTries = 0;
                boolean wifiOn = Wifi.isOn(k);
                if (k.seekUntil != 0) return;   // zaten aranıyor
                if (wifiOn && "evet".equals(Prefs.camBoth(k))) k.tapCamera(true);   // hotspot açık kalır
                else k.startSeek(System.currentTimeMillis(), wifiOn);
            } catch (Throwable t) { Log.w(TAG, "Kameraya bağlan", t); }
        });
        return "";
    }

    private boolean camAuto() { return Prefs.camSeen(this) && Prefs.camAuto(this); }

    private long bootWaitMs() { return camAuto() ? CAM_BOOT_WAIT_MS : BOOT_WIFI_WAIT_MS; }

    // ---- Kamera bağlantısının günlüğü (Dashcam sayfasında görünür) ----
    private static final java.util.ArrayDeque<String> camLog = new java.util.ArrayDeque<>();

    static void note(String text) {
        Log.i(TAG, "Kamera: " + text);
        String t = new java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.ROOT).format(new java.util.Date());
        synchronized (camLog) { camLog.addLast(t + "  " + text); while (camLog.size() > 40) camLog.removeFirst(); }
    }

    static org.json.JSONArray camLog() {
        synchronized (camLog) { return new org.json.JSONArray(new java.util.ArrayList<>(camLog)); }
    }

    /**
     * Wi-Fi'ı açıkça iste: kameranın ağında internet yok. Android, mobil veri varken hiçbir uygulamanın istemediği
     * internetsiz Wi-Fi'ı gereksiz sayıp kapatabiliyor. Bu istek açık kaldıkça ağ tutulur (internet yine SIM'den).
     */
    private android.net.ConnectivityManager.NetworkCallback wifiHold;

    private void holdWifi() {
        if (wifiHold != null || Build.VERSION.SDK_INT < 26) return;
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            android.net.NetworkRequest req = new android.net.NetworkRequest.Builder()
                    .addTransportType(android.net.NetworkCapabilities.TRANSPORT_WIFI)
                    .removeCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET).build();
            android.net.ConnectivityManager.NetworkCallback cb = new android.net.ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(android.net.Network n) { note("Wi-Fi bağlandı (ağ " + n + ")"); }
                @Override public void onLosing(android.net.Network n, int ms) { note("Android Wi-Fi'ı bırakmak üzere (" + ms / 1000 + " sn)"); }
                @Override public void onLost(android.net.Network n) { note("Wi-Fi koptu (ağ " + n + ")"); }
            };
            cm.requestNetwork(req, cb, handler);
            wifiHold = cb;
        } catch (Throwable t) { note("Wi-Fi isteği kabul edilmedi: " + t.getMessage()); }
    }

    // Kameranın ağına listeden basma (Wifi.tapCamera): kopunca 45 sn sonra, sonra 2 dk'da bir; uzun süre yoksa 4 dk'da bir
    static volatile long manualWifiAt = 0;   // kullanıcı Wi-Fi ayarlarını kendisi açtı: 3 dk karışma
    private long lastTap = 0, noWifiSince = 0;
    private int taps = 0;

    private void tapCamera(boolean now_) {
        long now = System.currentTimeMillis();
        if (Wifi.connected(this)) { noWifiSince = 0; taps = 0; return; }
        if (noWifiSince == 0) noWifiSince = now;
        if (!Wifi.isOn(this) || Wifi.connecting(this) || Expect.active() || AutoConfirmService.instance == null) return;
        if (!now_) {
            if (!camAuto() || now < camBlockedUntil || now < hotspotPauseUntil || now - manualWifiAt < 180_000 || Screen.watched()) return;
            if (now - noWifiSince < 45_000 || now - bootAt < 25_000) return;
            if (now - lastTap < (seekUntil != 0 ? 20_000 : taps < 10 ? 120_000 : 240_000)) return;
        }
        lastTap = now;
        taps++;
        note("deneme " + taps + ": " + Wifi.tapCamera(this));
        // Listede yoksa ayarları kapat
        handler.postDelayed(() -> {
            if (!"wificam".equals(Expect.what())) return;   // basıldı: ayarları Otomatik onay kendisi kapatır
            Expect.clear();
            note("kameranın ağı listede görünmedi");
            AutoConfirmService a = AutoConfirmService.instance;
            if (a != null) a.closeSettings();
        }, 13_000);
    }

    private void seekCamera() {
        long now = System.currentTimeMillis();
        if (!camAuto() || now < camBlockedUntil || seekUntil != 0 || !Boolean.TRUE.equals(Hotspot.isEnabled(this)) || Wifi.connected(this)) return;
        long since = Math.max(lastSeekEnd, hotspotOnAt);
        if (since == 0 || now - since < SEEK_GAPS_MS[Math.min(seekTries, SEEK_GAPS_MS.length - 1)]) return;
        boolean wifiOn = Wifi.isOn(this);
        // İkisi birlikte çalışabiliyor ve Wi-Fi açık: kamera gelince Android kendisi bağlanır, hotspot'u hiç kapatma
        if (wifiOn && "evet".equals(Prefs.camBoth(this))) return;
        // Birlikte çalışabiliyor ama Wi-Fi kapalı: hotspot'a dokunmadan yalnızca Wi-Fi'ı aç (kullanan olsa da)
        if (!wifiOn && "evet".equals(Prefs.camBoth(this))) {
            if (AutoConfirmService.instance == null || Expect.active() || now - lastWifiOnTry < SEEK_GAPS_MS[0]) return;
            lastWifiOnTry = now;
            Log.i(TAG, "Kamera için Wi-Fi açılıyor (hotspot açık kalır): " + Wifi.turnOnViaUi(this));
            return;
        }
        // Wi-Fi anahtarını Otomatik onay çeviriyor: çalışmıyorsa ya da başka bir iş onay bekliyorsa hotspot'a dokunma
        if (!wifiOn && (AutoConfirmService.instance == null || Expect.active())) return;
        long idle = Util.hotspotIdleSec();
        if (idle >= 0 && idle < SEEK_IDLE_SEC && now - hotspotOnAt > idle * 1000) return;
        if (idle < 0) return;
        seekTries++;
        startSeek(now, wifiOn);
    }

    private void startSeek(long now, boolean wifiOn) {
        seekWifiWasOff = !wifiOn;
        seekUntil = now + SEEK_MS;
        Log.i(TAG, "Kamera aranıyor (" + seekTries + "): " + Hotspot.disable(this) + (wifiOn ? "" : " · " + Wifi.turnOnViaUi(this)));
        handler.postDelayed(seekLoop, FAST_MS);
    }

    /** Arama sırasında ve hotspot geri açılana kadar sık bak (hotspot gereksiz yere kapalı kalmasın) */
    private final Runnable seekLoop = new Runnable() {
        @Override public void run() {
            try { checkHotspot(); if (seekUntil != 0) tapCamera(false); } catch (Throwable t) { Log.w(TAG, "Kamera arama", t); }
            boolean done = seekUntil == 0 && (hotspotOnAt != 0 || Wifi.connected(KeeperService.this)
                    || System.currentTimeMillis() - lastSeekEnd > FAST_FOR_MS);
            if (!done) handler.postDelayed(this, FAST_MS);
        }
    };

    private void checkHotspot() {
        Boolean on = Hotspot.isEnabled(this);
        long now = System.currentTimeMillis();
        boolean wifiOn = Wifi.isOn(this), wifiConn = Wifi.connected(this);
        if (wifiOn && !lastWifiOnState) {
            // Wi-Fi yeni açıldı: açılış penceresinden sonraysa bunu kullanıcı yaptı (ağ seçmesi için süre tanı)
            wifiOnSince = now;
            userWifiOn = now - bootAt >= bootWaitMs() && seekUntil == 0;
        }
        lastWifiOnState = wifiOn;
        if (wifiConn) { lastWifiConnAt = now; offTries = 0; hotspotPauseUntil = 0; if (Prefs.wifiAutoOff(this)) Prefs.setWifiAutoOff(this, false); }
        if (wifiConn && !Prefs.camSeen(this) && CamRelay.onCameraNet()) Prefs.setCamSeen(this, true);
        if (seekUntil != 0) {
            boolean trying = wifiOn && !wifiConn && Wifi.connecting(this);
            if (!wifiConn && (now < seekUntil || (trying && now < seekUntil + SEEK_MS / 2))) {
                hotspotOnAt = 0;
                Prefs.setLastHotspotResult(this, "Kamera aranıyor: hotspot kısa süre kapalı");
                return;
            }
            // Bitti: bağlandı ya da kamera yok. Yoksa Wi-Fi'ı eski haline getir (hotspot Wi-Fi açıkken açılmayabiliyor)
            Log.i(TAG, "Kamera arama bitti: " + (wifiConn ? "bağlandı" : "bulunamadı"));
            seekUntil = 0;
            lastSeekEnd = now;
            lastWifiAttemptAt = 0;
            lastHotspotTry = 0;
            userWifiOn = false;
            if (!wifiConn) offTries = seekWifiWasOff && !"evet".equals(Prefs.camBoth(this)) ? 2 : 0;
        }
        if (wifiConn) seekTries = 0;
        else {
            if (connTryCam && Boolean.TRUE.equals(on) && now - connTryAt < 60_000) {
                camConflicts++;
                camBlockedUntil = now + Math.min(6, camConflicts) * 600_000L;
                if (camConflicts > 1) Prefs.setCamBoth(this, "hayır");
                note("hotspot açılınca kamera koptu (" + camConflicts + ". kez): " + Math.min(6, camConflicts) * 10 + " dk sonra yeniden denenecek");
            }
            connTries = 0;
            connTryCam = false;
        }
        if (wifiOn && !wifiConn && Wifi.connecting(this)) lastWifiAttemptAt = now;
        if (!wifiConn && (now < hotspotPauseUntil || now - lastWifiAttemptAt < WIFI_ATTEMPT_GRACE_MS)) {
            Prefs.setLastHotspotResult(this, "Wi-Fi'a bağlanılıyor: hotspot bekletiliyor");
            return;
        }

        if (Boolean.TRUE.equals(on)) {
            // İkisi birlikte açık (hotspot açıldıktan 60 sn sonra kamera hâlâ bağlı)
            if (wifiConn && now - connTryAt > 60_000 && CamRelay.onCameraNet()) { Prefs.setCamBoth(this, "evet"); camConflicts = 0; }
            if (hotspotOnAt == 0) { hotspotOnAt = now; Log.i(TAG, "Hotspot açık"); saveBootInfo(); }
            return;
        }
        hotspotOnAt = 0;

        // 1) Açılış: önce kayıtlı Wi-Fi'ı dene
        if (now - bootAt < bootWaitMs()) {
            if (!wifiOn && Prefs.wifiAutoOff(this) && !wifiOnByUs) {
                // Erişilebilirlik hizmeti açılışta birkaç saniye geç bağlanabilir: hazır değilse sonraki turda tekrar dene
                String r = Wifi.turnOnViaUi(this);
                wifiOnByUs = !r.startsWith("Otomatik onay kapalı");
                Log.i(TAG, "Açılış: Wi-Fi'ı Box kapatmıştı, kayıtlı ağlar için yeniden açılıyor: " + r);
            }
            if (!wifiConn && (wifiOn || wifiOnByUs)) return;   // bağlanmasını bekle
        }

        // 2) Wi-Fi bağlı: Wi-Fi kazanır. Arada bir hotspot'u dene (2.4 GHz ağda birlikte açılabilir)
        if (wifiConn) {
            Prefs.setLastHotspotResult(this, "Wi-Fi'a bağlı (hotspot bu ağla birlikte açılmıyorsa kapalı kalır)");
            // Bağlanınca hemen, ilk denemeler sık; sonra 2 dk'da bir
            if (connTries > 0 && now - lastHotspotTry < (connTries < 4 ? 20_000 : 120_000)) return;
            boolean cam = CamRelay.onCameraNet();
            if (connTries == 4 && cam) Prefs.setCamBoth(this, "hayır");
            connTries++;
            connTryAt = lastHotspotTry = now;
            connTryCam = cam;
            Hotspot.enable(this);
            return;
        }

        // 3) Wi-Fi yok: hotspot gerekli
        if (wifiOn) {
            if (lastWifiConnAt > 0 && now - lastWifiConnAt < LOST_WIFI_MS) return;          // kısa kopma: bekle
            if (userWifiOn && now - wifiOnSince < USER_WIFI_GRACE_MS) return;              // kullanıcı ağ seçiyor
            if (AutoConfirmService.instance != null   // yoksa Wi-Fi kapatılamaz: hotspot'u denemeyi sürdür
                    && offTries >= ("evet".equals(Prefs.camBoth(this)) ? 6 : 2)) {   // Wi-Fi açıkken olmadı: kapat
                if (now - lastWifiOff > 30_000) {
                    lastWifiOff = now;
                    userWifiOn = false;
                    Prefs.setWifiAutoOff(this, true);
                    Log.i(TAG, "Wi-Fi yok, hotspot için Wi-Fi kapatılıyor: " + Wifi.turnOffViaUi(this));
                    Prefs.setLastHotspotResult(this, "Wi-Fi bağlantısı yok: Wi-Fi kapatılıp hotspot açılıyor");
                }
                return;
            }
        }
        // Çok sık deneme (sistem açarken birkaç saniye sürebilir)
        if (now - lastHotspotTry < (now - bootAt < FAST_FOR_MS ? 8_000 : 25_000)) return;
        lastHotspotTry = now;
        if (wifiOn) offTries++;
        Hotspot.enable(this);
    }

    /** Kayıtlı bir ağa bağlı değilse Wi-Fi'yi yarım dakikada bir dürt (tarama → kayıtlı ağ görünürse Android bağlanır) */
    private void checkWifi() {
        if (Wifi.connected(this)) return;
        long now = System.currentTimeMillis();
        if (now - lastWifiNudge < 25_000) return;   // kamera koptuysa çabuk geri bağlansın
        lastWifiNudge = now;
        Wifi.nudge(this);
    }

    private static final long QUIET_SEC = 600, UNKNOWN_MAX_MS = 30 * 60_000L;
    private long idleUnknownSince = 0, lastInstallTry = 0;

    /** Kendiliğinden güncelleme neden şimdi yapılmamalı (null: yapılabilir). Son 10 dk içinde izleme ya da hareket varsa bekle. */
    private String busyReason() {
        if (Gps.movedWithin(QUIET_SEC * 1000)) return "araç hareketli";
        if (Screen.watched()) return "kutunun ekranı izleniyor";
        long idle = Util.playerIdleSec();
        if (idle >= 0) {
            idleUnknownSince = 0;
            return idle < QUIET_SEC ? "Player kullanılıyor" : null;
        }
        // Sunucu cevap vermiyor: bekle; ama uzun süredir bozuksa güncelleme onu düzeltebilir
        long now = System.currentTimeMillis();
        if (idleUnknownSince == 0) idleUnknownSince = now;
        return now - idleUnknownSince < UNKNOWN_MAX_MS ? "kullanım öğrenilemedi" : null;
    }

    private void checkUpdate() {
        long now = System.currentTimeMillis();
        if (now - startedAt < 120_000) return; // önce her şey otursun
        boolean waiting = Prefs.updateWaiting(this) > BuildConfig.VERSION_CODE;   // bulundu ama biri izliyordu / araç gidiyordu
        if (now - Prefs.lastUpdateCheck(this) >= UPDATE_EVERY_MS) Prefs.setLastUpdateCheck(this, now);
        else if (!waiting || now - lastInstallTry < QUIET_SEC * 1000 || busyReason() != null) return;
        try {
            Updater.Release r = Updater.latest();
            if (r != null && r.code > BuildConfig.VERSION_CODE) {
                Prefs.setPendingUpdate(this, r.code);
                Log.i(TAG, "Yeni sürüm var: " + r.code);
                // Android 12+: uygulama kendini sessizce güncelleyebilir (ilk kurulumu uygulamanın
                // kendisi yaptıysa). Olmazsa kurulum ekranında "Güncelle" düğmesi görünür.
                // Kurulum sunucuyu yeniden başlatır, yayın kesilir: izlenirken ya da sürerken bekletilir (elle kurulabilir).
                if (Build.VERSION.SDK_INT >= 31) {
                    Prefs.setUpdateWaiting(this, r.code);
                    String busy = busyReason();
                    if (busy != null) { Log.i(TAG, "Güncelleme bekletiliyor: " + busy); return; }
                    lastInstallTry = now;   // indirme yarıda kalırsa SIM'i yormadan 10 dk sonra yeniden
                    // İndirme sürerken biri izlemeye başladıysa kurulmaz, bekletme sürer
                    if (Updater.install(this, r, null, true, () -> busyReason() == null)) Prefs.setUpdateWaiting(this, 0);
                }
            } else {
                Prefs.setPendingUpdate(this, 0);
                Prefs.setUpdateWaiting(this, 0);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Güncelleme denetimi: " + t.getMessage());
        }
    }

    private Notification buildNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Tesla Player sunucusu", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), piFlags);
        String ip = CarAddressVpn.addressForCar();
        String text = "Tesla tarayıcısında: http://" + (ip != null ? ip : "<kutu-ip>") + ":" + BuildConfig.SERVER_PORT + "/arac";
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return b.setContentTitle("Tesla Player çalışıyor")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setOngoing(true)
                .setContentIntent(open)
                .build();
    }

    private void goForeground() {
        Notification n = buildNotification();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    private void updateNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        try { nm.notify(NOTIF_ID, buildNotification()); } catch (Throwable ignored) {}
    }

    // Uygulama "son uygulamalar"dan kaydırılıp kapatılırsa (bazı kutular bununla servisi de öldürüyor) 3 sn sonra yeniden başla
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Log.w(TAG, "Uygulama kapatıldı, bekçi yeniden başlatılacak");
        try {
            android.app.AlarmManager am = (android.app.AlarmManager) getSystemService(ALARM_SERVICE);
            int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
            Intent i = new Intent(this, KeeperService.class).putExtra("why", "kapatıldıktan sonra");
            PendingIntent pi = Build.VERSION.SDK_INT >= 26 ? PendingIntent.getForegroundService(this, 7, i, fl) : PendingIntent.getService(this, 7, i, fl);
            am.set(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, android.os.SystemClock.elapsedRealtime() + 3000, pi);
        } catch (Throwable t) { Log.w(TAG, "Yeniden başlatma alarmı", t); }
        BootJob.arm(this);
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (self == this) self = null;
        if (wifiHold != null) try { ((android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(wifiHold); } catch (Throwable ignored) {}
        handler.removeCallbacksAndMessages(null);
        thread.quitSafely();
        if (bound) try { unbindService(conn); } catch (Throwable ignored) {}
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        super.onDestroy();
        // Bekçi durmamalı: kapatıldıysa (ör. sistem) yeniden başlat
        start(this);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
