package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.provider.Settings;
import android.util.Log;

import org.lsposed.hiddenapibypass.HiddenApiBypass;

import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;

/**
 * Wi-Fi hotspot'u (erişim noktası) uygulamanın kendisi açar.
 * Android bunu normal uygulamalara resmi olarak açmıyor; sistemin kendi (gizli) tethering çağrısı
 * "Sistem ayarlarını değiştirme" (WRITE_SETTINGS) izni olan uygulamaya izin veriyor.
 * Hotspot'un adı ve şifresi Android ayarlarından bir kere belirlenir; Tesla onu hatırlar.
 */
final class Hotspot {
    private static final String TAG = "TeslaPlayerBox";
    private static final Executor EXEC = Executors.newSingleThreadExecutor();
    private static boolean bypassDone = false;

    private Hotspot() {}

    static void bypass() {
        if (bypassDone) return;
        bypassDone = true;
        if (Build.VERSION.SDK_INT >= 28) {
            try {
                HiddenApiBypass.addHiddenApiExemptions("L");
            } catch (Throwable t) {
                Log.w(TAG, "Gizli API izni alınamadı", t);
            }
        }
    }

    static boolean canWriteSettings(Context c) {
        return Build.VERSION.SDK_INT < 23 || Settings.System.canWrite(c);
    }

