package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;

import org.json.JSONObject;

/**
 * Kutunun GPS'i: araç hareketli mi. Dashcam aktarımı (dashcam-sync.js) yalnızca hareketliyken çekilenleri sunucuya gönderir.
 * Konum kutudan çıkmaz. Yalnızca son konum kutuda saklanır (gps_son; kutu kapalıyken araç yerinden oynadı mı diye), konum geçmişi tutulmaz.
 */
final class Gps {
    private static final String TAG = "TeslaPlayerBox";
    private static final float MOVING = 1.4f;      // m/sn (5 km/sa)
    private static final float MAX_ERROR = 50f;    // metre: bundan belirsiz konum sayılmaz
    private static HandlerThread thread;
    private static volatile boolean started = false;
    private static volatile long fixAt = 0, movingAt = 0;
    private static volatile float speed = 0;
    private static int fast = 0;
    private static volatile int satsUsed = -1, satsSeen = -1, signal = -1;   // signal: en iyi 4 uydunun ortalaması (dB-Hz)
    private static volatile long satsAt = 0;

    private Gps() {}

    private static boolean has(Context c, String perm) { return c.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED; }
    static boolean hasPermission(Context c) { return has(c, Manifest.permission.ACCESS_FINE_LOCATION); }
    /** Kutu açılınca (ekranda uygulama yokken) da okuyabilmek için "her zaman" izni */
    static boolean hasBackground(Context c) { return Build.VERSION.SDK_INT < 29 || has(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION); }
    private static LocationManager lm(Context c) { return (LocationManager) c.getSystemService(Context.LOCATION_SERVICE); }
    static boolean supported(Context c) {
        try { return lm(c).getAllProviders().contains(LocationManager.GPS_PROVIDER); } catch (Throwable t) { return false; }
    }
    private static boolean enabled(Context c) {
        try { return lm(c).isProviderEnabled(LocationManager.GPS_PROVIDER); } catch (Throwable t) { return false; }
    }

    private static final LocationListener listener = new LocationListener() {
        @Override public void onLocationChanged(Location l) {
            if (!l.hasAccuracy() || l.getAccuracy() > MAX_ERROR || !l.hasSpeed()) return;
            float v = l.getSpeed();
            // Dururken konum oynayabilir: hızın hata payı hızdan büyükse hareket sayma
            boolean sure = Build.VERSION.SDK_INT < 26 || !l.hasSpeedAccuracy() || l.getSpeedAccuracyMetersPerSecond() < v;
            long now = SystemClock.elapsedRealtime();
            fast = v >= MOVING && sure ? fast + 1 : 0;
            if (fast >= 2) movingAt = now;
            speed = v;
            fixAt = now;
            if (l.getAccuracy() <= 30f) place(l, now);
        }
        // Eski Android'de bunlar yazılmazsa uygulama çöküyor
        @Override public void onStatusChanged(String p, int s, Bundle b) {}
        @Override public void onProviderEnabled(String p) {}
        @Override public void onProviderDisabled(String p) {}
    };

    // ---- Kutu kapalıyken araç yerinden oynadı mı: son konum kutuda saklanır, açılınca ilk konumla karşılaştırılır.
    // Dışarıya konum değil, yalnızca aradaki uzaklık verilir.
    private static volatile Context app;
    private static volatile long gapFrom = 0, gapTo = 0;
    private static volatile int gapMeters = -1;
    private static int good = 0;
    private static long savedAt = 0;

    private static void place(Location l, long now) {
        Context c = app;
        if (c == null || ++good < 5) return;   // ilk konumlar oynak olabilir
        android.content.SharedPreferences p = c.getSharedPreferences("gps_son", Context.MODE_PRIVATE);
        long wall = System.currentTimeMillis();
        if (good == 5 && p.contains("t")) {
            float[] d = new float[1];
            Location.distanceBetween(Double.longBitsToDouble(p.getLong("a", 0)), Double.longBitsToDouble(p.getLong("b", 0)), l.getLatitude(), l.getLongitude(), d);
            gapFrom = p.getLong("t", 0);
            gapMeters = Math.round(d[0]);
            gapTo = wall;
        }
        if (savedAt != 0 && now - savedAt < 30000) return;
        savedAt = now;
        p.edit().putLong("a", Double.doubleToRawLongBits(l.getLatitude())).putLong("b", Double.doubleToRawLongBits(l.getLongitude())).putLong("t", wall).apply();
    }

