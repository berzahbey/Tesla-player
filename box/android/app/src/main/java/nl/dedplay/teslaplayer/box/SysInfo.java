package nl.dedplay.teslaplayer.box;

import android.app.ActivityManager;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.TrafficStats;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.SystemClock;

import org.json.JSONObject;

/** Box sayfasının sol sütunu: ağ trafiği (cihazın tamamı), RAM, çalışma süresi, internet bağlantı türü. */
final class SysInfo {
    private SysInfo() {}

    static JSONObject build(Context c) throws Exception {
        JSONObject o = new JSONObject();
        o.put("rx", TrafficStats.getTotalRxBytes()).put("tx", TrafficStats.getTotalTxBytes());
        o.put("mobileRx", TrafficStats.getMobileRxBytes()).put("mobileTx", TrafficStats.getMobileTxBytes());
        o.put("ts", SystemClock.elapsedRealtime());
        o.put("uptime", SystemClock.elapsedRealtime() / 1000);
        try {
            ActivityManager am = (ActivityManager) c.getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            o.put("memTotal", mi.totalMem).put("memAvail", mi.availMem);
        } catch (Throwable ignored) {}
        // İnternet: hangi yoldan (telefon hotspot'u / Wi-Fi, SIM, kablo)
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            Network n = Build.VERSION.SDK_INT >= 23 ? cm.getActiveNetwork() : null;
            NetworkCapabilities nc = n != null ? cm.getNetworkCapabilities(n) : null;
            if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) nc = underVpn(cm);
            String via = "yok";
            if (nc != null) {
                if (nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) via = "wifi";
                else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) via = "mobil";
                else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) via = "kablo";
                else via = "diğer";
                o.put("internet", nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED));
                o.put("metered", !nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED));   // telefon hotspot'u gibi kotalı ağ
                o.put("downKbps", nc.getLinkDownstreamBandwidthKbps()).put("upKbps", nc.getLinkUpstreamBandwidthKbps());
            } else {
                o.put("internet", false);
            }
            o.put("via", via);
        } catch (Throwable ignored) {}
        try {
            WifiManager wm = (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            //noinspection deprecation
            WifiInfo wi = wm.getConnectionInfo();
            if (wi != null && wi.getNetworkId() != -1) {
                o.put("wifiLinkMbps", wi.getLinkSpeed()).put("wifiRssi", wi.getRssi());
            }
        } catch (Throwable ignored) {}
        return o;
    }

    /** Tesla adresi (yerel VPN) açıkken bu uygulamanın etkin ağı VPN görünür: asıl internet ağını bul */
    private static NetworkCapabilities underVpn(ConnectivityManager cm) {
        NetworkCapabilities best = null;
        int bestScore = -1;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities nc = cm.getNetworkCapabilities(n);
            if (nc == null || nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                    || !nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue;
            int score = (nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? 2 : 0)
                    + (nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? 0 : 1);
            if (score > bestScore) { bestScore = score; best = nc; }
        }
        return best;
    }
}
