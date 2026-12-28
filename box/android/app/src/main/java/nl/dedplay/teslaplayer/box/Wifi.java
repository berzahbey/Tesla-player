package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.SupplicantState;
import android.net.wifi.WifiConfiguration;
import android.net.wifi.WifiManager;
import android.net.wifi.WifiNetworkSuggestion;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;

/**
 * Kutunun internete çıktığı Wi-Fi ağları (ev, iPhone hotspot'u, 4G modem, otel).
 * Ağ, Android'in kendi kayıtlı ağlarına eklenir: kutu her açılışta (elektriğe takılınca) kendiliğinden bağlanır.
 *  - Android 11+: sistemin "Bu ağ kaydedilsin mi?" penceresi açılır, Otomatik onay "Kaydet"e basar
 *  - Android 10: ağ "önerilen ağ" olarak eklenir (ilk seferde bildirimden onay gerekebilir)
 *  - Android 9 ve öncesi: ağ doğrudan kaydedilir
 */
final class Wifi {
    private static final String TAG = "TeslaPlayerBox";
    private Wifi() {}

    private static WifiManager wm(Context c) {
        return (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
    }

    static String save(Context ctx, String ssid, String pass) throws Exception {
        Context c = ctx.getApplicationContext();
        ssid = ssid == null ? "" : ssid.trim();
        if (ssid.isEmpty()) throw new Exception("Ağ adı boş");
        if (pass == null) pass = "";
        if (!pass.isEmpty() && pass.length() < 8) throw new Exception("Wi-Fi şifresi en az 8 karakter olmalı");
        WifiManager wm = wm(c);
        try { if (!wm.isWifiEnabled() && Build.VERSION.SDK_INT < 29) wm.setWifiEnabled(true); } catch (Throwable ignored) {}
        String result;
        if (Build.VERSION.SDK_INT >= 30) {
            WifiNetworkSuggestion.Builder b = new WifiNetworkSuggestion.Builder().setSsid(ssid);
            if (!pass.isEmpty()) b.setWpa2Passphrase(pass);
            ArrayList<WifiNetworkSuggestion> list = new ArrayList<>(Collections.singletonList(b.build()));
            Intent i = new Intent(Settings.ACTION_WIFI_ADD_NETWORKS)
                    .putParcelableArrayListExtra(Settings.EXTRA_WIFI_NETWORK_LIST, list)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Expect.set("wifi", 30_000);
            c.startActivity(i);
            result = "Kaydediliyor (Otomatik onay \"Kaydet\"e basar; açık değilse Ekran'dan Kaydet'e dokun)";
        } else if (Build.VERSION.SDK_INT == 29) {
            WifiNetworkSuggestion.Builder b = new WifiNetworkSuggestion.Builder().setSsid(ssid).setIsAppInteractionRequired(false);
            if (!pass.isEmpty()) b.setWpa2Passphrase(pass);
            int st = wm.addNetworkSuggestions(Collections.singletonList(b.build()));
            if (st != WifiManager.STATUS_NETWORK_SUGGESTIONS_SUCCESS && st != WifiManager.STATUS_NETWORK_SUGGESTIONS_ERROR_ADD_DUPLICATE)
                throw new Exception("Android ağı kabul etmedi (kod " + st + ")");
            result = "Eklendi (ilk seferde kutuda çıkan bildirimden izin ver)";
        } else {
            WifiConfiguration wc = new WifiConfiguration();
            wc.SSID = "\"" + ssid + "\"";
            if (pass.isEmpty()) wc.allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE);
            else wc.preSharedKey = "\"" + pass + "\"";
            int id = wm.addNetwork(wc);
            if (id < 0) throw new Exception("Android ağı kaydetmedi");
            wm.enableNetwork(id, false);
            wm.saveConfiguration();
            result = "Kaydedildi";
        }
        remember(c, ssid);
        Log.i(TAG, "Wi-Fi ağı: " + ssid + " – " + result);
        return result;
    }

    // Kutu ayarları sayfasında göstermek için ağ adlarını sakla (Android 10+ uygulamaya kayıtlı ağları göstermiyor)
    private static void remember(Context c, String ssid) {
        JSONArray a = list(c), out = new JSONArray();
        out.put(ssid);
        for (int i = 0; i < a.length(); i++) if (!ssid.equals(a.optString(i))) out.put(a.optString(i));
        Prefs.get(c).edit().putString("wifiNets", out.toString()).apply();
    }

    static JSONArray list(Context c) {
        try { return new JSONArray(Prefs.get(c).getString("wifiNets", "[]")); } catch (Throwable t) { return new JSONArray(); }
    }

    static void forget(Context c, String ssid) {
        JSONArray a = list(c), out = new JSONArray();
        for (int i = 0; i < a.length(); i++) if (!a.optString(i).equals(ssid)) out.put(a.optString(i));
        Prefs.get(c).edit().putString("wifiNets", out.toString()).apply();
    }

