package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.PowerManager;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.Surface;
import android.view.WindowManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;

/**
 * Kutu ekranı: Android ekranını (MediaProjection) yakalayıp JPEG kareler olarak Tesla Player'a verir
 * (Tesla, PC, Mac tarayıcısında /ekran sayfası). Dokunmalar AutoConfirmService üzerinden ekrana uygulanır.
 * Kimse bakmıyorsa saniyede en fazla 1 kare kodlanır; 3 dakika kimse bakmazsa yakalama kendiliğinden kapanır.
 */
final class Screen {
    private static final String TAG = "TeslaPlayerBox";
    private static final int MAX_SIDE = 1280;     // karenin uzun kenarı (piksel)
    private static final int JPEG_QUALITY = 60;
    private static final long ACTIVE_MS = 5_000;   // son istekten bu kadar süre sonrasına kadar "biri bakıyor"
    private static final long IDLE_STOP_MS = 180_000;

    private static final Object lock = new Object();
    private static volatile MediaProjection projection;
    private static VirtualDisplay display;
    private static ImageReader reader;
    private static HandlerThread thread;
    private static Handler handler;
    private static PowerManager.WakeLock wake;
    private static Context app;

    private static volatile byte[] jpeg;
    private static volatile long jpegNs = 0;   // karenin yakalandığı an (System.nanoTime)
    private static volatile int seq = 0;
    private static volatile int frameW = 0, frameH = 0;
    private static volatile long lastClient = 0, lastEncode = 0;
    private static volatile boolean starting = false;
    private static volatile long startAt = 0;
    private static volatile String error = "";

    private static Image held;
    private static volatile boolean encodeScheduled = false;
    private static Bitmap scratch;

    // Gerçek video (ScreenVideo) açıkken ekran kodlayıcıya verilir, JPEG yolu durur. Aynı anda yalnızca biri çalışır:
    // Android 14+ bir izinle tek bir sanal ekrana izin veriyor.
    private static final Object outLock = new Object();
    private static volatile Surface videoOut;
    private static volatile long lastJpegReq = 0;

    private Screen() {}

    static long lastJpegRequest() { return lastJpegReq; }

    /** Ekran görüntüsünü video kodlayıcının yüzeyine çevirir. false: ekran kapalı */
    static boolean videoAttach(Surface s, int w, int h, int dpi) {
        synchronized (outLock) {
            VirtualDisplay d = display;
            if (projection == null || d == null) return false;
            videoOut = s;
            d.resize(w, h, dpi);
            d.setSurface(s);
            frameW = w;
            frameH = h;
            synchronized (lock) { jpeg = null; }   // JPEG'e dönülünce eski görüntü gösterilmesin
            return true;
        }
    }

    /** Video bitti: ekran yine JPEG yoluna. */
    static void videoDetach(Surface s) {
        synchronized (outLock) {
            if (videoOut != s) return;
            videoOut = null;
            VirtualDisplay d = display;
            if (d != null) try { d.setSurface(null); } catch (Throwable ignored) {}
        }
        Handler h = handler;
        if (h != null) h.post(Screen::backToJpeg);
    }

    private static void backToJpeg() {
        synchronized (outLock) {
            if (videoOut != null || projection == null || display == null || reader == null) return;
            try {
                int[] sz = frameSize();
                if (reader.getWidth() != sz[0] || reader.getHeight() != sz[1]) newReader(sz);
                else {
                    display.resize(sz[0], sz[1], sz[2]);
                    display.setSurface(reader.getSurface());
                }
                frameW = sz[0];
                frameH = sz[1];
            } catch (Throwable e) { Log.w(TAG, "Ekran JPEG'e dönemedi", e); }
        }
    }

    /** Yeni boyutta okuyucu açar, display'i ona geçirir, sonra eskisini kapatır. */
    private static void newReader(int[] sz) {
        ImageReader old = reader;
        if (held != null) { held.close(); held = null; }
        reader = ImageReader.newInstance(sz[0], sz[1], PixelFormat.RGBA_8888, 3);
        reader.setOnImageAvailableListener(Screen::onImage, handler);
        display.resize(sz[0], sz[1], sz[2]);
        display.setSurface(reader.getSurface());
        if (old != null) old.close();
    }

    static boolean running() { return projection != null; }

    /** Ekran sayfasında şu an biri var mı (kendiliğinden pencere açıp işini bölme) */
    static boolean watched() { return projection != null && System.currentTimeMillis() - lastClient < 60_000; }