    /** Hotspot şu an açık mı (bilinmiyorsa null) */
    static Boolean isEnabled(Context c) {
        bypass();
        try {
            WifiManager wm = (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            Method m = WifiManager.class.getDeclaredMethod("isWifiApEnabled");
            m.setAccessible(true);
            return (Boolean) m.invoke(wm);
        } catch (Throwable t) {
            // Yedek yol: hotspot arayüzünün adresi var mı
            return Util.hotspotAddress() != null ? Boolean.TRUE : null;
        }
    }

    /** Hotspot'u açmayı dener. Sonuç (kısa açıklama) Prefs'e de yazılır. */
    static String enable(Context ctx) {
        Context c = ctx.getApplicationContext();
        bypass();
        String result;
        if (!canWriteSettings(c)) {
            result = "İzin yok: \"Sistem ayarlarını değiştirme\" iznini verin";
        } else {
            try {
                if (Build.VERSION.SDK_INT >= 30) result = enableTetheringManager(c);
                else if (Build.VERSION.SDK_INT >= 26) result = enableConnectivityManager(c);
                else result = enableLegacy(c);
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                Log.w(TAG, "Hotspot açılamadı", cause);
                result = "Açılamadı: " + cause.getClass().getSimpleName() + (cause.getMessage() != null ? " – " + cause.getMessage() : "");
            }
        }
        Log.i(TAG, "Hotspot: " + result);
        Prefs.setLastHotspotResult(c, result);
        return result;
    }

    /** Hotspot'u kapatır (otel modu: Box Wi-Fi'a geçerken). Açma ile aynı izinle çalışır. */
    static String disable(Context ctx) {
        Context c = ctx.getApplicationContext();
        bypass();
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                Object tm = c.getSystemService("tethering");
                Class.forName("android.net.TetheringManager").getMethod("stopTethering", int.class).invoke(tm, 0);
            } else if (Build.VERSION.SDK_INT >= 26) {
                ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
                Method m = ConnectivityManager.class.getDeclaredMethod("stopTethering", int.class);
                m.setAccessible(true);
                m.invoke(cm, 0);
            } else {
                WifiManager wm = (WifiManager) c.getSystemService(Context.WIFI_SERVICE);
                WifiManager.class.getMethod("setWifiApEnabled", android.net.wifi.WifiConfiguration.class, boolean.class).invoke(wm, null, false);
            }
            return "Hotspot kapatıldı";
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            Log.w(TAG, "Hotspot kapatılamadı", cause);
            return "Hotspot kapatılamadı: " + cause.getClass().getSimpleName();
        }
    }

    // Android 11+ : TetheringManager.startTethering(TetheringRequest, Executor, StartTetheringCallback)
    private static String enableTetheringManager(Context c) throws Exception {
        Object tm = c.getSystemService("tethering");
        if (tm == null) throw new IllegalStateException("tethering hizmeti yok");
        Class<?> tmCls = Class.forName("android.net.TetheringManager");
        Class<?> reqCls = Class.forName("android.net.TetheringManager$TetheringRequest");
        Class<?> builderCls = Class.forName("android.net.TetheringManager$TetheringRequest$Builder");
        Class<?> cbCls = Class.forName("android.net.TetheringManager$StartTetheringCallback");

        Object builder = builderCls.getConstructor(int.class).newInstance(0 /* TETHERING_WIFI */);
        try {
            builderCls.getMethod("setShouldShowEntitlementUi", boolean.class).invoke(builder, false);
        } catch (Throwable ignored) {}
        // NOT: setExemptFromEntitlementCheck(true) KULLANMA. Android bunu yalnızca sistem uygulamalarına tanıyor;
        // normal uygulamada istek "hata 14" (NO_CHANGE_TETHERING_PERMISSION) ile tamamen reddediliyordu.
        Object request = builderCls.getMethod("build").invoke(builder);

        Object callback = Proxy.newProxyInstance(cbCls.getClassLoader(), new Class<?>[]{cbCls}, (proxy, method, args) -> {
            switch (method.getName()) {
                case "onTetheringStarted":
                    Prefs.setLastHotspotResult(c, "Açıldı");
                    Log.i(TAG, "Hotspot açıldı");
                    return null;
                case "onTetheringFailed":
                    int code = args != null && args.length > 0 && args[0] instanceof Integer ? (Integer) args[0] : -1;
                    String why = "Sistem reddetti (hata " + code + (code == 14 ? ": izin yok" : code == 13 ? ": operatör onayı" : code == 3 ? ": desteklenmiyor" : "") + ")";
                    Prefs.setLastHotspotResult(c, why);
                    Log.w(TAG, "Hotspot: " + why);
                    return null;
                case "hashCode":
                    return System.identityHashCode(proxy);
                case "equals":
                    return args != null && args.length > 0 && proxy == args[0];
                case "toString":
                    return "TeslaPlayerTetheringCallback";
                default:
                    return null;
            }
        });
        Method start = tmCls.getMethod("startTethering", reqCls, Executor.class, cbCls);
        start.invoke(tm, request, EXEC, callback);
        return "İstek gönderildi";
    }

    // Android 8–10 : ConnectivityManager.startTethering(int, boolean, OnStartTetheringCallback, Handler)
    private static String enableConnectivityManager(Context c) throws Exception {
        ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
        Class<?> cbCls = Class.forName("android.net.ConnectivityManager$OnStartTetheringCallback");
        Method start = ConnectivityManager.class.getDeclaredMethod("startTethering",
                int.class, boolean.class, cbCls, Handler.class);
        start.setAccessible(true);
        // Geri çağırma soyut bir sınıf (Proxy ile yapılamıyor): null verilir. Sistem sonucu bildirince
        // null'a erişip hata atar; bu yüzden ayrı, hatayı yutan bir iş parçacığında çalıştırılır.
        HandlerThread ht = new HandlerThread("tether-cb");
        ht.setUncaughtExceptionHandler((t, e) -> Log.d(TAG, "Hotspot geri çağırma (beklenen): " + e));
        ht.start();
        start.invoke(cm, 0 /* TETHERING_WIFI */, false, null, new Handler(ht.getLooper()));
        return "İstek gönderildi";
    }

    // Android 7 ve öncesi
    private static String enableLegacy(Context c) throws Exception {
        WifiManager wm = (WifiManager) c.getSystemService(Context.WIFI_SERVICE);
        Method m = WifiManager.class.getMethod("setWifiApEnabled", android.net.wifi.WifiConfiguration.class, boolean.class);
        wm.setWifiEnabled(false);
        Object ok = m.invoke(wm, null, true);
        return Boolean.TRUE.equals(ok) ? "Açıldı" : "Sistem reddetti";
    }
}
