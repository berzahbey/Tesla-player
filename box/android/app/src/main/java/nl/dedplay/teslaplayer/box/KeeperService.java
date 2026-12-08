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

    static void start(Context c) {
        Intent i = new Intent(c, KeeperService.class);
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
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground();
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
                checkUpdate();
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

    private void checkHotspot() {
        if (!Prefs.autoHotspot(this)) return;
        Boolean on = Hotspot.isEnabled(this);
        if (Boolean.TRUE.equals(on)) return;
        // Çok sık deneme (sistem açarken birkaç saniye sürebilir)
        long now = System.currentTimeMillis();
        if (now - lastHotspotTry < 25_000) return;
        lastHotspotTry = now;
        Hotspot.enable(this);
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
        String ip = Util.hotspotAddress();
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