    static MediaProjection projection() { return projection; }

    /** Biri bakıyor/dinliyor: kendiliğinden kapanmasın. */
    static void touch() { lastClient = System.currentTimeMillis(); }

    /** Yakalamayı başlatır: Android'in izin penceresini açar (Otomatik onay basar). */
    static synchronized String start(Context c) {
        app = c.getApplicationContext();
        lastClient = System.currentTimeMillis();
        if (projection != null) return "Ekran açık";
        if (starting && System.currentTimeMillis() - startAt < 25_000) return "Ekran açılıyor";
        starting = true;
        startAt = System.currentTimeMillis();
        error = "";
        Expect.set("screen", 25_000);
        Intent i = new Intent(app, ScreenCaptureActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
        try {
            app.startActivity(i);
        } catch (Throwable e) {
            starting = false;
            error = "İzin penceresi açılamadı: " + e.getMessage();
            throw new RuntimeException(error);
        }
        return "Ekran açılıyor";
    }

    static void stop(Context c) {
        Intent i = new Intent(c.getApplicationContext(), ScreenService.class).setAction(ScreenService.ACTION_STOP);
        try { c.getApplicationContext().startService(i); } catch (Throwable ignored) { end(); }
    }

    static void failed(String why) {
        starting = false;
        error = why;
        Expect.clear();
        Log.w(TAG, "Ekran: " + why);
    }

    static JSONObject status() throws Exception {
        if (starting && projection == null && System.currentTimeMillis() - startAt > 25_000) {
            failed("Ekran izni alınamadı. Kutu monitöre bağlıyken çıkan pencerede \"Şimdi başlat\"a bir kez bas.");
        }
        return new JSONObject()
                .put("running", projection != null)
                .put("starting", starting && projection == null)
                .put("error", error)
                .put("w", frameW).put("h", frameH).put("seq", seq)
                .put("touch", AutoConfirmService.instance != null)
                .put("now", System.nanoTime() / 1000)   // sayfa gecikmeyi ölçmek için saatini buna göre ayarlar
                .put("live", android.os.Build.VERSION.SDK_INT >= 26);   // canlı dokunma (parmağı takip eden)
    }

    /** ScreenService (ön plan, mediaProjection türü) izin geldikten sonra çağırır. */
    static synchronized void begin(Context c, MediaProjection p) {
        app = c.getApplicationContext();
        end();
        thread = new HandlerThread("tp-ekran");
        thread.start();
        handler = new Handler(thread.getLooper());
        projection = p;
        p.registerCallback(new MediaProjection.Callback() {
            @Override public void onStop() {
                Log.i(TAG, "Ekran yakalama durdu");
                stop(app);
            }
        }, handler);
        int[] sz = frameSize();
        frameW = sz[0];
        frameH = sz[1];
        reader = ImageReader.newInstance(frameW, frameH, PixelFormat.RGBA_8888, 3);
        reader.setOnImageAvailableListener(Screen::onImage, handler);
        display = p.createVirtualDisplay("tp-ekran", frameW, frameH, sz[2],
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, handler);
        // Ekransız kutuda ekranı açık tut (kapalı ekran siyah görünür)
        try {
            PowerManager pm = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
            //noinspection deprecation
            wake = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP, "tp:ekran");
            wake.acquire();
        } catch (Throwable e) { Log.w(TAG, "Ekran uyanık tutulamadı", e); }
        starting = false;
        error = "";
        lastClient = System.currentTimeMillis();
        handler.postDelayed(Screen::watch, 2000);
        Log.i(TAG, "Ekran yakalama açık: " + frameW + "x" + frameH);
    }

    static synchronized void end() {
        MediaProjection p = projection;
        projection = null;
        videoOut = null;
        ScreenVideo.kick();
        try { if (display != null) display.release(); } catch (Throwable ignored) {}
        display = null;
        try { if (p != null) p.stop(); } catch (Throwable ignored) {}
        final ImageReader r = reader;
        final HandlerThread t = thread;
        reader = null;
        thread = null;
        handler = null;
        if (t != null) {
            t.quitSafely();
            // Sürmekte olan kodlama bitsin ki aşağıdaki temizlik onunla çakışmasın
            if (Thread.currentThread() != t) {
                try { t.join(1000); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
            }
        }
        // quitSafely sırada bekleyen kodlamayı siliyor. "Kodlama sırada" işareti açık kalırsa ekran yeniden açılınca hiç
        // kare kodlanmaz: sayfada eski görüntü donmuş kalır, dokunmalar kutuya gider ama görünmez.
        encodeScheduled = false;
        if (held != null) { try { held.close(); } catch (Throwable ignored) {} held = null; }
        try { if (r != null) r.close(); } catch (Throwable ignored) {}
        jpeg = null;   // yeni açılışta eski görüntü gösterilmesin
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Throwable ignored) {}
        wake = null;
        synchronized (lock) { lock.notifyAll(); }
    }

