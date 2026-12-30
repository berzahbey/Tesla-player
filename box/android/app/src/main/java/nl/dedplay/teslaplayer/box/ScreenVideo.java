package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.Surface;

import org.json.JSONObject;

import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Kutu ekranı, gerçek video: ekran donanımla H.264'e kodlanır, ses (istenirse) AAC'ye; ikisi tek bağlantıdan, aynı
 * saatin damgasıyla gider. Öncelik kısa gecikme: ekrana dokununca değişen görüntü beklemeden gönderilir.
 * Sayfa (ekran.html) WebCodecs ile çözüp damgaya göre gösterir. JPEG yolu (Screen.writeFrame)
 * yedek olarak durur: kodlayıcı açılmazsa ya da başka bir cihaz JPEG isterse sayfa ona döner.
 *
 * Paket: uzunluk(4) tür(1) bayrak(1) kutuda geçen ms(2) damga µs(8), big-endian, ardından yük.
 * Tür: 0 canlı tutma, 1 H.264 (Annex B; bayrak 1 = anahtar kare, SPS/PPS önünde), 2 AAC (ADTS), 3 PCM, 4 ses hatası (yazı)
 */
final class ScreenVideo {
    private static final String TAG = "TeslaPlayerBox";
    private static final int MAX_FPS = 60;   // dokunmaya tepki için: 30 olsaydı değişen görüntü 33 ms'ye kadar beklerdi
    private static final int SOFT_FPS = 30;  // yazılım çözücülü sayfa (hotspot, http): telefonu ve Tesla'yı yormasın
    private static final int START_BPS = 2_500_000, MAX_BPS = 6_000_000, MIN_BPS = 500_000;
    private static final long MAX_LAG_US = 500_000;   // izleyen bundan çok geride kalırsa biriken görüntü atılır
    private static final long LINGER_MS = 3_000;        // son izleyenden sonra kodlayıcı bu kadar açık kalır (ses aç/kapat)
    private static final long JPEG_BUSY_MS = 2_000;

    private static volatile Encoder cur;

    private ScreenVideo() {}

    /** Ekran kapandı ya da başka bir cihaz JPEG istiyor: videoyu bitir (temizliği kodlayıcının kendi iş parçacığı yapar). */
    static void kick() {
        Encoder e = cur;
        if (e != null) e.stop = true;
    }

    /** Sayfa görüntünün yolda biriktiğini ölçünce veri hızını düşürür (kutu yoldaki birikmeyi göremez). */
    static void rate(int kbps, int fps) {
        Encoder e = cur;
        if (e == null) return;
        e.wantBps = Math.max(MIN_BPS, Math.min(MAX_BPS, kbps * 1000));
        e.wantFps = fps <= 30 ? 30 : MAX_FPS;
    }

    private static final class Packet {
        final int type; final boolean key; final long pts; final byte[] data;
        Packet(int type, boolean key, long pts, byte[] data) { this.type = type; this.key = key; this.pts = pts; this.data = data; }
    }

    /** Bir izleyen: kendi sırası var; yavaş bağlantı kodlayıcıyı bekletmez. */
    private static final class Client {
        private final ArrayDeque<Packet> q = new ArrayDeque<>();
        private boolean needKey = true;
        volatile boolean closed = false;
        final boolean baseline;   // sayfa yazılımla çözüyor: yalnızca Baseline profil
        Client(boolean baseline) { this.baseline = baseline; }

        /** false: izleyen geride kaldı, biriken atıldı, yeni anahtar kare gerekli */
        synchronized boolean video(Packet p) {
            if (closed) return true;
            if (needKey && !p.key) return true;
            Packet first = null;
            for (Packet x : q) if (x.type == 1) { first = x; break; }
            if (!needKey && first != null && p.pts - first.pts > MAX_LAG_US) {
                q.removeIf(x -> x.type == 1);   // ses kesilmesin, yalnızca görüntü atlasın
                needKey = true;
                if (!p.key) { notifyAll(); return false; }
            }
            needKey = false;
            q.add(p);
            notifyAll();
            return true;
        }

