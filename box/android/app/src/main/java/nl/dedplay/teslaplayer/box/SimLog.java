package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.TrafficStats;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.provider.Settings;
import android.telephony.PhoneStateListener;
import android.telephony.ServiceState;
import android.telephony.SignalStrength;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * SIM verisi neden gidiyor: kopma anında şebeke kaydı, 4G/3G, sinyal ve gönderim hızı diske yazılır (/sim.html).
 * Yalnızca dinler; mobil veriye, hotspot'a ya da uçak moduna dokunmaz. Telefon izni yoksa yalnızca verinin
 * gidip geldiği yazılır. Hücre kimliği, operatör ya da numara yazılmaz. Buradaki hiçbir hata dışarı çıkmaz.
 */
final class SimLog {
    private static final String TAG = KeeperService.TAG;
    private static final int MAX = 256 * 1024;
    private static final Pattern REJECT = Pattern.compile("rejectCause=(\\d+)");

    private static final Pattern DATA_REG = Pattern.compile("mDataRegState=(\\d)");

    private static Handler handler;
    private static Context app;
    private static boolean netOn = false;
    private static TelephonyManager tm;
    private static PhoneStateListener phone;
    private static int phoneSub;

    // Yalnızca "sim" iş parçacığında değişir
    private static final HashSet<Network> nets = new HashSet<>();
    private static long lostAt = 0;
    private static String service = "", data = "", signal = "", switches = "", up = "";
    private static long txBytes = -1, txAt = 0;

    private SimLog() {}

    static boolean hasPermission(Context c) {
        return c.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED;
    }

    /** Bekçi her turda (30 sn) çağırır; iş kendi iş parçacığında yapılır */
    static synchronized void tick(Context c) {
        try {
            if (handler == null) {
                app = c.getApplicationContext();
                if (!app.getPackageManager().hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) return;
                HandlerThread t = new HandlerThread("sim", android.os.Process.THREAD_PRIORITY_BACKGROUND);
                t.start();
                handler = new Handler(t.getLooper());
                handler.post(() -> write("--- Bekçi başladı (" + BuildConfig.VERSION_NAME + ", telefon izni " + (hasPermission(app) ? "var" : "yok") + ")"));
            }
            handler.post(SimLog::round);
        } catch (Throwable t) { Log.w(TAG, "SIM günlüğü", t); }
    }

    private static void round() {
        try { upload(); } catch (Throwable ignored) {}
        try { listenNet(); } catch (Throwable t) { Log.w(TAG, "SIM günlüğü: ağ", t); }
        try { listenPhone(); } catch (Throwable t) { Log.w(TAG, "SIM günlüğü: telefon", t); }
        try { readSwitches(); } catch (Throwable ignored) {}
    }

    /** SIM'den son turdaki ortalama gönderim: kopma yoğun gönderimden sonra mı geliyor */
    private static void upload() {
        long b = TrafficStats.getMobileTxBytes(), now = SystemClock.elapsedRealtime();
        if (txBytes >= 0 && b >= txBytes && now - txAt > 5000) up = String.format(Locale.ROOT, "%.1f Mbit/s", (b - txBytes) * 8 / 1000.0 / (now - txAt));
        txBytes = b;
        txAt = now;
    }

