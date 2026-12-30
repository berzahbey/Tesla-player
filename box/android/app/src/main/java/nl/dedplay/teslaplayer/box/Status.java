package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.TextUtils;

import org.json.JSONArray;
import org.json.JSONObject;

/** Kutunun durumu ve izinleri: kurulum ekranı ve Kutu ayarları web sayfası aynı bilgiyi kullanır. */
final class Status {
    private Status() {}

    static boolean hasStorage(Context c) {
        if (Build.VERSION.SDK_INT >= 30) return Environment.isExternalStorageManager();
        return c.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean ignoresBattery(Context c) {
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName());
    }

    static boolean isHome(Context c) {
        Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME);
        ResolveInfo ri = c.getPackageManager().resolveActivity(i, PackageManager.MATCH_DEFAULT_ONLY);
        return ri != null && ri.activityInfo != null && c.getPackageName().equals(ri.activityInfo.packageName);
    }

    static boolean hasNotifications(Context c) {
        return Build.VERSION.SDK_INT < 33
                || c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    /** "Diğer uygulamaların üzerinde göster": kutu ekransızken onay pencerelerini açabilmek için */
    static boolean canOverlay(Context c) {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c);
    }

    static boolean accessibilityOn(Context c) {
        ComponentName want = new ComponentName(c, AutoConfirmService.class);
        String list = Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (TextUtils.isEmpty(list)) return false;
        // Android kısa ("paket/.Sınıf") ya da uzun ("paket/paket.Sınıf") yazımla kaydedebiliyor
        for (String s : list.split(":")) {
            ComponentName cn = ComponentName.unflattenFromString(s.trim());
            if (want.equals(cn)) return true;
        }
        return false;
    }

    /** Otomatik onayı uygulama kendisi geri açabilir mi (izin box-kurulum.sh ile bir kez verilir) */
    static boolean canRepairAccessibility(Context c) {
        return c.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * Otomatik onay kapandıysa (güncelleme, çökme) geri açar. Ayarda açık görünüp çalışmıyorsa önce listeden çıkarılır,
     * sonraki turda yeniden eklenir: Android çökmüş hizmeti ancak böyle yeniden başlatıyor. Diğer uygulamaların hizmetlerine dokunmaz.
     */
    static void repairAccessibility(Context c) {
        if (AutoConfirmService.instance != null || !canRepairAccessibility(c)) return;
        ComponentName own = new ComponentName(c, AutoConfirmService.class);
        String list = Settings.Secure.getString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        StringBuilder others = new StringBuilder();
        boolean listed = false;
        for (String s : (list == null ? "" : list).split(":")) {
            if (s.trim().isEmpty()) continue;
            if (own.equals(ComponentName.unflattenFromString(s.trim()))) { listed = true; continue; }
            others.append(others.length() > 0 ? ":" : "").append(s.trim());
        }
        String next = listed ? others.toString() : others + (others.length() > 0 ? ":" : "") + own.flattenToString();
        Settings.Secure.putString(c.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next);
        if (!listed) Settings.Secure.putInt(c.getContentResolver(), Settings.Secure.ACCESSIBILITY_ENABLED, 1);
        android.util.Log.i("TeslaPlayerBox", "Otomatik onay " + (listed ? "çalışmıyordu, yeniden açılacak" : "geri açıldı"));
    }

    static boolean hasBluetoothPerm(Context c) {
        if (Build.VERSION.SDK_INT < 31) return true;
        return c.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
                && c.checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
                && c.checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED;
    }

    /** Tek seferlik izinler (sıra kurulum ekranındakiyle aynı) */
    static JSONArray permissions(Context c) throws Exception {
        JSONArray a = new JSONArray();
        a.put(perm("storage", "Dosya erişimi (dahili hafıza + SD kart)", hasStorage(c)));
        a.put(perm("writeSettings", "Sistem ayarlarını değiştirme (hotspot)", Hotspot.canWriteSettings(c)));
        a.put(perm("battery", "Pil optimizasyonu kapalı", ignoresBattery(c)));
        a.put(perm("notifications", "Bildirim izni", hasNotifications(c)));
        a.put(perm("home", "Ana ekran (açılışta ilk bu uygulama)", isHome(c)));
        a.put(perm("overlay", "Diğer uygulamaların üzerinde gösterme", canOverlay(c)));
        // Ayarlarda açık görünüp hizmet çalışmıyor olabilir (Android çökmüş hizmeti yeniden başlatmıyor): ikisine de bak
        boolean accOn = accessibilityOn(c), accRun = AutoConfirmService.instance != null;
        a.put(perm("accessibility", accOn && !accRun ? "Otomatik onay (erişilebilirlik): ayarda açık ama ÇALIŞMIYOR – kapatıp yeniden açın"
                : "Otomatik onay (erişilebilirlik hizmeti)", accOn && accRun));
        a.put(perm("carAddress", "Tesla adresi (yerel VPN izni)", CarAddressVpn.isUp()));
        if (Gps.supported(c)) a.put(perm("gps", "Konum izni, her zaman (dashcam: araç hareketli mi)", Gps.hasPermission(c) && Gps.hasBackground(c)));
        a.put(perm("bluetooth", "Bluetooth izni", hasBluetoothPerm(c)));
        return a;
    }

    private static JSONObject perm(String id, String label, boolean ok) throws Exception {
        return new JSONObject().put("id", id).put("label", label).put("ok", ok);
    }

    static JSONObject build(Context c) throws Exception {
        JSONObject o = new JSONObject();
        o.put("version", BuildConfig.VERSION_NAME);
        o.put("versionCode", BuildConfig.VERSION_CODE);
        o.put("android", Build.VERSION.RELEASE);
        o.put("sdk", Build.VERSION.SDK_INT);
        o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
        o.put("permissions", permissions(c));

        JSONObject hs = new JSONObject();
        Boolean on = Hotspot.isEnabled(c);
        hs.put("enabled", on == null ? JSONObject.NULL : on);
        String ip = Util.hotspotAddress();
        hs.put("address", ip == null ? JSONObject.NULL : ip);
        hs.put("auto", Prefs.autoHotspot(c));
        hs.put("lastResult", Prefs.lastHotspotResult(c));
        o.put("hotspot", hs);
        o.put("car", CarAddressVpn.status());

        JSONArray ips = new JSONArray();
        for (String[] x : Util.ipv4Addresses()) ips.put(new JSONObject().put("iface", x[0]).put("ip", x[1]));
        o.put("addresses", ips);

        JSONObject up = new JSONObject();
        up.put("pending", Prefs.pendingUpdate(c));
        up.put("lastCheck", Prefs.lastUpdateCheck(c));
        up.put("silentPossible", Build.VERSION.SDK_INT >= 31);
        o.put("update", up);

        o.put("bluetooth", Bt.status(c));
        o.put("autoConfirm", Expect.what());
        o.put("rebootError", AutoConfirmService.rebootError);
        return o;
    }
}