    /** Ekranın gerçek boyutu, uzun kenar en fazla MAX_SIDE olacak şekilde küçültülmüş: {w, h, dpi} */
    static int[] frameSize() {
        WindowManager wm = (WindowManager) app.getSystemService(Context.WINDOW_SERVICE);
        DisplayMetrics m = new DisplayMetrics();
        //noinspection deprecation
        wm.getDefaultDisplay().getRealMetrics(m);
        int w = Math.max(1, m.widthPixels), h = Math.max(1, m.heightPixels);
        double s = Math.min(1.0, (double) MAX_SIDE / Math.max(w, h));
        int fw = Math.max(2, (int) Math.round(w * s) & ~1), fh = Math.max(2, (int) Math.round(h * s) & ~1);
        return new int[]{fw, fh, Math.max(72, (int) Math.round(m.densityDpi * s))};
    }

    static int[] realSize(Context c) {
        WindowManager wm = (WindowManager) c.getSystemService(Context.WINDOW_SERVICE);
        DisplayMetrics m = new DisplayMetrics();
        //noinspection deprecation
        Display d = wm.getDefaultDisplay();
        d.getRealMetrics(m);
        return new int[]{m.widthPixels, m.heightPixels};
    }

    /** 2 sn'de bir: kimse bakmıyorsa kapat, ekran döndüyse boyutu güncelle. */
    private static void watch() {
        final Handler h = handler;   // bu arada kapatılırsa null olabilir
        if (projection == null || h == null) return;
        if (System.currentTimeMillis() - lastClient > IDLE_STOP_MS) {
            Log.i(TAG, "Ekran: 3 dakikadır bakan yok, kapatılıyor");
            stop(app);
            return;
        }
        synchronized (outLock) {
            try {
                int[] sz = frameSize();
                if (videoOut == null && (sz[0] != frameW || sz[1] != frameH)) {   // videoda boyutu ScreenVideo izler
                    newReader(sz);
                    frameW = sz[0];
                    frameH = sz[1];
                    Log.i(TAG, "Ekran döndü: " + frameW + "x" + frameH);
                }
            } catch (Throwable e) { Log.w(TAG, "Ekran boyutu", e); }
        }
        h.postDelayed(Screen::watch, 2000);
    }

    // Yeni kare: en yenisini tut, kodlamayı zamanla (biri bakıyorsa ~15 kare/sn, bakmıyorsa 1 kare/sn).
    // Son kare her zaman kodlanır, böylece ekran durduğunda da en güncel hali görünür.
    private static void onImage(ImageReader r) {
        Image img;
        try { img = r.acquireLatestImage(); } catch (Throwable e) { return; }
        if (img == null) return;
        if (r != reader) { img.close(); return; }
        if (held != null) held.close();
        held = img;
        final Handler h = handler;
        if (!encodeScheduled && h != null) {
            encodeScheduled = true;
            long gap = System.currentTimeMillis() - lastClient < ACTIVE_MS ? 66 : 1000;
            h.postDelayed(Screen::encodeHeld, Math.max(0, gap - (System.currentTimeMillis() - lastEncode)));
        }
    }

