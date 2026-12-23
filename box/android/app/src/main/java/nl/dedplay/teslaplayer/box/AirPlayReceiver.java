package nl.dedplay.teslaplayer.box;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Map;

/**
 * AirPlay ekran yansıtma alıcısı: iPhone'un H.264 görüntüsünü ve sesini alır, Node'a (airplay.js) olduğu gibi verir.
 * Yalnızca 127.0.0.1:8082'de konuşur: /status, /start, /stop, /video. Listede görünme duyurusunu Node yapar,
 * çünkü Android'in kendi duyurusu (NsdManager) kutunun kendi hotspot'unu ağ saymayabiliyor.
 *
 * /video: süren akış, her parça [uzunluk 4 bayt][işaret 1 bayt][veri]. İşaret 0 = [zaman 8][H.264 kare], 1 = yansıtma
 * bitti (veri yok), 2 = canlı tutma (veri yok), 3 = ses [zaman 8][tür 1][ses düzeyi 0-255 1][paket], 4 = ses bitti,
 * 5 = AirPlay video komutu (JSON: YouTube'daki AirPlay simgesi; videoyu sayfa oynatır, telefon yalnız kumanda olur).
 * Zaman: iPhone'un damgası, bu kutunun saatine çevrilmiş (double, ms). Görüntü ve ses aynı saati kullanır.
 */
final class AirPlayReceiver {
    static final int PORT = 8082;
    static final String NAME = "dedplay";
    private static final int[] AIRPLAY_PORTS = {7000, 7100, 7200};   // 7000 doluysa (ör. AirScreen açık) sıradaki
    private static final int MAX_QUEUE = 16 * 1024 * 1024;
    private static final byte[] NONE = new byte[0];

    private static final class Packet {
        final int flag; final byte[] data;
        Packet(int flag, byte[] data) { this.flag = flag; this.data = data; }
    }

    private final File dir;
    private final NativeBridge bridge = new NativeBridge();
    private final Callbacks callbacks = new Callbacks();
    private final ArrayDeque<String> log = new ArrayDeque<>();

    private long handle = 0;
    private int port = 0;
    private int height0 = 720;      // iPhone'a bildirilen ekran yüksekliği (720 / 1080): yansıtma çözünürlüğünü bu belirler
    private boolean video = false;  // AirPlay video kabul ediliyor mu (kapalıyken yalnız ekran yansıtma)
    private String error = "";

    // Görüntü kuyruğu (tek dinleyici: Node). Her yeni dinleyici öncekinin yerine geçer.
    private final Object qLock = new Object();
    private ArrayDeque<Packet> queue = new ArrayDeque<>();
    private int queued = 0;
    private int listener = 0;       // 0 = dinleyen yok
    private int listenerSeq = 0;

    private volatile int connections = 0;
    private volatile boolean mirroring = false;
    private volatile long frames = 0, bytes = 0, lastFrameAt = 0;
    private volatile int width = 0, height = 0;

    private volatile long audioPackets = 0;
    private volatile int audioType = 0, volume = 255;      // volume: 0-255, iPhone'un ses tuşları
    // Damganın geliş anına göre önde olma payı (ms, yumuşatılmış): ikisinin farkı sesin ne kadar bekletileceği
    private volatile double videoLead = Double.NaN, audioLead = Double.NaN;

    private static double smooth(double old, long ntpNs) {
        double lead = ntpNs / 1e6 - System.currentTimeMillis();
        return Double.isNaN(old) ? lead : old + (lead - old) * 0.05;
    }

    /** Ses, geldikten kaç ms sonra çalınmalı ki geldiği anda gösterilen görüntüyle eşleşsin */
    private int audioDelay() {
        double d = audioLead - videoLead;
        return Double.isNaN(d) ? 0 : (int) Math.max(-1000, Math.min(1000, d));
    }

    /** Paket başı: iPhone'un zaman damgası (yoksa şimdi), sonra extra baytlar, sonra veri */
    private static byte[] stamped(long ntpNs, byte[] data, int... extra) {
        ByteBuffer b = ByteBuffer.allocate(8 + extra.length + data.length);
        b.putDouble(ntpNs != 0 ? ntpNs / 1e6 : System.currentTimeMillis());
        for (int x : extra) b.put((byte) x);
        return b.put(data).array();
    }

