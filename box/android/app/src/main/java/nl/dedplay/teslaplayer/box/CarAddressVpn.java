package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.content.Intent;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.system.OsConstants;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Tesla'nın tarayıcısı özel ağ adreslerini (192.168.x.x, 10.x.x.x, 172.16-31.x.x) açmıyor; hotspot adresi
 * (192.168.43.1) bu yüzden Mac'te açılıp arabada açılmıyor. Bu hizmet kutuya özel ağ sayılmayan ek adresler verir:
 * Tesla hotspot'a bağlıyken http://100.99.9.9:8080 doğrudan kutuya gelir, internet gerekmez.
 *
 * Android'de root olmadan adres eklemenin tek yolu yerel VPN arayüzü. Hiçbir sunucuya bağlanmaz, hiçbir trafiği
 * taşımaz: rota eklenmez, yalnızca bu uygulama kapsamdadır; SIM, tünel ve diğer uygulamalar eskisi gibi çalışır.
 */
public class CarAddressVpn extends VpnService {
    private static final String TAG = "TeslaPlayerBox";
    /** İlki asıl adres; Tesla onu açmazsa diğerleri denenir */
    static final String[] ADDRS = { "100.99.9.9", "192.0.0.100", "7.7.7.7" };

    private static volatile ParcelFileDescriptor tun;
    private static volatile String error = "";
    // Başka bir VPN uygulaması devraldıysa onunla çekişme; Box yeniden başlayınca ya da düğmeye basılınca tekrar açılır
    private static volatile boolean revoked = false;

    static boolean isUp() { return tun != null; }

    static boolean isCarAddress(String ip) {
        for (String a : ADDRS) if (a.equals(ip)) return true;
        return false;
    }

    /** Tesla tarayıcısına yazılacak adres; ek adres kapalıysa hotspot adresi (hotspot da yoksa null) */
    static String addressForCar() {
        return isUp() ? ADDRS[0] : Util.hotspotAddress();
    }

    /** Bekçi her turda çağırır: izin daha önce verildiyse adresi açar, pencere göstermez. */
    static void ensure(Context c) {
        if (isUp() || revoked || !Prefs.carAddress(c)) return;
        try {
            if (VpnService.prepare(c) != null) return;   // izin henüz verilmedi (ya da başka VPN seçildi)
            c.startService(new Intent(c, CarAddressVpn.class));
        } catch (Throwable t) {
            error = "Açılamadı: " + t.getMessage();
            Log.w(TAG, "Tesla adresi", t);
        }
    }

    /** Düğmeyle açma: gerekirse Android'in VPN izin penceresi çıkar, Otomatik onay basar. */
    static String enable(Context c) {
        revoked = false;
        error = "";
        Prefs.setCarAddress(c, true);
        if (isUp()) return "Tesla adresi zaten açık";
        Expect.set("vpn", 30_000);
        c.startActivity(new Intent(c, CarAddressPermActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        return "Açılıyor… Kutunun ekranında VPN izni sorulursa Tamam'a basın (Otomatik onay açıksa kendisi basar)";
    }

    static String disable(Context c) {
        Prefs.setCarAddress(c, false);
        closeTun();
        c.stopService(new Intent(c, CarAddressVpn.class));
        return "Tesla adresi kapatıldı";
    }

    static void failed(String why) {
        error = why;
        Expect.clear();
        Log.w(TAG, "Tesla adresi: " + why);
    }

    static JSONObject status() throws Exception {
        JSONArray all = new JSONArray();
        for (String a : ADDRS) all.put(a);
        return new JSONObject().put("up", isUp()).put("addresses", all).put("error", error);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Sistem hizmeti kendisi yeniden başlatırsa (intent yok) ayarı da denetle
        if (!isUp() && Prefs.carAddress(this)) open();
        if (!isUp()) stopSelf();
        return isUp() ? START_STICKY : START_NOT_STICKY;
    }

    private void open() {
        // Android 13+ (yeni sistem güncellemeleri), VPN adresine başka arayüzden (hotspot) gelen paketi atıyor; adres
        // birden çok kez tanımlıysa bu kural kurulmuyor. Bu yüzden her adres iki ayrı ağ boyuyla (/31 ve /32) eklenir.
        // Sıra önemli: Linux önce /32 eklenirse aynı adresi ikinci kez kabul etmiyor. Kabul etmeyen cihazda sade hali denenir.
        Throwable last = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            try {
                Builder b = builder();
                int count = attempt < 2 ? ADDRS.length : 1;
                for (int i = 0; i < count; i++) {
                    if (attempt == 0) b.addAddress(ADDRS[i], 31);
                    b.addAddress(ADDRS[i], 32);
                }
                ParcelFileDescriptor p = b.establish();
                if (p == null) { failed("VPN izni yok"); return; }
                tun = p;
                error = "";
                Log.i(TAG, "Tesla adresi açık: " + ADDRS[0] + " (deneme " + (attempt + 1) + ")");
                return;
            } catch (Throwable t) {
                last = t;
                Log.w(TAG, "Tesla adresi, deneme " + (attempt + 1), t);
            }
        }
        failed("Android adresi kabul etmedi: " + last.getMessage());
    }

    private Builder builder() throws Exception {
        Builder b = new Builder();
        b.setSession("Tesla Player Box – Tesla adresi")
                .setMtu(1500)
                .addAllowedApplication(getPackageName())   // diğer uygulamalar VPN görmesin
                .allowBypass()                             // CamRelay kamerayı Wi-Fi ağına bağlayabilsin
                .allowFamily(OsConstants.AF_INET)          // yoksa Android bu uygulamanın IPv6'sını kapatıyor
                .allowFamily(OsConstants.AF_INET6);
        if (Build.VERSION.SDK_INT >= 29) b.setMetered(false);
        return b;
    }

    private static synchronized void closeTun() {
        ParcelFileDescriptor p = tun;
        tun = null;
        if (p != null) try { p.close(); } catch (Throwable ignored) {}
    }

    @Override
    public void onRevoke() {
        revoked = true;
        closeTun();
        failed("Android VPN iznini başka bir uygulamaya verdi");
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        closeTun();
        super.onDestroy();
    }
}