    /** Wi-Fi ile (hotspot değil, istemci olarak) bir ağa bağlı mı */
    static boolean connected(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    /** Bağlı değilse Wi-Fi'yi dürt: açık değilse aç (eski Android), ağları taratır, yeniden bağlanmayı dener */
    static void nudge(Context c) {
        WifiManager wm = wm(c);
        try {
            if (!wm.isWifiEnabled() && Build.VERSION.SDK_INT < 29) wm.setWifiEnabled(true);
            wm.startScan();
            if (Build.VERSION.SDK_INT < 29) wm.reconnect();
        } catch (Throwable t) {
            Log.w(TAG, "Wi-Fi dürtme: " + t.getMessage());
        }
    }

    /**
     * Bu kutu aynı anda Wi-Fi ağına bağlanıp hotspot açamıyor (denendi: Android "Hata" veriyor).
     * Wi-Fi açılmışsa kapatılır: Android 10+ uygulamaya bunu doğrudan yaptırmıyor, Wi-Fi paneli açılır ve
     * Otomatik onay (erişilebilirlik) Wi-Fi anahtarını kapatır.
     */
    static String turnOffViaUi(Context ctx) { return switchViaUi(ctx, false); }
    static String turnOnViaUi(Context ctx) { return switchViaUi(ctx, true); }

    private static String switchViaUi(Context ctx, boolean on) {
        Context c = ctx.getApplicationContext();
        if (Build.VERSION.SDK_INT < 29) {
            try { wm(c).setWifiEnabled(on); return on ? "Wi-Fi açıldı" : "Wi-Fi kapatıldı"; } catch (Throwable ignored) {}
        }
        if (AutoConfirmService.instance == null) return "Otomatik onay kapalı: Wi-Fi " + (on ? "açılamadı" : "kapatılamadı");
        try {
            Intent i = new Intent(Build.VERSION.SDK_INT >= 29 ? Settings.Panel.ACTION_WIFI : Settings.ACTION_WIFI_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Expect.set(on ? "wifion" : "wifioff", 15_000);
            c.startActivity(i);
            return on ? "Wi-Fi açılıyor" : "Wi-Fi kapatılıyor";
        } catch (Throwable t) {
            Expect.clear();
            return "Wi-Fi paneli açılamadı: " + t.getMessage();
        }
    }

    /**
     * Kameranın ağına bağlan: Android internetsiz ağa kendiliğinden dönmüyor ("Otomatik olarak bağlanmayacak") ve
     * uygulamaların kayıtlı ağa bağlanmasına izin vermiyor. Elle yapılan taklit edilir: Wi-Fi ayarları açılır,
     * Otomatik onay listede "Botslab…" satırına basar ve ayarları kapatır. Görünmüyorsa 15 sn sonra kapatılır.
     */
    static String tapCamera(Context ctx) {
        Context c = ctx.getApplicationContext();
        if (AutoConfirmService.instance == null) return "Otomatik onay kapalı";
        try {
            Expect.set("wificam", 15_000);
            c.startActivity(new Intent(Settings.ACTION_WIFI_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
            return "Wi-Fi listesinde kamera aranıyor";
        } catch (Throwable t) {
            Expect.clear();
            return "Wi-Fi ayarları açılamadı: " + t.getMessage();
        }
    }

    static boolean isOn(Context c) {
        try { return wm(c).isWifiEnabled(); } catch (Throwable t) { return false; }
    }

    /** Android şu an bir ağa bağlanmaya çalışıyor mu (şifre doğrulanıyor / el sıkışma) */
    static boolean connecting(Context c) {
        try {
            SupplicantState st = wm(c).getConnectionInfo().getSupplicantState();
            return st == SupplicantState.AUTHENTICATING || st == SupplicantState.ASSOCIATING || st == SupplicantState.ASSOCIATED
                    || st == SupplicantState.FOUR_WAY_HANDSHAKE || st == SupplicantState.GROUP_HANDSHAKE;
        } catch (Throwable t) { return false; }
    }

    /** Wi-Fi üzerinden gerçekten internete çıkılıyor mu (Android'in doğruladığı bağlantı) */
    static boolean hasInternet(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                        && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }


    static JSONObject status(Context c) throws Exception {
        WifiManager wm = wm(c);
        return new JSONObject().put("enabled", wm.isWifiEnabled()).put("connected", connected(c)).put("internet", hasInternet(c))
                .put("networks", list(c))
                .put("camSeen", Prefs.camSeen(c)).put("camAuto", Prefs.camAuto(c)).put("camBoth", Prefs.camBoth(c)).put("onCamera", connected(c) && CamRelay.onCameraNet())
                .put("camSearching", KeeperService.camSearching())
                .put("camLog", KeeperService.camLog())
                .put("android", Build.VERSION.SDK_INT);
    }
}