    AirPlayReceiver(File dir) { this.dir = dir; }

    void note(String s) {
        synchronized (log) {
            log.addLast(new java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.ROOT).format(new java.util.Date()) + " " + s);
            while (log.size() > 80) log.removeFirst();
        }
    }

    // ---- Alıcı ----

    private byte[] hwAddr() throws Exception {
        File f = new File(dir, "airplay.id");
        byte[] a = new byte[6];
        if (f.length() == 6) {
            try (FileInputStream in = new FileInputStream(f)) { if (in.read(a) == 6) return a; }
        }
        new SecureRandom().nextBytes(a);
        a[0] = (byte) ((a[0] & 0xFC) | 0x02);   // yerel, tekil adres
        try (FileOutputStream o = new FileOutputStream(f)) { o.write(a); }
        return a;
    }

    synchronized void start(boolean withVideo, int h0) throws Exception {
        if (handle != 0 && video == withVideo && height0 == h0) return;
        stop();
        video = withVideo; height0 = h0;
        error = "";
        try {
            NativeBridge.load();
        } catch (Throwable e) {
            error = "AirPlay kütüphanesi yüklenemedi: " + e.getMessage();
            throw new Exception(error);
        }
        byte[] hw = hwAddr();
        String key = new File(dir, "airplay.pem").getAbsolutePath();
        for (int p : AIRPLAY_PORTS) {
            long h = bridge.nativeInit(callbacks, hw, NAME, key, true, false);
            if (h == 0) { error = "AirPlay alıcısı kurulamadı"; throw new Exception(error); }
            bridge.nativeSetH265Enabled(h, false);
            bridge.nativeSetHlsEnabled(h, video);
            bridge.nativeSetPlist(h, "maxFPS", 30);
            bridge.nativeSetDisplaySize(h, height0 * 16 / 9, height0, 30);
            int got = bridge.nativeStart(h, p);
            if (got > 0) {
                handle = h; port = got;
                note("alıcı açıldı, kapı " + got);
                return;
            }
            bridge.nativeDestroy(h);
            note("kapı " + p + " dolu");
        }
        error = "AirPlay kapısı açılamadı (başka bir AirPlay uygulaması mı açık?)";
        throw new Exception(error);
    }

    synchronized void stop() {
        if (handle == 0) return;
        long h = handle;
        handle = 0; port = 0;
        bridge.nativeStop(h);
        bridge.nativeDestroy(h);
        connections = 0;
        if (mirroring) { mirroring = false; push(new Packet(1, NONE)); }
        note("alıcı kapandı");
    }

    /** Telefonun oynattığı kaçıncı video: YouTube reklamı da ayrı bir videodur */
    private volatile int videoItem;

    /** Sayfadaki oynatıcının durumu: telefon bunu okuyup çubuğunu ilerletir. dur = -1: video bitti */
    private synchronized void playback(String query) {
        if (handle == 0) return;
        float pos = 0, dur = 0, rate = 0;
        boolean ready = false, ended = false;
        int item = 0;
        for (String kv : query.split("&")) {
            int i = kv.indexOf('=');
            if (i < 0) continue;
            float v = Float.parseFloat(kv.substring(i + 1));
            switch (kv.substring(0, i)) {
                case "pos": pos = v; break;
                case "dur": dur = v; break;
                case "rate": rate = v; break;
                case "ready": ready = v > 0; break;
                case "ended": ended = v > 0; break;
                case "item": item = (int) v; break;
                default: break;
            }
        }
        if (item != videoItem) return;   // telefon bu arada sıradaki videoya (ya da reklama) geçti
        if (ended) bridge.nativeVideoEnded(handle, dur);
        else bridge.nativeUpdatePlaybackInfo(handle, pos, dur, rate, ready);
    }

    private void command(String cmd, Object... kv) {
        try {
            JSONObject o = new JSONObject().put("cmd", cmd);
            for (int i = 0; i < kv.length; i += 2) o.put((String) kv[i], kv[i + 1]);
            push(new Packet(5, o.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (org.json.JSONException e) { note("video komutu: " + e); }
    }

    private static JSONObject txt(Map<String, String> m) throws Exception {
        JSONObject o = new JSONObject();
        if (m != null) for (Map.Entry<String, String> e : m.entrySet()) o.put(e.getKey(), e.getValue());
        return o;
    }

    synchronized JSONObject status() throws Exception {
        JSONObject o = new JSONObject().put("running", handle != 0).put("video", video).put("name", NAME).put("error", error)
                .put("connections", connections).put("mirroring", mirroring).put("frames", frames).put("bytes", bytes)
                .put("audioPackets", audioPackets).put("audioType", audioType).put("audioDelayMs", audioDelay())
                .put("volume", volume).put("width", width).put("height", height)
                .put("lastFrameAgoMs", lastFrameAt == 0 ? -1 : System.currentTimeMillis() - lastFrameAt);
        if (handle != 0) {
            o.put("port", port).put("raopName", bridge.nativeGetRaopServiceName(handle))
                    .put("airplayTxt", txt(bridge.nativeGetAirplayTxtRecords(handle)))
                    .put("raopTxt", txt(bridge.nativeGetRaopTxtRecords(handle)));
        }
        JSONArray l = new JSONArray();
        synchronized (log) { for (String s : log) l.put(s); }
        return o.put("log", l);
    }

    // ---- Görüntü kuyruğu ----

    private void push(Packet p) {
        synchronized (qLock) {
            if (listener == 0) return;
            if (queued + p.data.length > MAX_QUEUE) {
                // Node yetişemiyor: ara kare atılırsa görüntü bozulur, bağlantıyı kapatıp baştan başlat
                note("görüntü kuyruğu doldu, akış kesildi");
                queue = new ArrayDeque<>(); queued = 0; listener = 0;
            } else {
                queue.addLast(p); queued += p.data.length;
            }
            qLock.notifyAll();
        }
    }

    private void streamVideo(OutputStream raw) throws Exception {
        DataOutputStream os = new DataOutputStream(new BufferedOutputStream(raw, 65536));
        os.write("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
        os.flush();
        int me;
        synchronized (qLock) {
            me = listener = ++listenerSeq;
            queue = new ArrayDeque<>(); queued = 0;
            qLock.notifyAll();
        }
        try {
            while (true) {
                Packet p;
                boolean more;
                synchronized (qLock) {
                    if (listener == me && queue.isEmpty()) qLock.wait(2000);
                    if (listener != me) return;
                    p = queue.pollFirst();
                    if (p != null) queued -= p.data.length;
                    more = !queue.isEmpty();
                }
                if (p == null) p = new Packet(2, NONE);
                os.writeInt(p.data.length);
                os.writeByte(p.flag);
                os.write(p.data);
                if (!more) os.flush();
            }
        } finally {
            synchronized (qLock) { if (listener == me) { listener = 0; queue = new ArrayDeque<>(); queued = 0; } }
        }
    }

    // ---- Yerel kapı ----

    void serve() {
        while (true) {
            try (ServerSocket ss = new ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"))) {
                //noinspection InfiniteLoopStatement
                while (true) {
                    final Socket s = ss.accept();
                    Thread t = new Thread(() -> handle(s), "airplay-gate");
                    t.setDaemon(true);
                    t.start();
                }
            } catch (Throwable e) {
                note("yerel kapı: " + e);
                try { Thread.sleep(3000); } catch (InterruptedException ignored) { return; }
            }
        }
    }

    private void handle(Socket s) {
        try (Socket sock = s) {
            sock.setSoTimeout(15000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            ByteArrayOutputStream head = new ByteArrayOutputStream();
            int ch, nl = 0;
            while (nl < 2 && (ch = in.read()) != -1 && head.size() < 8192) {
                if (ch == '\n') nl++; else if (ch != '\r') nl = 0;
                head.write(ch);
            }
            String[] req = head.toString("UTF-8").split(" ", 3);
            if (req.length < 3) return;
            boolean post = "POST".equals(req[0]);
            String path = req[1], query = "";
            int q = path.indexOf('?');
            if (q >= 0) { query = path.substring(q + 1); path = path.substring(0, q); }
            OutputStream os = sock.getOutputStream();
            if (path.equals("/video")) {
                sock.setTcpNoDelay(true);
                try { streamVideo(os); } catch (java.io.IOException ignored) { /* Node ayrıldı */ }
                return;
            }
            int code = 200;
            JSONObject res;
            try {
                if (path.equals("/start") && post) { start(query.contains("video=1"), query.contains("h=1080") ? 1080 : 720); res = status(); }
                else if (path.equals("/playback") && post) { playback(query); res = new JSONObject(); }
                else if (path.equals("/stop") && post) { stop(); res = status(); }
                else if (path.equals("/status")) res = status();
                else { code = 404; res = new JSONObject().put("error", "Bilinmeyen komut"); }
            } catch (Throwable e) {
                code = 500;
                res = new JSONObject().put("error", e.getMessage() != null ? e.getMessage() : e.toString());
            }
            byte[] out = res.toString().getBytes(StandardCharsets.UTF_8);
            os.write(("HTTP/1.1 " + code + " OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                    + out.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            os.write(out);
            os.flush();
        } catch (Throwable e) {
            note("istek: " + e);
        }
    }

    /**
     * Yerel kodun çağırdığı yöntemler. Hepsi adıyla ve imzasıyla aranır; biri eksik olursa kütüphane çöker.
     * Kapak resmi ve şarkı bilgisiyle ilgili olanlar şimdilik boş.
     */
    @SuppressWarnings("unused")
    final class Callbacks {
        void onVideoData(byte[] data, long ntpTimeNs, boolean isH265) {
            frames++; bytes += data.length; lastFrameAt = System.currentTimeMillis();
            if (ntpTimeNs != 0) videoLead = smooth(videoLead, ntpTimeNs);
            if (!isH265) push(new Packet(0, stamped(ntpTimeNs, data)));
        }
        void onVideoSize(float srcW, float srcH, float w, float h) {
            if (w > 0 && h > 0) { width = (int) w; height = (int) h; }
            note("görüntü boyutu " + (int) srcW + "x" + (int) srcH + " -> " + (int) w + "x" + (int) h);
        }
        void onMirrorRunning(boolean running) {
            mirroring = running;
            videoLead = Double.NaN;
            note(running ? "yansıtma başladı" : "yansıtma bitti");
            if (!running) push(new Packet(1, NONE));
        }
        synchronized void onConnectionInit() { connections++; note("iPhone bağlantısı açıldı (" + connections + ")"); }
        synchronized void onConnectionDestroy() { if (connections > 0) connections--; note("iPhone bağlantısı kapandı (" + connections + ")"); }
        void onConnectionReset(int reason) { note("bağlantı sıfırlandı: " + reason); }
        void onLog(String msg) { note(msg); }
        void onAudioData(int type, byte[] data, long ntpTimeNs) {
            audioPackets++; audioType = type;
            if (ntpTimeNs != 0) audioLead = smooth(audioLead, ntpTimeNs);
            push(new Packet(3, stamped(ntpTimeNs, data, type, volume)));
        }
        void onAudioFormat(int ct, int spf, boolean usingScreen) {
            audioLead = Double.NaN;
            note("ses biçimi ct=" + ct + " spf=" + spf);
        }
        void onAudioTeardown() { push(new Packet(4, NONE)); }
        // iPhone'un ses düzeyi: 0 dB = tam, -30 dB = en kısık, -144 = kapalı
        void onClientVolume(float db) {
            volume = db <= -100 ? 0 : (int) Math.round(255 * Math.pow(10, Math.min(0f, db) / 20));
            command("volume", "volume", volume);
        }
        float onClientVolumeQuery() { return volume == 0 ? -144f : (float) Math.max(-30, 20 * Math.log10(volume / 255.0)); }
        void onDisplayPin(String pin) {}
        void onMetadata(byte[] d) {}
        void onCoverArt(byte[] d) {}
        void onProgress(long a, long b, long c) {}
        void onDacpId(String id, String remote) {}
        void onVideoPlay(String url, float at) { note("video: oynat, " + (int) at + ". sn"); command("play", "url", url, "pos", at, "item", ++videoItem); }
        void onVideoScrub(float at) { command("scrub", "pos", at); }
        void onVideoRate(float rate) { command("rate", "rate", rate); }
        void onVideoStop() { note("video: durdur"); command("stop"); }
        void onVideoSessionPoll() {}
    }
}