    private static void encodeHeld() {
        encodeScheduled = false;
        Image img = held;
        held = null;
        if (img == null) return;
        try {
            int w = img.getWidth(), h = img.getHeight();
            Image.Plane p = img.getPlanes()[0];
            ByteBuffer buf = p.getBuffer();
            int rowW = p.getRowStride() / p.getPixelStride();
            if (scratch == null || scratch.getWidth() != rowW || scratch.getHeight() != h) {
                if (scratch != null) scratch.recycle();
                scratch = Bitmap.createBitmap(rowW, h, Bitmap.Config.ARGB_8888);
            }
            buf.rewind();
            scratch.copyPixelsFromBuffer(buf);
            Bitmap out = rowW == w ? scratch : Bitmap.createBitmap(scratch, 0, 0, w, h);
            ByteArrayOutputStream bo = new ByteArrayOutputStream(64 * 1024);
            out.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bo);
            if (out != scratch) out.recycle();
            synchronized (lock) {
                jpeg = bo.toByteArray();
                jpegNs = img.getTimestamp();
                frameW = w;
                frameH = h;
                seq++;
                lock.notifyAll();
            }
        } catch (Throwable e) {
            Log.w(TAG, "Ekran karesi", e);
        } finally {
            lastEncode = System.currentTimeMillis();
            img.close();
        }
    }

    /** GET /screen/frame?since=N : N'den yeni kare gelene kadar en fazla 1,5 sn bekler, JPEG döner. */
    static void writeFrame(OutputStream os, int since) throws Exception {
        lastClient = lastJpegReq = System.currentTimeMillis();
        if (videoOut != null) ScreenVideo.kick();   // bu cihaz video oynatamıyor: ekran herkes için JPEG'e döner
        if (projection == null) {
            byte[] b = new JSONObject().put("error", "Ekran kapalı").put("running", false).toString().getBytes(StandardCharsets.UTF_8);
            os.write(("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                    + b.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            os.write(b);
            return;
        }
        byte[] img;
        int s;
        long ns;
        synchronized (lock) {
            long end = System.currentTimeMillis() + 1500;
            while (seq <= since && projection != null) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) break;
                lock.wait(left);
            }
            img = jpeg;
            s = seq;
            ns = jpegNs;
        }
        if (img == null || s <= since) {
            os.write(("HTTP/1.1 204 No Content\r\nX-Seq: " + s + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
                    .getBytes(StandardCharsets.UTF_8));
            return;
        }
        os.write(("HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: " + img.length + "\r\nX-Seq: " + s
                + "\r\nX-Pts: " + ns / 1000 + "\r\nX-Box-Ms: " + (System.nanoTime() - ns) / 1_000_000 + "\r\nX-W: " + frameW + "\r\nX-H: " + frameH + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.UTF_8));
        os.write(img);
    }

    /**
     * GET /screen/stream : kareleri tek bir süren bağlantıdan ardı ardına gönderir (her kare için ayrı istek yok,
     * hotspot üzerinden daha akıcı). Her kare 12 baytlık başlıkla gelir: uzunluk(4) seq(4) en(2) boy(2), big-endian,
     * ardından o uzunlukta JPEG. Yeni kare 1 sn gelmezse uzunluk 0'lı başlık (canlı tutma) yollanır, bağlantı kopmasın.
     */
    static void writeStream(OutputStream os) throws Exception {
        lastClient = lastJpegReq = System.currentTimeMillis();
        if (videoOut != null) ScreenVideo.kick();
        if (projection == null) {
            byte[] b = new JSONObject().put("error", "Ekran kapalı").put("running", false).toString().getBytes(StandardCharsets.UTF_8);
            os.write(("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: "
                    + b.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            os.write(b);
            return;
        }
        os.write(("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nX-Stream: jpeg\r\nCache-Control: no-store\r\n"
                + "X-Accel-Buffering: no\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        os.flush();
        int sent = -1;
        byte[] hdr = new byte[12];
        while (projection != null) {
            byte[] img;
            int s, w, h;
            synchronized (lock) {
                long end = System.currentTimeMillis() + 1000;
                while (seq <= sent && projection != null) {
                    long left = end - System.currentTimeMillis();
                    if (left <= 0) break;
                    lock.wait(left);
                }
                img = jpeg;
                s = seq;
                w = frameW;
                h = frameH;
            }
            lastClient = lastJpegReq = System.currentTimeMillis();
            int len = (img != null && s > sent) ? img.length : 0;
            if (len > 0) sent = s;
            hdr[0] = (byte) (len >>> 24); hdr[1] = (byte) (len >>> 16); hdr[2] = (byte) (len >>> 8); hdr[3] = (byte) len;
            hdr[4] = (byte) (s >>> 24);   hdr[5] = (byte) (s >>> 16);   hdr[6] = (byte) (s >>> 8);   hdr[7] = (byte) s;
            hdr[8] = (byte) (w >>> 8);    hdr[9] = (byte) w;            hdr[10] = (byte) (h >>> 8);  hdr[11] = (byte) h;
            os.write(hdr);
            if (len > 0) os.write(img);
            os.flush();
        }
    }
}
