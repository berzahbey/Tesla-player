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
                CarAddressVpn.ensure(KeeperService.this);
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
     */
    private static final long BOOT_WIFI_WAIT_MS = 40_000, LOST_WIFI_MS = 120_000, USER_WIFI_GRACE_MS = 300_000;
    // Wi-Fi'a bağlanırken bekçi hotspot'u açıp bağlantıyı bozmasın:
    //  - Box sayfasından "Wi-Fi'a bağlan" denince hotspot 10 dk kapalı tutulur (hotspotPauseUntil)
    //  - Android bir ağın şifresini doğrularken (kimlik doğrulanıyor) ve sonraki 90 sn hotspot'a dokunulmaz
    static volatile long hotspotPauseUntil = 0;
    private long lastWifiAttemptAt = 0;
    private static final long WIFI_ATTEMPT_GRACE_MS = 90_000;

    private void checkHotspot() {
        Boolean on = Hotspot.isEnabled(this);
        long now = System.currentTimeMillis();
        boolean wifiOn = Wifi.isOn(this), wifiConn = Wifi.connected(this);
        if (wifiOn && !lastWifiOnState) {
            // Wi-Fi yeni açıldı: açılış penceresinden sonraysa bunu kullanıcı yaptı (ağ seçmesi için süre tanı)
            wifiOnSince = now;
            userWifiOn = now - bootAt >= BOOT_WIFI_WAIT_MS;
        }
        lastWifiOnState = wifiOn;
        if (wifiConn) { lastWifiConnAt = now; offTries = 0; hotspotPauseUntil = 0; if (Prefs.wifiAutoOff(this)) Prefs.setWifiAutoOff(this, false); }
        if (wifiOn && !wifiConn && Wifi.connecting(this)) lastWifiAttemptAt = now;
        if (!wifiConn && (now < hotspotPauseUntil || now - lastWifiAttemptAt < WIFI_ATTEMPT_GRACE_MS)) {
            Prefs.setLastHotspotResult(this, "Wi-Fi'a bağlanılıyor: hotspot bekletiliyor");
            return;
        }

        if (Boolean.TRUE.equals(on)) {
            if (hotspotOnAt == 0) { hotspotOnAt = now; Log.i(TAG, "Hotspot açık"); saveBootInfo(); }
            return;
        }
        hotspotOnAt = 0;

        // 1) Açılış: önce kayıtlı Wi-Fi'ı dene
        if (now - bootAt < BOOT_WIFI_WAIT_MS) {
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
            if (now - lastHotspotTry < 120_000) return;
            lastHotspotTry = now;
            Hotspot.enable(this);
            return;
        }

        // 3) Wi-Fi yok: hotspot gerekli
        if (wifiOn) {
            if (lastWifiConnAt > 0 && now - lastWifiConnAt < LOST_WIFI_MS) return;          // kısa kopma: bekle
            if (userWifiOn && now - wifiOnSince < USER_WIFI_GRACE_MS) return;              // kullanıcı ağ seçiyor
            if (offTries >= 2) {                                                           // Wi-Fi açıkken olmadı: kapat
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

    /** Kayıtlı bir ağa bağlı değilse Wi-Fi'yi dakikada bir dürt (tarama → kayıtlı ağ görünürse Android bağlanır) */
    private void checkWifi() {
        if (Wifi.connected(this)) return;
        long now = System.currentTimeMillis();
        if (now - lastWifiNudge < 60_000) return;
        lastWifiNudge = now;
        Wifi.nudge(this);
    }

    private void checkUpdate() {
        long now = System.currentTimeMillis();
        if (now - startedAt < 120_000) return; // önce her şey otursun
        if (now - Prefs.lastUpdateCheck(this) < UPDATE_EVERY_MS) return;
        Prefs.setLastUpdateCheck(this, now);
        try {
            Updater.Release r = Updater.latest();
            if (r != null && r.code > BuildConfig.VERSION_CODE) {
                Prefs.setPendingUpdate(this, r.code);
                Log.i(TAG, "Yeni sürüm var: " + r.code);
                // Android 12+: uygulama kendini sessizce güncelleyebilir (ilk kurulumu uygulamanın
                // kendisi yaptıysa). Olmazsa kurulum ekranında "Güncelle" düğmesi görünür.
                if (Build.VERSION.SDK_INT >= 31) Updater.install(this, r, null, true);
            } else {
                Prefs.setPendingUpdate(this, 0);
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
