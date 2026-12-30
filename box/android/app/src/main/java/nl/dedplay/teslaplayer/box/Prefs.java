package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.content.SharedPreferences;

/** Küçük kalıcı ayarlar (cihazın kendi tarafı; Player ayarları Node tarafında saklanır). */
final class Prefs {
    private Prefs() {}

    static SharedPreferences get(Context c) {
        return c.getSharedPreferences("box", Context.MODE_PRIVATE);
    }

    /** Hotspot kapanınca uygulama kendisi yeniden açsın mı (varsayılan: evet) */
    static boolean autoHotspot(Context c) {
        return true;   // hotspot her zaman açık (kapatma seçeneği kaldırıldı)
    }

    static void setAutoHotspot(Context c, boolean v) {
        /* artık kullanılmıyor */
    }

    /** Box Wi-Fi'ı hotspot için kendisi kapattı mı (açılışta yeniden açıp kayıtlı ağları dener) */
    static boolean wifiAutoOff(Context c) { return get(c).getBoolean("wifiAutoOff", false); }
    static void setWifiAutoOff(Context c, boolean v) { get(c).edit().putBoolean("wifiAutoOff", v).apply(); }

    /** Kutu kameranın Wi-Fi'ına en az bir kez bağlandı mı (bağlanınca KeeperService işaretler) */
    static boolean camSeen(Context c) { return get(c).getBoolean("camSeen", false); }
    static void setCamSeen(Context c, boolean v) { get(c).edit().putBoolean("camSeen", v).apply(); }

    /** Kamera daha önce görüldüyse Wi-Fi'ına kendiliğinden bağlanılsın mı (Box > Dashcam'den kapatılır) */
    static boolean camAuto(Context c) { return get(c).getBoolean("camAuto", true); }
    static void setCamAuto(Context c, boolean v) { get(c).edit().putBoolean("camAuto", v).apply(); }

    /** Kamera Wi-Fi'ı ile hotspot birlikte açık kalabildi mi: "" (henüz denenmedi), "evet", "hayır" (son denemenin sonucu) */
    static String camBoth(Context c) { return get(c).getString("camBoth", ""); }
    static void setCamBoth(Context c, String v) { if (!v.equals(camBoth(c))) get(c).edit().putString("camBoth", v).apply(); }

    /** Tesla'nın açabildiği ek adres (CarAddressVpn) istensin mi; açılması için ayrıca Android'in VPN izni gerekir */
    static boolean carAddress(Context c) { return get(c).getBoolean("carAddress", true); }
    static void setCarAddress(Context c, boolean v) { get(c).edit().putBoolean("carAddress", v).apply(); }

    /** Son hotspot denemesinin sonucu (kurulum ekranında gösterilir) */
    static String lastHotspotResult(Context c) {
        return get(c).getString("hotspotResult", "");
    }

    static void setLastHotspotResult(Context c, String v) {
        get(c).edit().putString("hotspotResult", v).apply();
    }

    /** GitHub'da bulunan, henüz kurulmamış daha yeni sürüm (0 = yok) */
    static int pendingUpdate(Context c) {
        return get(c).getInt("pendingUpdate", 0);
    }

    static void setPendingUpdate(Context c, int code) {
        get(c).edit().putInt("pendingUpdate", code).apply();
    }

    /** Bulunan ama izleme/sürüş yüzünden bekletilen kendiliğinden kurulum (0: yok) */
    static int updateWaiting(Context c) { return get(c).getInt("updateWaiting", 0); }
    static void setUpdateWaiting(Context c, int code) { get(c).edit().putInt("updateWaiting", code).apply(); }

    static long lastUpdateCheck(Context c) {
        return get(c).getLong("lastUpdateCheck", 0);
    }

    static void setLastUpdateCheck(Context c, long t) {
        get(c).edit().putLong("lastUpdateCheck", t).apply();
    }
}