    /** İzin istemez. registerNetworkCallback yalnızca izler, ağı açık tutmaz */
    private static void listenNet() {
        if (netOn) return;
        ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkRequest req = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build();
        cm.registerNetworkCallback(req, new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network n) { handler.post(() -> net(n, true)); }
            @Override public void onLost(Network n) { handler.post(() -> net(n, false)); }
        });
        netOn = true;
    }

    private static void net(Network n, boolean on) {
        boolean had = !nets.isEmpty();
        if (on) nets.add(n); else nets.remove(n);
        if (had == !nets.isEmpty()) return;
        long now = SystemClock.elapsedRealtime();
        if (on) {
            write("SIM VERİSİ VAR" + (lostAt == 0 ? "" : " (" + span(now - lostAt) + " sonra)") + state());
            lostAt = 0;
        } else {
            lostAt = now;
            write("SIM VERİSİ GİTTİ" + state() + (up.isEmpty() ? "" : " · önceki gönderim " + up));
        }
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private static void listenPhone() {
        if (!hasPermission(app)) return;
        int sub = SubscriptionManager.getDefaultDataSubscriptionId();
        if (phone != null && sub == phoneSub) return;
        if (phone != null) { try { tm.listen(phone, PhoneStateListener.LISTEN_NONE); } catch (Throwable ignored) {} phone = null; }
        TelephonyManager t = (TelephonyManager) app.getSystemService(Context.TELEPHONY_SERVICE);
        if (sub != SubscriptionManager.INVALID_SUBSCRIPTION_ID) t = t.createForSubscriptionId(sub);
        // Bu iş parçacığında kurulduğu için olaylar da burada gelir
        PhoneStateListener l = new PhoneStateListener() {
            @Override public void onServiceStateChanged(ServiceState s) { try { onService(s); } catch (Throwable ignored) {} }
            @Override public void onDataConnectionStateChanged(int state, int type) { try { onData(state, type); } catch (Throwable ignored) {} }
            @Override public void onSignalStrengthsChanged(SignalStrength s) { try { signal = signal(s); } catch (Throwable ignored) {} }
        };
        t.listen(l, PhoneStateListener.LISTEN_SERVICE_STATE | PhoneStateListener.LISTEN_DATA_CONNECTION_STATE | PhoneStateListener.LISTEN_SIGNAL_STRENGTHS);
        tm = t;
        phone = l;
        phoneSub = sub;
        write("Şebeke dinleniyor");
    }

    private static void onService(ServiceState s) {
        String[] names = { "kayıtlı", "KAYITLI DEĞİL", "yalnızca acil arama", "radyo kapalı (uçak modu?)" };
        int st = s.getState();
        String v = st >= 0 && st < names.length ? names[st] : "durum " + st;
        String text = s.toString(), r = reject(text);
        // getState() ses kaydıdır; veri kaydı ayrıca düşebilir
        Matcher d = DATA_REG.matcher(text);
        if (d.find() && !d.group(1).equals(String.valueOf(st))) v += "0".equals(d.group(1)) ? " · veri kaydı var" : " · VERİ KAYDI YOK";
        if (!r.isEmpty()) v += " · şebeke ret kodu " + r;
        if (v.equals(service)) return;
        service = v;
        write("Şebeke" + state());
    }

    /** Şebekenin ret kodu (3GPP) yalnızca ServiceState'in metninde görünür; metnin kendisi yazılmaz (hücre bilgisi içerebilir) */
    static String reject(String text) {
        StringBuilder b = new StringBuilder();
        Matcher m = REJECT.matcher(text);
        while (m.find()) {
            String c = m.group(1);
            if (!"0".equals(c) && !("," + b + ",").contains("," + c + ",")) b.append(b.length() > 0 ? "," : "").append(c);
        }
        return b.toString();
    }

    private static void onData(int state, int type) {
        String[] names = { "veri kopuk", "veri bağlanıyor", "veri bağlı", "veri askıda", "veri kapanıyor" };
        String v = (state >= 0 && state < names.length ? names[state] : "veri durumu " + state) + (type == 0 ? "" : " " + gen(type));
        if (v.equals(data)) return;
        data = v;
        write("Veri" + state());
    }

    static String gen(int t) {
        switch (t) {
            case TelephonyManager.NETWORK_TYPE_GPRS: case TelephonyManager.NETWORK_TYPE_EDGE: case TelephonyManager.NETWORK_TYPE_GSM: return "2G";
            case TelephonyManager.NETWORK_TYPE_UMTS: case TelephonyManager.NETWORK_TYPE_HSDPA: case TelephonyManager.NETWORK_TYPE_HSUPA:
            case TelephonyManager.NETWORK_TYPE_HSPA: case TelephonyManager.NETWORK_TYPE_HSPAP: case TelephonyManager.NETWORK_TYPE_TD_SCDMA: return "3G";
            case TelephonyManager.NETWORK_TYPE_LTE: case 19: return "4G";   // 19: LTE_CA
            case TelephonyManager.NETWORK_TYPE_NR: return "5G";
            default: return "tür " + t;
        }
    }

    private static String signal(SignalStrength s) {
        String v = s.getLevel() + "/4";
        if (Build.VERSION.SDK_INT >= 29) for (android.telephony.CellSignalStrength c : s.getCellSignalStrengths()) {
            int d = c.getDbm();
            if (d < 0 && d > -160) { v += " (" + d + " dBm)"; break; }
        }
        return v;
    }

    /** Uçak modu ya da mobil veri elle mi kapatıldı */
    private static void readSwitches() {
        String v = Settings.Global.getInt(app.getContentResolver(), Settings.Global.AIRPLANE_MODE_ON, 0) != 0 ? "uçak modu AÇIK" : "uçak modu kapalı";
        if (Build.VERSION.SDK_INT >= 26 && hasPermission(app) && tm != null) v += tm.isDataEnabled() ? " · mobil veri açık" : " · mobil veri KAPALI";
        if (v.equals(switches)) return;
        switches = v;
        write("Ayar: " + v);
    }

    private static String state() {
        String b = "";
        for (String x : new String[]{ service, data, signal.isEmpty() ? "" : "sinyal " + signal }) if (!x.isEmpty()) b += " · " + x;
        return b;
    }

    static String span(long ms) {
        long s = Math.round(ms / 1000.0);
        return s < 60 ? s + " sn" : s / 60 + " dk " + s % 60 + " sn";
    }

    // ---- Dosya: kutu yeniden başlasa da kalır, 256 KB'ı geçince eski yarısı silinir ----
    private static File file(Context c) { return new File(c.getFilesDir(), "sim-gunlugu.txt"); }

    private static synchronized void write(String text) {
        try {
            File f = file(app);
            if (f.length() > MAX) {
                String old = read(f);
                int cut = old.indexOf('\n', old.length() / 2);
                try (FileOutputStream o = new FileOutputStream(f)) { o.write(old.substring(cut + 1).getBytes(StandardCharsets.UTF_8)); }
            }
            String line = new SimpleDateFormat("dd.MM HH:mm:ss", Locale.ROOT).format(new Date()) + "  " + text + "\n";
            try (FileOutputStream o = new FileOutputStream(f, true)) { o.write(line.getBytes(StandardCharsets.UTF_8)); }
        } catch (Throwable t) { Log.w(TAG, "SIM günlüğü yazılamadı", t); }
    }

    private static String read(File f) throws Exception {
        if (!f.exists()) return "";
        try (InputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
            return new String(b.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    static synchronized JSONObject status(Context c) throws Exception {
        return new JSONObject().put("permission", hasPermission(c)).put("log", read(file(c)));
    }

    /** /sim.html'deki "Telefon iznini ver" (Otomatik onay basar) */
    static String ask(Context c) {
        if (hasPermission(c)) return "Telefon izni zaten var";
        c.startActivity(new Intent(c, SimPermActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        return "Telefon izni isteniyor, birkaç saniye sürer";
    }
}
