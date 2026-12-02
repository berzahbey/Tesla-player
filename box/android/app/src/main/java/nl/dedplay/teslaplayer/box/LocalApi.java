package nl.dedplay.teslaplayer.box;

import android.app.ActivityManager;
import android.content.Context;
import android.net.Uri;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Kutu uygulamasının kontrol kapısı: yalnızca 127.0.0.1:8081'de dinler (dışarıdan erişilemez).
 * Tesla Player sunucusu (Node) Kutu ayarları sayfasından gelen istekleri /api/device/... olarak buraya aktarır.
 */
final class LocalApi {
    static final int PORT = 8081;
    private static final String TAG = "TeslaPlayerBox";
    private static boolean started = false;

    private LocalApi() {}

    static synchronized void start(Context ctx) {
        if (started) return;
        started = true;
        final Context c = ctx.getApplicationContext();
        final ExecutorService pool = Executors.newFixedThreadPool(4);
        Thread t = new Thread(() -> {
            while (true) {
                try (ServerSocket ss = new ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"))) {
                    Log.i(TAG, "Kontrol kapısı açık: 127.0.0.1:" + PORT);
                    //noinspection InfiniteLoopStatement
                    while (true) {
                        Socket s = ss.accept();
                        pool.execute(() -> handle(c, s));
                    }
                } catch (Throwable e) {
                    Log.w(TAG, "Kontrol kapısı hatası, yeniden açılıyor", e);
                    try { Thread.sleep(3000); } catch (InterruptedException ignored) {}
                }
            }
        }, "local-api");
        t.setDaemon(true);
        t.start();
    }

    private static String readLine(InputStream in) throws Exception {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int ch;
        while ((ch = in.read()) != -1) {
            if (ch == '\n') break;
            if (ch != '\r') b.write(ch);
            if (b.size() > 8192) throw new Exception("satır çok uzun");
        }
        return b.toString("UTF-8");
    }

    private static void handle(Context c, Socket s) {
        try (Socket sock = s) {
            sock.setSoTimeout(15000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            String reqLine = readLine(in);
            String[] parts = reqLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            Uri uri = Uri.parse("http://x" + parts[1]);
            int len = 0;
            String h;
            while (!(h = readLine(in)).isEmpty()) {
                int i = h.indexOf(':');
                if (i > 0 && h.substring(0, i).trim().equalsIgnoreCase("content-length")) {
                    len = Integer.parseInt(h.substring(i + 1).trim());
                }
            }
            byte[] body = new byte[Math.min(len, 65536)];
            int got = 0;
            while (got < body.length) {
                int n = in.read(body, got, body.length - got);
                if (n < 0) break;
                got += n;
            }
            JSONObject req = got > 0 ? new JSONObject(new String(body, 0, got, StandardCharsets.UTF_8)) : new JSONObject();
            JSONObject res;
            int code = 200;
            try {
                res = route(c, method, uri, req);
            } catch (Throwable e) {
                code = 500;
                res = new JSONObject().put("error", e.getMessage() != null ? e.getMessage() : e.toString());
            }
            if (res == null) { code = 404; res = new JSONObject().put("error", "Bilinmeyen komut"); }
            byte[] out = res.toString().getBytes(StandardCharsets.UTF_8);
            OutputStream os = sock.getOutputStream();
            os.write(("HTTP/1.1 " + code + " OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                    + out.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            os.write(out);
            os.flush();
        } catch (Throwable e) {
            Log.w(TAG, "Kontrol isteği", e);
        }
    }

    private static JSONObject ok(String msg) throws Exception {
        return new JSONObject().put("ok", true).put("message", msg);
    }

    private static JSONObject route(Context c, String method, Uri uri, JSONObject req) throws Exception {
        String p = uri.getPath() == null ? "/" : uri.getPath();
        if (p.equals("/status")) return Status.build(c);
        if (p.equals("/volumes")) {
            org.json.JSONArray arr = new org.json.JSONArray();
            for (String[] v : Util.removableVolumes(c)) arr.put(new JSONObject().put("path", v[0]).put("description", v[1]));
            return new JSONObject().put("volumes", arr);
        }
        if (!method.equals("POST")) return null;
        switch (p) {
            case "/hotspot/enable": return ok(Hotspot.enable(c));
            case "/hotspot/auto": Prefs.setAutoHotspot(c, req.optBoolean("on", true)); return ok("Kaydedildi");
            case "/bt/enable": return ok(Bt.setEnabled(c, req.optBoolean("on", true)));
            case "/bt/scan": return ok(Bt.scan(c));
            case "/bt/pair": return ok(Bt.pair(c, req.getString("address")));
            case "/bt/unpair": return ok(Bt.unpair(c, req.getString("address")));
            case "/bt/discoverable": return ok(Bt.discoverable(c, req.optInt("seconds", 120)));
            case "/update/check": {
                Updater.Release r = Updater.latest();
                Prefs.setLastUpdateCheck(c, System.currentTimeMillis());
                int code = r != null ? r.code : 0;
                Prefs.setPendingUpdate(c, code > BuildConfig.VERSION_CODE ? code : 0);
                return ok(code > BuildConfig.VERSION_CODE ? "Yeni sürüm var: 1.0." + code : "Güncel (" + BuildConfig.VERSION_NAME + ")")
                        .put("latest", code);
            }
            case "/update/install": {
                Updater.Release r = Updater.latest();
                if (r == null || r.code <= BuildConfig.VERSION_CODE) return ok("Zaten güncel");
                // Onay penceresi açılırsa Otomatik onay basar; uygulama yeniden başlar
                Expect.set("install", 180_000);
                final Updater.Release rel = r;
                new Thread(() -> {
                    try { Updater.install(c, rel, null, false); }
                    catch (Throwable e) { Log.w(TAG, "Güncelleme", e); Expect.clear(); }
                }).start();
                return ok("İndiriliyor ve kuruluyor: 1.0." + r.code + " (birkaç dakika; sunucu yeniden başlayacak)");
            }
            case "/server/restart": {
                // Node sürecini kapat: bekçi onu kendiliğinden yeniden kurar
                new Thread(() -> {
                    try { Thread.sleep(500); } catch (InterruptedException ignored) {}
                    ActivityManager am = (ActivityManager) c.getSystemService(Context.ACTIVITY_SERVICE);
                    if (am.getRunningAppProcesses() != null) {
                        for (ActivityManager.RunningAppProcessInfo pi : am.getRunningAppProcesses()) {
                            if (pi.processName != null && pi.processName.endsWith(":node")) android.os.Process.killProcess(pi.pid);
                        }
                    }
                }).start();
                return ok("Sunucu yeniden başlatılıyor");
            }
            default: return null;
        }
    }
}
