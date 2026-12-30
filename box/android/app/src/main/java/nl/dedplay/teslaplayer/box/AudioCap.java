package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.AudioTimestamp;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;

/**
 * Kutunun sesi: ekran paylaşılırken diğer uygulamaların çaldığı ses (Android 10+ AudioPlaybackCapture)
 * yakalanır ve Ekran sayfasına ham PCM (48 kHz, stereo, 16 bit) olarak akıtılır; tarayıcı Web Audio ile çalar.
 * Kimse dinlemiyorsa 10 sn sonra yakalama durur.
 */
final class AudioCap {
    private static final String TAG = "TeslaPlayerBox";
    static final int RATE = 48000;
    private static final int CHUNK = 3840; // 20 ms
    /** Yakalanan ses parçası; ptsUs: ilk örneğin zamanı (ekran videosunun damgalarıyla aynı saat, System.nanoTime) */
    static final class Chunk {
        final byte[] data; final long ptsUs;
        Chunk(byte[] data, long ptsUs) { this.data = data; this.ptsUs = ptsUs; }
    }
    static final class Sub { final BlockingQueue<Chunk> q = new ArrayBlockingQueue<>(50); }
    private static final List<Sub> subs = new CopyOnWriteArrayList<>();
    private static Thread thread;
    private static volatile AudioRecord rec;

    private AudioCap() {}

    static boolean hasPermission(Context c) {
        return Build.VERSION.SDK_INT < 23 || c.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean running() { return rec != null; }

    static Sub subscribe(Context c) throws Exception {
        Sub s = new Sub();
        subs.add(s);
        try { ensure(c); } catch (Exception e) { subs.remove(s); throw e; }
        return s;
    }

    static void unsubscribe(Sub s) { subs.remove(s); }

    private static synchronized void ensure(Context c) throws Exception {
        if (Build.VERSION.SDK_INT < 29) throw new Exception("Kutunun sesi için Android 10 veya üstü gerekli");
        MediaProjection p = Screen.projection();
        if (p == null) throw new Exception("Ekran kapalı");
        if (!hasPermission(c)) {
            // İzin penceresini aç; Otomatik onay basar (ya da Ekran sayfasında dokunarak verilir)
            Expect.set("perm", 20_000);
            try {
                c.startActivity(new Intent(c, AudioPermActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS));
            } catch (Throwable ignored) {}
            throw new Exception("perm");
        }
        if (thread != null && thread.isAlive() && rec != null) return;
        AudioPlaybackCaptureConfiguration cfg = new AudioPlaybackCaptureConfiguration.Builder(p)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build();
        AudioFormat f = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                .build();
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord r = new AudioRecord.Builder()
                .setAudioFormat(f)
                .setBufferSizeInBytes(Math.max(min * 2, CHUNK * 8))
                .setAudioPlaybackCaptureConfig(cfg)
                .build();
        if (r.getState() != AudioRecord.STATE_INITIALIZED) {
            r.release();
            throw new Exception("Kutunun sesi yakalanamadı");
        }
        r.startRecording();
        rec = r;
        Log.i(TAG, "Kutunun sesi yakalanıyor");
        thread = new Thread(() -> {
            byte[] buf = new byte[CHUNK];
            long idleSince = 0, frames = 0, baseUs = Long.MIN_VALUE;
            AudioTimestamp ts = new AudioTimestamp();
            try {
                while (rec == r && Screen.running()) {
                    int n = r.read(buf, 0, buf.length);
                    if (n <= 0) { try { Thread.sleep(10); } catch (InterruptedException e) { break; } continue; }
                    // Damga: örnek sayısıyla düzgün ilerler; gerçek saatten 60 ms'den çok ayrılırsa yeniden ayarlanır
                    long posUs = frames * 1_000_000L / RATE;
                    frames += n / 4;
                    long realUs;
                    if (r.getTimestamp(ts, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS && ts.nanoTime > 0) {
                        realUs = ts.nanoTime / 1000 - ts.framePosition * 1_000_000L / RATE;
                    } else {
                        realUs = System.nanoTime() / 1000 - frames * 1_000_000L / RATE;
                    }
                    if (baseUs == Long.MIN_VALUE || Math.abs(realUs - baseUs) > 60_000) baseUs = realUs;
                    if (subs.isEmpty()) {
                        long now = System.currentTimeMillis();
                        if (idleSince == 0) idleSince = now;
                        else if (now - idleSince > 10_000) break;
                        continue;
                    }
                    idleSince = 0;
                    Chunk copy = new Chunk(Arrays.copyOf(buf, n), baseUs + posUs);
                    for (Sub s : subs) {
                        if (!s.q.offer(copy)) { s.q.clear(); s.q.offer(copy); }
                    }
                }
            } finally {
                try { r.stop(); } catch (Throwable ignored) {}
                r.release();
                synchronized (AudioCap.class) { if (rec == r) rec = null; }
                Log.i(TAG, "Kutunun sesi durdu");
            }
        }, "tp-ses");
        thread.start();
    }

    /** GET /screen/audio : süren ham PCM akışı (bağlantı kapanana kadar). */
    static void stream(Context c, OutputStream os) throws Exception {
        Sub sub;
        try {
            sub = subscribe(c);
        } catch (Exception e) {
            boolean perm = "perm".equals(e.getMessage());
            byte[] b = new JSONObject().put("error", perm ? "Ses izni isteniyor, birkaç saniye içinde açılacak" : e.getMessage())
                    .put("retry", perm).toString().getBytes(StandardCharsets.UTF_8);
            os.write(("HTTP/1.1 409 Conflict\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " + b.length
                    + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            os.write(b);
            return;
        }
        try {
            os.write(("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nX-Rate: " + RATE
                    + "\r\nX-Channels: 2\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            os.flush();
            byte[] silence = new byte[CHUNK];
            while (Screen.running()) {
                Chunk b = sub.q.poll(1, TimeUnit.SECONDS);
                os.write(b != null ? b.data : silence); // sessizlik: bağlantı canlı kalsın
                os.flush();
                Screen.touch();
            }
        } finally {
            unsubscribe(sub);
        }
    }
}
