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
        BoxWidget.start(c);   // ana ekranda widget varsa durumunu yenilemeye başla
        final ExecutorService pool = Executors.newCachedThreadPool();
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
            sock.setTcpNoDelay(true);   // küçük paketler (kare başlığı, dokunma cevabı) bekletilmesin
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
            // Kutunun sesi: süren ham PCM akışı
            if ("/screen/audio".equals(uri.getPath())) {
                sock.setSoTimeout(0);
                OutputStream os = sock.getOutputStream();
                try { AudioCap.stream(c, os); } catch (java.io.IOException ignored) { /* dinleyen ayrıldı */ }
                return;
            }
            // Kutu ekranı videosu: H.264 + ses, tek süren akış
            if ("/screen/video".equals(uri.getPath())) {
                sock.setSoTimeout(0);
                OutputStream os = sock.getOutputStream();
                try { ScreenVideo.stream(c, os, uri.getQueryParameter("audio"), "baseline".equals(uri.getQueryParameter("profile"))); } catch (java.io.IOException ignored) { /* izleyen ayrıldı */ }
                return;
            }
            // Kutu ekranı karesi: JSON değil, doğrudan JPEG
            if ("/screen/frame".equals(uri.getPath())) {
                int since = 0;
                try { since = Integer.parseInt(uri.getQueryParameter("since")); } catch (Exception ignored) {}
                sock.setSoTimeout(30000);
                OutputStream os = sock.getOutputStream();
                Screen.writeFrame(os, since);
                os.flush();
                return;
            }
            // Kutu ekranı akışı: tek bağlantıdan ardı ardına JPEG kareleri (başlık + JPEG), JSON değil
            if ("/screen/stream".equals(uri.getPath())) {
                sock.setSoTimeout(0);
                OutputStream os = sock.getOutputStream();
                try { Screen.writeStream(os); } catch (java.io.IOException ignored) { /* izleyen ayrıldı */ }
                return;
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

    // Ekran sayfasından gelen dokunma/tuş/yazı: AutoConfirmService (erişilebilirlik) uygular
    private static JSONObject screenInput(JSONObject r) throws Exception {
        AutoConfirmService s = AutoConfirmService.instance;
        if (s == null) throw new Exception("Dokunma için kutuda \"Otomatik onay\" (erişilebilirlik) açık olmalı");
        if (r.has("ev")) return inputs.run(s, r);
        String res = inputOne(s, r, false);
        if (!"ok".equals(res)) throw new Exception(res);
        return new JSONObject().put("ok", true);
    }

    /**
     * Ekran sayfasının komut kuyruğu: sayfa öncekinin cevabını beklemeden yollar {sid, n, ev:[...]}. İstekler yolda
     * birbirini geçebilir; burada n sırasına göre uygulanır. Eksik olan 400 ms içinde gelmezse beklenmez.
     */
    private static final class Inputs {
        private final java.util.LinkedHashMap<String, Integer> next = new java.util.LinkedHashMap<>();

        synchronized JSONObject run(AutoConfirmService s, JSONObject r) throws Exception {
            String sid = r.getString("sid");
            int n = r.getInt("n");
            if (!next.containsKey(sid)) {
                if (next.size() >= 8) next.remove(next.keySet().iterator().next());
                next.put(sid, 1);
            }
            long end = System.currentTimeMillis() + 400;
            while (n > want(sid)) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) break;
                wait(left);
            }
            boolean late = n < want(sid);   // beklenmeden geçilmiş: eski hareketi uygulama, ama "bırak" kaybolmasın
            if (!late) next.put(sid, n + 1);
            String err = null;
            try {
                org.json.JSONArray ev = r.getJSONArray("ev");
                for (int i = 0; i < ev.length(); i++) {
                    JSONObject e = ev.getJSONObject(i);
                    if (late && "live".equals(e.optString("type")) && !"up".equals(e.optString("phase"))) continue;
                    String res = inputOne(s, e, true);
                    if (!"ok".equals(res)) err = res;
                }
            } finally { notifyAll(); }
            if (err != null) throw new Exception(err);
            return new JSONObject().put("ok", true);
        }

        private int want(String sid) { Integer v = next.get(sid); return v == null ? 0 : v; }
    }
    private static final Inputs inputs = new Inputs();

    // Android yeni bir dokunma hareketi başlayınca sürmekte olanı iptal eder: kuyrukta (q) her hareketin bitmesi beklenir
    private static String inputOne(AutoConfirmService s, JSONObject r, boolean q) throws Exception {
        String t = r.optString("type");
        boolean live = "live".equals(t);
        if (q && (!live || "down".equals(r.optString("phase")))) {
            for (int i = 0; i < 20 && !s.liveIdle(); i++) Thread.sleep(10);
        }
        String res;
        long busy = 0;
        switch (t) {
            case "tap": res = s.tap(r.getDouble("x"), r.getDouble("y"), q ? 60 : 90); busy = 60; break;
            case "double": res = s.doubleTap(r.getDouble("x"), r.getDouble("y")); busy = 240; break;
            case "long": res = s.tap(r.getDouble("x"), r.getDouble("y"), 800); busy = 800; break;
            case "live": res = s.live(r.optString("phase"), r.getDouble("x"), r.getDouble("y"), r.optLong("t")); break;
            case "drag": res = s.drag(r.getDouble("x1"), r.getDouble("y1"), r.getDouble("x2"), r.getDouble("y2"), r.optLong("hold", 700), r.optLong("ms", 600)); break;
            case "swipe": res = s.swipe(r.getDouble("x1"), r.getDouble("y1"), r.getDouble("x2"), r.getDouble("y2"), r.optLong("ms", 300)); busy = Math.min(r.optLong("ms", 300), 1500); break;
            case "key": res = s.key(r.optString("key")); break;
            case "text": res = s.text(r.has("text") ? r.optString("text") : null, r.optBoolean("back"), r.optBoolean("enter")); break;
            default: throw new Exception("Bilinmeyen komut");
        }
        if (q && busy > 0 && "ok".equals(res)) Thread.sleep(busy + 15);
        return res;
    }

    private static JSONObject ok(String msg) throws Exception {
        return new JSONObject().put("ok", true).put("message", msg);
    }

    private static JSONObject route(Context c, String method, Uri uri, JSONObject req) throws Exception {
        String p = uri.getPath() == null ? "/" : uri.getPath();
        if (p.equals("/status")) return Status.build(c);
        if (p.equals("/screen/status")) return Screen.status();
        if (p.equals("/sysinfo")) return SysInfo.build(c);
        if (p.equals("/volumes")) {
            org.json.JSONArray arr = new org.json.JSONArray();
            for (String[] v : Util.removableVolumes(c)) arr.put(new JSONObject().put("path", v[0]).put("description", v[1]));
            return new JSONObject().put("volumes", arr);
        }
        // Kayıtlı Wi-Fi ağları ve son açılış bilgisi (sayfa GET ile okur)
        if (p.equals("/gps/status")) return ok("ok").put("gps", Gps.status(c));
        if (p.equals("/sim/log")) return SimLog.status(c);
        if (p.equals("/wifi/status")) return ok("ok").put("wifi", Wifi.status(c)).put("boot", Prefs.get(c).getString("bootInfo", ""));
        if (!method.equals("POST")) return null;
        switch (p) {
            case "/screen/start": return ok(Screen.start(c)).put("screen", Screen.status());
            case "/screen/stop": Screen.stop(c); return ok("Ekran kapatıldı");
            case "/media/scan": {
                // Dosyalar sayfasından gelen yeni/değişen dosyaları Android'in dizinine (MediaStore) kaydet:
                // yoksa diğer uygulamaların dosya seçicisinde (İndirilenler) görünmez ya da seçilemez
                org.json.JSONArray a = req.optJSONArray("paths");
                if (a != null && a.length() > 0) {
                    String[] ps = new String[a.length()];
                    for (int i = 0; i < ps.length; i++) ps[i] = a.getString(i);
                    android.media.MediaScannerConnection.scanFile(c, ps, null, null);
                }
                return ok("Tarandı");
            }
            case "/dedplay/restore": {
                // dedplay IP TV yedeğini (iptv_backup.json) dosya seçicisiz doğrudan dedplay'e ver
                java.io.File f = new java.io.File(req.getString("path"));
                if (!f.isFile()) throw new Exception("Dosya bulunamadı");
                android.content.Intent i = new android.content.Intent("nl.dedplay.iptv.RESTORE_BACKUP")
                        .setPackage("nl.dedplay.iptv")
                        .setDataAndType(ShareProvider.uriFor(f), "application/json")
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK | android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    c.startActivity(i);
                } catch (android.content.ActivityNotFoundException e) {
                    throw new Exception("dedplay kurulu değil ya da eski sürüm (v1.9.47 ve sonrası gerekli)");
                }
                return ok("Yedek dedplay'e verildi; dedplay açılıp geri yükleyecek");
            }
            case "/android/settings": {
                // Box'un Android ayarları: Ekran sayfasından dokunarak kullanılır
                android.content.Intent i = new android.content.Intent(android.provider.Settings.ACTION_SETTINGS)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK | android.content.Intent.FLAG_ACTIVITY_CLEAR_TASK);
                c.startActivity(i);
                return ok("Android ayarları Box'ta açıldı");
            }
            case "/wifi/settings": {
                KeeperService.manualWifiAt = System.currentTimeMillis();
                // Otel / ev Wi-Fi'si: Android 10+ uygulamaların ağa kendi başına bağlanmasına izin vermiyor;
                // Wi-Fi ayarları kutuda açılır, Ekran sayfasından dokunarak bağlanılır (hotspot açık kalır)
                android.content.Intent i = new android.content.Intent(android.provider.Settings.ACTION_WIFI_SETTINGS)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(i);
                return ok("Wi-Fi ayarları kutuda açıldı");
            }
            case "/wifi/connect": {
                KeeperService.manualWifiAt = System.currentTimeMillis();
                // Kameranın / evin Wi-Fi'ına bağlanma: hotspot 10 dk kapalı (bu kutu 5 GHz ağa hotspot açıkken bağlanamıyor),
                // Wi-Fi açılır ve ayarları kutuda açılır; Ekran sayfasından ağ seçilip şifre girilir. Bağlanınca bekleme biter.
                KeeperService.hotspotPauseUntil = System.currentTimeMillis() + 10 * 60_000L;
                String h = Hotspot.disable(c);
                String w = Wifi.isOn(c) ? "Wi-Fi açık" : Wifi.turnOnViaUi(c);
                android.content.Intent i = new android.content.Intent(android.provider.Settings.ACTION_WIFI_SETTINGS)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(i);
                return ok(h + " · " + w + " · Wi-Fi ayarları açıldı (hotspot 10 dk kapalı)");
            }
            case "/cam/connect": {
                String why = KeeperService.connectCamera(c);
                boolean on = Wifi.connected(c) && CamRelay.onCameraNet();
                return ok(on ? "Kamera bağlı" : why.isEmpty() ? "Kamera aranıyor" : why).put("connected", on).put("manual", !why.isEmpty()).put("wifi", Wifi.status(c));
            }
            case "/wifi/connect/cancel": KeeperService.hotspotPauseUntil = 0; return ok("Hotspot ~30 sn içinde açılır");
            case "/wifi/camauto": {
                boolean v = req.optBoolean("on", true);
                Prefs.setCamAuto(c, v);
                return ok(v ? "Kutu kameraya kendiliğinden bağlanacak" : "Kutu kamerayı kendiliğinden aramayacak").put("wifi", Wifi.status(c));
            }
            case "/camrelay": return ok(CamRelay.start(c, req.optString("host")));
            case "/screen/input": return screenInput(req);
            case "/screen/rate": ScreenVideo.rate(req.optInt("kbps", 2500), req.optInt("fps", 60)); return new JSONObject().put("ok", true);
            // Node (airplay.js) AirPlay alıcısını açmadan önce hizmetini kurdurur
            case "/airplay/ensure": return ok(AirPlayService.ensure(c));
            case "/sim/ask": return ok(SimLog.ask(c));
            case "/gps/ask": return ok(Gps.ask(c));
            case "/hotspot/enable": return ok(Hotspot.enable(c));
            case "/car/enable": return ok(CarAddressVpn.enable(c));
            case "/car/disable": return ok(CarAddressVpn.disable(c));
            case "/hotspot/auto": return ok("Hotspot her zaman açık");
            case "/wifi/save": return ok(Wifi.save(c, req.optString("ssid"), req.optString("password"))).put("wifi", Wifi.status(c));
            case "/wifi/off": return ok(Wifi.turnOffViaUi(c) + " – hotspot ~30 sn içinde açılır");
            case "/wifi/forget": Wifi.forget(c, req.optString("ssid")); return ok("Listeden çıkarıldı").put("wifi", Wifi.status(c));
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
            case "/reboot": {   // kutunun kendisi (Android) yeniden başlar; sonra her şey açılıştaki gibi kendiliğinden gelir
                AutoConfirmService s = AutoConfirmService.instance;
                if (s == null) throw new Exception("Bunun için kutuda \"Otomatik onay\" (erişilebilirlik) açık olmalı");
                return ok(s.reboot());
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
