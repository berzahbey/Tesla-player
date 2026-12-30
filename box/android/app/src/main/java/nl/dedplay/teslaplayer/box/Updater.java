package nl.dedplay.teslaplayer.box;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Güncelleme: GitHub'daki "Releases" bölümünden en yeni "box-vNN" sürümünün APK'sını bulur ve kurar.
 * Kutu SIM interneti ile GitHub'a ulaşır.
 */
final class Updater {
    static final String REPO = "berzahbey/Tesla-player";
    static final String TAG_PREFIX = "box-v";
    static final String ACTION_STATUS = "nl.dedplay.teslaplayer.box.INSTALL_STATUS";

    static final class Release {
        int code;
        String name;
        String apkUrl;
        long size;
    }

    interface Progress {
        void onProgress(int percent);
    }

    private Updater() {}

    private static HttpURLConnection open(String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", "TeslaPlayerBox/" + BuildConfig.VERSION_NAME);
        return c;
    }

    /** En yeni kutu sürümü (yoksa null). Ağ işlemi: ana iş parçacığında çağırmayın. */
    static Release latest() throws Exception {
        Release best = null;
        try { best = latestFromList(); } catch (Exception e) { android.util.Log.w("TeslaPlayerBox", "Sürüm listesi: " + e.getMessage()); }
        int from = Math.max(best != null ? best.code : 0, BuildConfig.VERSION_CODE) + 1;
        return probeNewer(TAG_PREFIX, "TeslaPlayerBox.apk", from, best);
    }

    /**
     * GitHub'ın sürüm listesi bazen yeni sürümü dakikalarca göstermiyor (ve saatte 60 sorgu sınırı var).
     * Bu yüzden listeden bulunan en yeni sürümden sonrakilerin indirme adresi de doğrudan yoklanır
     * (github.com indirme adresi: sorgu sınırı yok). Var olan sürüm 302 ile indirme sunucusuna yönlendirir.
     */
    private static Release probeNewer(String prefix, String apkName, int from, Release best) {
        int misses = 0;
        for (int n = Math.max(1, from); misses < 4 && n < from + 60; n++) {
            String url = "https://github.com/" + REPO + "/releases/download/" + prefix + n + "/" + apkName;
            HttpURLConnection c = null;
            try {
                c = open(url);
                c.setInstanceFollowRedirects(false);
                c.setRequestMethod("HEAD");
                int code = c.getResponseCode();
                if (code == 302 || code == 301 || code == 307 || code == 200) {
                    if (best == null || n > best.code) {
                        best = new Release();
                        best.code = n;
                        best.name = prefix + n;
                        best.apkUrl = url;
                        best.size = 0;
                    }
                    misses = 0;
                } else {
                    misses++;
                }
            } catch (Exception e) {
                misses++;
            } finally {
                if (c != null) c.disconnect();
            }
        }
        return best;
    }

    private static Release latestFromList() throws Exception {
        HttpURLConnection c = open("https://api.github.com/repos/" + REPO + "/releases?per_page=40");
        c.setRequestProperty("Accept", "application/vnd.github+json");
        int code = c.getResponseCode();
        if (code != 200) throw new IOException("GitHub yanıtı " + code);
        JSONArray arr;
        try (InputStream in = c.getInputStream()) {
            arr = new JSONArray(Util.readAll(in));
        }
        Release best = null;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject r = arr.getJSONObject(i);
            if (r.optBoolean("draft") || r.optBoolean("prerelease")) continue;
            String tag = r.optString("tag_name", "");
            if (!tag.startsWith(TAG_PREFIX)) continue;
            int v;
            try {
                v = Integer.parseInt(tag.substring(TAG_PREFIX.length()));
            } catch (NumberFormatException e) {
                continue;
            }
            JSONArray assets = r.optJSONArray("assets");
            if (assets == null) continue;
            for (int j = 0; j < assets.length(); j++) {
                JSONObject a = assets.getJSONObject(j);
                if (!a.optString("name", "").endsWith(".apk")) continue;
                if (best == null || v > best.code) {
                    best = new Release();
                    best.code = v;
                    best.name = r.optString("name", tag);
                    best.apkUrl = a.optString("browser_download_url", "");
                    best.size = a.optLong("size", 0);
                }
                break;
            }
        }
        return best;
    }

    /**
     * APK'yı indirip kurar. silent=true: kullanıcıya sormadan dener (Android 12+, uygulama kendi
     * kurduysa); onay gerekirse vazgeçer. silent=false: Android'in onay ekranı açılır (monitör bağlıyken).
     */
    static void install(Context ctx, Release r, Progress p, boolean silent) throws Exception { install(ctx, r, p, silent, null); }

    interface Gate { boolean open(); }

    /** gate: indirme bitince, kurmadan hemen önce sorulur; kapalıysa kurulmaz ve false döner */
    static boolean install(Context ctx, Release r, Progress p, boolean silent, Gate gate) throws Exception {
        Context c = ctx.getApplicationContext();
        HttpURLConnection conn = open(r.apkUrl);
        int code = conn.getResponseCode();
        if (code != 200) throw new IOException("İndirme hatası " + code);
        long total = conn.getContentLength() > 0 ? conn.getContentLength() : r.size;

        PackageInstaller pi = c.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(c.getPackageName());
        if (total > 0) params.setSize(total);
        if (Build.VERSION.SDK_INT >= 31) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        // Android 13: dosyadan kurulan uygulamalarda Erişilebilirlik "kısıtlanmış ayar" olarak kilitli.
        // Güncellemeyi "mağaza" kaynağı olarak kurmak bu kilidi kaldırır (adım 7 açılabilir).
        if (Build.VERSION.SDK_INT >= 33) {
            try { params.setPackageSource(PackageInstaller.PACKAGE_SOURCE_STORE); } catch (Throwable ignored) { }
        }
        int sid = pi.createSession(params);
        PackageInstaller.Session s = pi.openSession(sid);
        boolean ok = false;
        try {
            try (OutputStream out = s.openWrite("update.apk", 0, total > 0 ? total : -1);
                 InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[65536];
                long done = 0;
                int n, last = -1;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    done += n;
                    if (p != null && total > 0) {
                        int pc = (int) (done * 100 / total);
                        if (pc != last) { last = pc; p.onProgress(pc); }
                    }
                }
                s.fsync(out);
            }
            if (gate != null && !gate.open()) return false;
            Intent i = new Intent(c, InstallReceiver.class).setAction(ACTION_STATUS).putExtra("silent", silent);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent pend = PendingIntent.getBroadcast(c, sid, i, flags);
            s.commit(pend.getIntentSender());
            ok = true;
            return true;
        } finally {
            if (ok) s.close();
            else s.abandon();
        }
    }

    /** Kurulum sonucu */
    public static class InstallReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            boolean silent = intent.getBooleanExtra("silent", false);
            if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                if (silent) {
                    Log.i("TeslaPlayerBox", "Güncelleme onay istiyor: kutuyu monitöre bağlayıp kurulum ekranından güncelleyin");
                    return;
                }
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    try { context.startActivity(confirm); } catch (Throwable t) { Log.w("TeslaPlayerBox", "Onay ekranı açılamadı", t); }
                }
            } else if (status == PackageInstaller.STATUS_SUCCESS) {
                Log.i("TeslaPlayerBox", "Güncelleme kuruldu");
                Prefs.setPendingUpdate(context, 0);
            } else {
                Log.w("TeslaPlayerBox", "Güncelleme kurulamadı: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
            }
        }
    }
}