    /** Araç son ms içinde hareket etti mi (GPS yoksa false) */
    static boolean movedWithin(long ms) { return movingAt != 0 && SystemClock.elapsedRealtime() - movingAt < ms; }

    /** Uydu sayısı ve sinyal gücü (Box sayfasının sol sütunu). */
    private static final class Sats extends GnssStatus.Callback {
        private static final Sats I = new Sats();
        static void start(Context c) { stop(c); lm(c).registerGnssStatusCallback(I, new Handler(thread.getLooper())); }
        static void stop(Context c) { lm(c).unregisterGnssStatusCallback(I); }
        @Override public void onSatelliteStatusChanged(GnssStatus s) {
            int used = 0, seen = 0;
            float[] cn = new float[s.getSatelliteCount()];
            for (int i = 0; i < cn.length; i++) {
                cn[i] = s.getCn0DbHz(i);
                if (cn[i] > 0) seen++;
                if (s.usedInFix(i)) used++;
            }
            java.util.Arrays.sort(cn);
            int n = Math.min(4, seen);
            float sum = 0;
            for (int i = 0; i < n; i++) sum += cn[cn.length - 1 - i];
            satsUsed = used; satsSeen = seen; signal = n == 0 ? 0 : Math.round(sum / n);
            satsAt = SystemClock.elapsedRealtime();
        }
    }

    /** İzin varsa dinlemeye başla; bekçi her turda çağırır (izin sonradan verilince kendiliğinden başlar) */
    @SuppressLint("MissingPermission")
    static synchronized void ensure(Context ctx) {
        Context c = ctx.getApplicationContext();
        app = c;
        if (started || !Prefs.camSeen(c) || !hasPermission(c) || !supported(c)) return;
        try {
            if (thread == null) { thread = new HandlerThread("gps"); thread.start(); }
            lm(c).requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, listener, thread.getLooper());
            started = true;
            try { Sats.start(c); } catch (Throwable t) { Log.w(TAG, "GPS uydu bilgisi yok", t); }
            Log.i(TAG, "GPS dinleniyor");
        } catch (Throwable t) { Log.w(TAG, "GPS açılamadı", t); }
    }

    /** İzin değişince Android dinlemeyi kesebilir: baştan başlat */
    static synchronized void restart(Context c) {
        if (started) { try { lm(c).removeUpdates(listener); } catch (Throwable ignored) {} started = false; }
        ensure(c);
    }

    /** Dashcam sayfasındaki "GPS izni ver": konumu aç, izin pencerelerini aç (Otomatik onay basar) */
    static String ask(Context c) throws Exception {
        if (!supported(c)) throw new Exception("Bu kutuda GPS bulunamadı");
        if (!enabled(c) && Status.canRepairAccessibility(c)) {
            try { Settings.Secure.putInt(c.getContentResolver(), Settings.Secure.LOCATION_MODE, Settings.Secure.LOCATION_MODE_HIGH_ACCURACY); }
            catch (Throwable t) { Log.w(TAG, "Konum açılamadı", t); }
        }
        if (!hasPermission(c) || !hasBackground(c)) {
            c.startActivity(new Intent(c, GpsPermActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return "Konum izni isteniyor, birkaç saniye sürer";
        }
        if (!enabled(c)) {
            c.startActivity(new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return "Kutunun ekranında konum ayarları açıldı: Box > Ekran'dan konumu aç";
        }
        restart(c);
        return "GPS izni tamam";
    }

    static JSONObject status(Context c) throws Exception {
        long now = SystemClock.elapsedRealtime();
        boolean sats = satsAt != 0 && now - satsAt < 10000;
        return new JSONObject().put("satsUsed", sats ? satsUsed : -1).put("satsSeen", sats ? satsSeen : -1).put("signal", sats ? signal : -1)
                .put("supported", supported(c)).put("permission", hasPermission(c)).put("always", hasBackground(c)).put("enabled", enabled(c))
                .put("fixAgeMs", fixAt == 0 ? -1 : now - fixAt).put("movingAgeMs", movingAt == 0 ? -1 : now - movingAt)
                .put("gapFrom", gapFrom).put("gapTo", gapTo).put("gapMeters", gapMeters)
                .put("speedKmh", Math.round(speed * 36) / 10.0);
    }
}
