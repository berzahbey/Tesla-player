package nl.dedplay.teslaplayer.box;

import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.IBinder;
import android.util.Log;

/**
 * AirPlay alıcısı, ayrı süreçte (":airplay"): yerel kod çökerse hotspot, ekran ve sunucu etkilenmez,
 * Android bu süreci yeniden kurar ve Node (airplay.js) alıcıyı yeniden açtırır.
 * Yalnızca istenince kurulur (LocalApi /airplay/ensure); istenmezse bellek kullanmaz.
 */
public class AirPlayService extends Service {
    private static final String TAG = "TeslaPlayerBox";
    private static boolean bound = false;       // ana süreçte
    private static boolean serving = false;     // :airplay sürecinde
    private WifiManager.MulticastLock lock;

    private static final ServiceConnection CONN = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder service) { Log.i(TAG, "AirPlay süreci bağlandı"); }
        @Override public void onServiceDisconnected(ComponentName name) { Log.w(TAG, "AirPlay süreci kapandı, yeniden kuruluyor"); }
    };

    static synchronized String ensure(Context c) throws Exception {
        if (!bound) {
            Context app = c.getApplicationContext();
            bound = app.bindService(new Intent(app, AirPlayService.class), CONN, BIND_AUTO_CREATE | BIND_IMPORTANT);
            if (!bound) throw new Exception("AirPlay hizmeti başlatılamadı");
        }
        return "AirPlay hizmeti açık";
    }

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            // iPhone'un arama paketleri (multicast) Wi-Fi sürücüsünde süzülmesin
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            lock = wm.createMulticastLock("TeslaPlayerBox:airplay");
            lock.setReferenceCounted(false);
            lock.acquire();
        } catch (Throwable e) { Log.w(TAG, "Multicast kilidi", e); }
        synchronized (AirPlayService.class) {
            if (serving) return;
            serving = true;
        }
        final AirPlayReceiver r = new AirPlayReceiver(getFilesDir());
        Thread t = new Thread(r::serve, "airplay-serve");
        t.setDaemon(true);
        t.start();
    }

    @Override
    public void onDestroy() {
        try { if (lock != null && lock.isHeld()) lock.release(); } catch (Throwable ignored) {}
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return new Binder(); }
}