        synchronized void other(Packet p) {
            if (closed || q.size() > 400) return;
            q.add(p);
            notifyAll();
        }

        synchronized void needKey() { needKey = true; }

        synchronized Packet poll(long ms) throws InterruptedException {
            long end = System.currentTimeMillis() + ms;
            while (q.isEmpty() && !closed) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) break;
                wait(left);
            }
            return q.pollFirst();
        }

        synchronized void close() { closed = true; notifyAll(); }
    }

    private static Encoder join(Client c) {
        synchronized (ScreenVideo.class) {
            Encoder e = cur;
            if (e == null || e.stop) {
                e = new Encoder(e);
                cur = e;
                e.clients.add(c);
                e.start();
            } else {
                e.clients.add(c);
                e.wantKey = true;
            }
            return e;
        }
    }

    private static final class Encoder extends Thread {
        final List<Client> clients = new CopyOnWriteArrayList<>();
        final Encoder prev;
        volatile boolean stop = false, wantKey = false;
        volatile String error = "";
        volatile int wantBps = START_BPS;
        private MediaCodec codec;
        private Surface surface;
        volatile int wantFps = MAX_FPS;
        private boolean baseline;
        private int fps;
        private int w, h, srcW, srcH;
        private byte[] csd;
        private int bps = START_BPS;
        private long lastDrop = 0, lastRaise = 0;

        Encoder(Encoder prev) { super("tp-video"); this.prev = prev; }

        @Override public void run() {
            // Önceki kodlayıcı ekranı bırakmadan yenisi bağlanmasın
            if (prev != null) { try { prev.join(3000); } catch (InterruptedException ignored) {} }
            try {
                open();
                loop();
            } catch (Throwable e) {
                error = e.getMessage() != null ? e.getMessage() : e.toString();
                Log.w(TAG, "Ekran videosu", e);
            } finally {
                synchronized (ScreenVideo.class) { stop = true; if (cur == this) cur = null; }
                close();
                for (Client c : clients) c.close();
                Log.i(TAG, "Ekran videosu kapandı");
            }
        }

        private boolean needBaseline() {
            for (Client c : clients) if (c.baseline) return true;
            return false;
        }

        private int needFps(boolean base) { return base ? Math.min(SOFT_FPS, wantFps) : wantFps; }

        private void open() throws Exception {
            baseline = needBaseline();
            fps = needFps(baseline);
            int[] sz = Screen.frameSize();
            srcW = sz[0];
            srcH = sz[1];
            Exception last = null;
            // Önce High profil (aynı veriyle daha temiz görüntü; yazılım çözücü için Baseline); kabul etmeyen kodlayıcıda varsayılan
            for (int attempt = 0; attempt < 2; attempt++) {
                MediaCodec m = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
                try {
                    MediaCodecInfo.CodecCapabilities caps = m.getCodecInfo().getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC);
                    MediaCodecInfo.VideoCapabilities vc = caps.getVideoCapabilities();
                    w = srcW / vc.getWidthAlignment() * vc.getWidthAlignment();
                    h = srcH / vc.getHeightAlignment() * vc.getHeightAlignment();
                    MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h);
                    f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
                    f.setInteger(MediaFormat.KEY_BIT_RATE, bps);
                    f.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
                    f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 20);
                    f.setInteger("max-bframes", 0);
                    f.setFloat("max-fps-to-encoder", fps);
                    f.setInteger("latency", 1);
                    f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000);   // duran ekranda da son hâli netleşsin
                    if (Build.VERSION.SDK_INT >= 23) f.setInteger(MediaFormat.KEY_PRIORITY, 0);
                    if (attempt == 0) {
                        f.setInteger(MediaFormat.KEY_PROFILE, baseline
                                ? MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline : MediaCodecInfo.CodecProfileLevel.AVCProfileHigh);
                        f.setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel4);
                    }
                    m.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    surface = m.createInputSurface();
                    m.start();
                    codec = m;
                    break;
                } catch (Exception e) {
                    last = e;
                    if (surface != null) { surface.release(); surface = null; }
                    m.release();
                }
            }
            if (codec == null) throw last != null ? last : new Exception("H.264 kodlayıcı açılamadı");
            csd = null;
            if (!Screen.videoAttach(surface, w, h, sz[2])) throw new Exception("Ekran kapalı");
            Log.i(TAG, "Ekran videosu açık: " + w + "x" + h + " " + codec.getName());
        }

        private void close() {
            Surface s = surface;
            surface = null;
            if (s != null) Screen.videoDetach(s);
            MediaCodec m = codec;
            codec = null;
            if (m != null) {
                try { m.stop(); } catch (Throwable ignored) {}
                try { m.release(); } catch (Throwable ignored) {}
            }
            if (s != null) s.release();
        }

        private void loop() throws Exception {
            MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
            long idleSince = 0, sizeAt = System.currentTimeMillis();
            while (!stop && Screen.running()) {
                long now = System.currentTimeMillis();
                if (clients.isEmpty()) {
                    if (idleSince == 0) idleSince = now;
                    else if (now - idleSince > LINGER_MS) {
                        // Tam bu anda gelen izleyen kapanan kodlayıcıya bağlanmasın
                        synchronized (ScreenVideo.class) { if (clients.isEmpty()) { stop = true; return; } }
                    }
                } else idleSince = 0;
                if (now - sizeAt > 1000) {
                    sizeAt = now;
                    int[] sz = Screen.frameSize();
                    if (sz[0] != srcW || sz[1] != srcH) {   // ekran döndü
                        for (Client c : clients) c.needKey();
                        close();
                        open();
                        continue;
                    }
                }
                boolean nb = needBaseline();
                if (!clients.isEmpty() && (nb != baseline || needFps(nb) != fps)) {   // izleyen değişti ya da sayfa daha az kare istedi
                    for (Client c : clients) c.needKey();
                    close();
                    open();
                    continue;
                }
                if (wantKey) { wantKey = false; set(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0); }
                if (bps > wantBps) { bps = wantBps; lastRaise = now; set(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps); }
                if (bps < wantBps && now - lastDrop > 10_000 && now - lastRaise > 2_000) {
                    lastRaise = now;
                    bps = Math.min(wantBps, bps * 5 / 4);
                    set(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps);
                }
                int i = codec.dequeueOutputBuffer(bi, 100_000);
                if (i < 0) continue;
                byte[] d = new byte[bi.size];
                ByteBuffer b = codec.getOutputBuffer(i);
                if (b != null) { b.position(bi.offset); b.limit(bi.offset + bi.size); b.get(d); }
                codec.releaseOutputBuffer(i, false);
                if (d.length == 0) continue;
                if ((bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { csd = d; continue; }
                boolean key = (bi.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                if (key && csd != null && !startsWithSps(d)) {
                    byte[] z = new byte[csd.length + d.length];
                    System.arraycopy(csd, 0, z, 0, csd.length);
                    System.arraycopy(d, 0, z, csd.length, d.length);
                    d = z;
                }
                Packet p = new Packet(1, key, bi.presentationTimeUs, d);
                for (Client c : clients) {
                    if (!c.video(p)) {
                        // Bağlantı yetişmiyor: veri hızını düşür, izleyen yeni anahtar kareden sürsün
                        wantKey = true;
                        if (now - lastDrop > 1000) {
                            lastDrop = now;
                            bps = Math.max(MIN_BPS, bps * 3 / 5);
                            set(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps);
                            Log.i(TAG, "Ekran videosu: bağlantı yavaş, " + bps / 1000 + " kbit/sn");
                        }
                    }
                }
            }
        }

        private void set(String k, int v) {
            try { Bundle b = new Bundle(); b.putInt(k, v); codec.setParameters(b); } catch (Throwable ignored) {}
        }

        private static boolean startsWithSps(byte[] d) {
            int i = 0;
            while (i < d.length && d[i] == 0) i++;
            // Bazı kodlayıcılar SPS'ten önce AUD (9) koyar
            if (i + 1 < d.length && d[i] == 1 && (d[i + 1] & 31) == 9) {
                i += 2;
                while (i + 2 < d.length && !(d[i] == 0 && d[i + 1] == 0 && (d[i + 2] == 1 || d[i + 2] == 0))) i++;
                while (i < d.length && d[i] == 0) i++;
            }
            return i + 1 < d.length && d[i] == 1 && (d[i + 1] & 31) == 7;
        }
    }

    // ---- Ses: AudioCap'in damgalı PCM parçaları → AAC (ya da tarayıcı AAC çözemiyorsa olduğu gibi) ----
    private static void audioLoop(Context ctx, Client c, boolean aac) {
        while (!c.closed && Screen.running()) {
            AudioCap.Sub sub;
            try {
                sub = AudioCap.subscribe(ctx);
            } catch (Exception e) {
                boolean perm = "perm".equals(e.getMessage());
                String m = perm ? "Ses izni isteniyor, birkaç saniye içinde açılacak" : String.valueOf(e.getMessage());
                c.other(new Packet(4, false, 0, m.getBytes(StandardCharsets.UTF_8)));
                try { Thread.sleep(perm ? 2000 : 4000); } catch (InterruptedException x) { return; }
                continue;
            }
            MediaCodec enc = null;
            try {
                if (aac) enc = aacEncoder();
                MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
                while (!c.closed && Screen.running()) {
                    AudioCap.Chunk k = sub.q.poll(1, java.util.concurrent.TimeUnit.SECONDS);
                    if (k == null) {
                        if (!AudioCap.running()) break;   // yakalama durdu: yeniden bağlan
                        continue;
                    }
                    if (enc == null) { c.other(new Packet(3, false, k.ptsUs, k.data)); continue; }
                    int off = 0;
                    while (off < k.data.length) {
                        int i = enc.dequeueInputBuffer(20_000);
                        if (i >= 0) {
                            ByteBuffer in = enc.getInputBuffer(i);
                            if (in == null) break;
                            in.clear();
                            int n = Math.min(in.remaining(), k.data.length - off) & ~3;
                            in.put(k.data, off, n);
                            enc.queueInputBuffer(i, 0, n, k.ptsUs + (long) (off / 4) * 1_000_000L / AudioCap.RATE, 0);
                            off += n;
                        }
                        drainAac(enc, bi, c);
                    }
                }
            } catch (InterruptedException e) {
                return;
            } catch (Throwable e) {
                Log.w(TAG, "Ekran sesi", e);
                if (aac) { c.other(new Packet(4, false, 0, "Ses kodlanamadı".getBytes(StandardCharsets.UTF_8))); }
                try { Thread.sleep(2000); } catch (InterruptedException x) { return; }
            } finally {
                AudioCap.unsubscribe(sub);
                if (enc != null) {
                    try { enc.stop(); } catch (Throwable ignored) {}
                    try { enc.release(); } catch (Throwable ignored) {}
                }
            }
        }
    }

    private static MediaCodec aacEncoder() throws Exception {
        MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, AudioCap.RATE, 2);
        f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        f.setInteger(MediaFormat.KEY_BIT_RATE, 128_000);
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16 * 1024);
        MediaCodec m = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        try {
            m.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            m.start();
        } catch (Exception e) { m.release(); throw e; }
        return m;
    }

    private static void drainAac(MediaCodec enc, MediaCodec.BufferInfo bi, Client c) {
        int i;
        while ((i = enc.dequeueOutputBuffer(bi, 0)) != MediaCodec.INFO_TRY_AGAIN_LATER) {
            if (i < 0) continue;
            ByteBuffer b = enc.getOutputBuffer(i);
            if (b != null && bi.size > 0 && (bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                int len = bi.size + 7;
                byte[] d = new byte[len];
                // ADTS başlığı: AAC-LC, 48 kHz (3), stereo
                d[0] = (byte) 0xFF; d[1] = (byte) 0xF1;
                d[2] = (byte) ((1 << 6) | (3 << 2));
                d[3] = (byte) ((2 << 6) | (len >> 11));
                d[4] = (byte) (len >> 3);
                d[5] = (byte) (((len & 7) << 5) | 0x1F);
                d[6] = (byte) 0xFC;
                b.position(bi.offset);
                b.limit(bi.offset + bi.size);
                b.get(d, 7, bi.size);
                c.other(new Packet(2, true, bi.presentationTimeUs, d));
            }
            enc.releaseOutputBuffer(i, false);
        }
    }

    private static void refuse(OutputStream os, String status, String why, boolean running) throws Exception {
        byte[] b = new JSONObject().put("error", why).put("running", running).toString().getBytes(StandardCharsets.UTF_8);
        os.write(("HTTP/1.1 " + status + "\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " + b.length
                + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        os.write(b);
        os.flush();
    }

    /**
     * GET /screen/video?audio=aac|pcm&profile=baseline : süren video (ve istenirse ses) akışı.
     * 503: ekran kapalı. 409: başka bir cihaz JPEG ile izliyor (ekran aynı anda tek yola verilir). 500: video açılamadı.
     */
    static void stream(Context ctx, OutputStream os, String audio, boolean baseline) throws Exception {
        if (!Screen.running()) { refuse(os, "503 Service Unavailable", "Ekran kapalı", false); return; }
        if (System.currentTimeMillis() - Screen.lastJpegRequest() < JPEG_BUSY_MS) {
            refuse(os, "409 Conflict", "Ekranı başka bir cihaz izliyor", true);
            return;
        }
        Screen.touch();
        Client c = new Client(baseline);
        Encoder e = join(c);
        Thread at = null;
        try {
            // Başlık ancak ilk kare gelince gider: kodlayıcı çalışmıyorsa sayfa JPEG'e dönebilsin
            Packet p = c.poll(5000);
            if (p == null) {
                boolean run = Screen.running();
                refuse(os, run ? "500 Internal Server Error" : "503 Service Unavailable",
                        run ? "Video açılamadı" + (e.error.isEmpty() ? "" : ": " + e.error) : "Ekran kapalı", run);
                return;
            }
            os.write(("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nX-Stream: h264\r\nCache-Control: no-store\r\n"
                    + "X-Accel-Buffering: no\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            if ("aac".equals(audio) || "pcm".equals(audio)) {
                final boolean aac = "aac".equals(audio);
                at = new Thread(() -> audioLoop(ctx, c, aac), "tp-video-ses");
                at.start();
            }
            while (true) {
                Screen.touch();
                write(os, p);
                p = c.poll(1000);
                if (p == null) {
                    if (c.closed) return;
                    p = new Packet(0, false, 0, new byte[0]);
                }
            }
        } finally {
            c.close();
            e.clients.remove(c);
            if (at != null) at.interrupt();
        }
    }

    private static void write(OutputStream os, Packet p) throws Exception {
        ByteBuffer b = ByteBuffer.allocate(16 + p.data.length);
        long boxMs = p.type == 1 ? System.nanoTime() / 1_000_000 - p.pts / 1000 : 0;
        b.putInt(p.data.length).put((byte) p.type).put((byte) (p.key ? 1 : 0)).putShort((short) Math.max(0, Math.min(32767, boxMs))).putLong(p.pts).put(p.data);
        os.write(b.array());
        os.flush();
    }
}
