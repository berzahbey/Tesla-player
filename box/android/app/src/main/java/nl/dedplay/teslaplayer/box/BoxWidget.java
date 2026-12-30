package nl.dedplay.teslaplayer.box;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import android.util.TypedValue;
import android.widget.RemoteViews;
import android.widget.Toast;

import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Calendar;
import java.util.Locale;

/**
 * Kutunun ana ekranındaki widget: dashcam, internet ve araç durumu, "Kaydı durdur / başlat" ve kısayollar.
 * Box sayfasının okuduğu durumu kutunun içinden (127.0.0.1) okur; internet, kamera ve hotspot'a dokunmaz.
 * Az iş yapar: widget eklenmemişse ya da ekran kapalıysa hiç sormaz, görünen bir şey değişmediyse yeniden çizmez.
 */
public class BoxWidget extends AppWidgetProvider {
    private static final String TAG = "TeslaPlayerBox";
    private static final long EVERY_MS = 15_000;
    private static final String STOP = "nl.dedplay.teslaplayer.box.WIDGET_STOP", START = "nl.dedplay.teslaplayer.box.WIDGET_START",
            HOL_ON = "nl.dedplay.teslaplayer.box.WIDGET_HOLIDAY_ON", HOL_OFF = "nl.dedplay.teslaplayer.box.WIDGET_HOLIDAY_OFF";
    static final int OK = Color.rgb(123, 216, 143), BAD = Color.rgb(255, 107, 107), WARN = Color.rgb(255, 190, 70), DIM = Color.rgb(119, 119, 119);

    private static Handler handler;
    private static Runnable loop;       // tek döngü: her turda önce eskisi sıradan çıkarılır
    private static String drawn = "";   // son çizilen görünüm (yalnızca widget iş parçacığında)

    /** Widget'ta görünen her şey */
    static final class View {
        String cam = "…", camSub = "", net = "…", netSub = "", car = "…", carSub = "";
        int camDot = DIM, netDot = DIM, carDot = DIM;
        Boolean stopped = null;   // null: bilinmiyor, kayıt düğmesi çalışmaz
        Boolean holiday = null;   // Tatil modu; null: bilinmiyor
        boolean busy = false;
        String sig() {
            return cam + '|' + camSub + '|' + camDot + '|' + net + '|' + netSub + '|' + netDot + '|' + car + '|' + carSub + '|' + carDot + '|' + stopped + '|' + holiday + '|' + busy;
        }
    }

    // ---------- Yenileme ----------
    static synchronized void start(Context ctx) {
        final Context c = ctx.getApplicationContext();
        if (handler == null) {
            HandlerThread t = new HandlerThread("widget", android.os.Process.THREAD_PRIORITY_BACKGROUND);
            t.start();
            handler = new Handler(t.getLooper());
            loop = () -> tick(c, false);
        }
        handler.post(() -> tick(c, true));
    }

    private static int[] ids(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);   // null: cihaz widget desteklemiyor
        return m == null ? new int[0] : m.getAppWidgetIds(new ComponentName(c, BoxWidget.class));
    }

    private static void tick(Context c, boolean force) {
        handler.removeCallbacks(loop);
        try {
            if (ids(c).length == 0) return;   // widget yok: dur (eklenince onUpdate yeniden başlatır)
            PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
            if (force || pm == null || pm.isInteractive()) draw(c, read(c), force);
        } catch (Throwable t) { Log.w(TAG, "Widget", t); }
        handler.postDelayed(loop, EVERY_MS);
    }

    @Override public void onUpdate(Context c, AppWidgetManager m, int[] ids) { start(c); }
    @Override public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle o) { start(c); }

    @Override public void onReceive(Context ctx, Intent i) {
        String a = i.getAction();
        final boolean hol = HOL_ON.equals(a) || HOL_OFF.equals(a);
        if (!hol && !STOP.equals(a) && !START.equals(a)) { super.onReceive(ctx, i); return; }
        final Context c = ctx.getApplicationContext();
        final PendingResult done = goAsync();
        start(c);
        handler.post(() -> {
            try {
                View v = read(c);
                v.busy = true;
                draw(c, v, true);
                if (hol) {
                    JSONObject j = call("/api/dashcam/holiday", new JSONObject().put("on", HOL_ON.equals(a)));
                    JSONObject box = j.optJSONObject("box"), w = box == null ? null : box.optJSONObject("send");
                    String text = HOL_ON.equals(a) ? "Tatil modu açık: SIM'den yalnızca acil kayıtlar gidiyor"
                            : "Tatil modu kapalı" + (w != null && w.optInt("count") > 0 ? ": bekleyen " + size(w.optLong("bytes")) + " kayıt SIM'den gidiyor" : "");
                    new Handler(Looper.getMainLooper()).post(() -> Toast.makeText(c, text, Toast.LENGTH_LONG).show());
                } else call("/api/dashcam/stop", new JSONObject().put("on", STOP.equals(a)));
            } catch (Throwable t) {
                Log.w(TAG, "Widget: kayıt değiştirilemedi", t);
                new Handler(Looper.getMainLooper()).post(() -> Toast.makeText(c, hol ? "Tatil modu değiştirilemedi" : "Dashcam kaydı değiştirilemedi", Toast.LENGTH_LONG).show());
            }
            tick(c, true);
            done.finish();
        });
    }

    // ---------- Durum ----------
    private static JSONObject call(String path, JSONObject body) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL("http://127.0.0.1:" + BuildConfig.SERVER_PORT + path).openConnection();
        try {
            h.setConnectTimeout(1500);
            h.setReadTimeout(3000);
            if (body != null) {
                h.setRequestMethod("POST");
                h.setDoOutput(true);
                h.setRequestProperty("Content-Type", "application/json");
                h.getOutputStream().write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            if (h.getResponseCode() != 200) throw new Exception("HTTP " + h.getResponseCode());
            return new JSONObject(Util.readAll(h.getInputStream()));
        } finally { h.disconnect(); }
    }

    private static View read(Context c) {
        JSONObject dash = null, sys = null, gps = null;
        try { dash = call("/api/dashcam/sync", null); } catch (Exception ignored) { /* sunucu henüz açılmadı */ }
        try { sys = SysInfo.build(c); } catch (Exception ignored) { }
        try { gps = Gps.status(c); } catch (Exception ignored) { }
        return view(dash, sys, gps, Calendar.getInstance());
    }

    /** Sözcükler Box sayfasındakilerle (box.html: dcWord, renderGps) aynı */
    static View view(JSONObject d, JSONObject sys, JSONObject g, Calendar now) {
        View v = new View();
        if (d == null) {
            v.cam = "Bekleniyor";
            v.camSub = "Sunucu açılıyor";
        } else {
            JSONObject cam = d.optJSONObject("camera");
            // null: henüz bilinmiyor
            Boolean ok = cam == null || cam.isNull("ok") ? null : cam.optBoolean("ok");
            Boolean on = d.isNull("onCamera") ? null : d.optBoolean("onCamera");
            boolean stopped = d.optBoolean("stopped"), bad = "bad".equals(d.optString("level"));
            boolean off = Boolean.FALSE.equals(on) || (Boolean.FALSE.equals(ok) && !Boolean.TRUE.equals(on));
            v.stopped = stopped;
            v.holiday = d.isNull("holiday") ? null : d.optBoolean("holiday");
            if (d.optBoolean("live")) { v.cam = "Canlı izleniyor"; v.camDot = OK; }
            else if (d.optLong("pausedUntil") > 0) { v.cam = "Ara verildi"; v.camDot = WARN; }
            else if (off) { v.cam = "Bağlı değil"; v.camDot = BAD; }
            else if (Boolean.FALSE.equals(ok)) { v.cam = "Okunamıyor"; v.camDot = BAD; }
            else if (Boolean.TRUE.equals(ok) || Boolean.TRUE.equals(on)) { v.cam = "Bağlı"; v.camDot = OK; }
            else v.cam = "Kontrol ediliyor";
            if (stopped) { v.camSub = "Kayıt durduruldu"; if (v.camDot == OK) v.camDot = WARN; }
            else if (off) v.camSub = "Kayıt yapılmıyor";
            else if (bad) { v.camSub = d.optString("text"); v.camDot = BAD; }
            else v.camSub = sending(d, g);
            JSONObject day = d.optJSONObject("day");
            String today = now.get(Calendar.YEAR) + "-" + (now.get(Calendar.MONTH) + 1) + "-" + now.get(Calendar.DAY_OF_MONTH);
            v.netSub = "Bugün " + size(day != null && today.equals(day.optString("d")) ? day.optLong("sent") : 0) + " kayıt";   // sunucuya giden dashcam verisi
        }
        if (sys != null) {
            String via = sys.optString("via");
            boolean net = sys.optBoolean("internet");
            String name = "mobil".equals(via) ? "SIM" : "wifi".equals(via) ? "Wi‑Fi" : "kablo".equals(via) ? "Kablo" : "";
            v.net = "yok".equals(via) || via.isEmpty() ? "Yok" : name.isEmpty() ? (net ? "Bağlı" : "Yok") : net ? name + " bağlı" : "Yok (" + name + ")";
            v.netDot = net ? OK : BAD;
        }
        if (g != null) {
            long fix = g.optLong("fixAgeMs", -1), mov = g.optLong("movingAgeMs", -1);
            if (!g.optBoolean("supported")) { v.car = "Bilinmiyor"; v.carSub = "GPS bulunamadı"; }
            else if (!g.optBoolean("permission")) { v.car = "Bilinmiyor"; v.carSub = "GPS izni yok"; v.carDot = WARN; }
            else if (!g.optBoolean("enabled")) { v.car = "Bilinmiyor"; v.carSub = "Konum kapalı"; v.carDot = WARN; }
            else if (fix < 0 || fix >= 10_000) { v.car = "Bilinmiyor"; v.carSub = "GPS aranıyor"; }
            else {
                boolean moving = mov >= 0 && mov < 15_000;
                v.car = moving ? "Hareketli" : "Duruyor";
                v.carSub = "GPS sinyali var";
                v.carDot = moving ? OK : DIM;
            }
        }
        return v;
    }

    /** Şu an gerçekten ne oluyor: gönderilen dosya var mı, yoksa araç durduğu için kayıtlar kutuda mı kalıyor */
    private static String sending(JSONObject d, JSONObject g) {
        org.json.JSONArray up = d.optJSONArray("up");
        if (up != null && up.length() > 0) return "Sunucuya gidiyor";
        JSONObject box = d.optJSONObject("box"), ev = box == null ? null : box.optJSONObject("event");
        boolean event = ev != null && ev.optInt("count") > 0;   // sırada acil kayıt var: dururken de gider
        if (d.optBoolean("holidayWait") && !event) return "Tatil modu: kutuda";
        long fix = g == null ? -1 : g.optLong("fixAgeMs", -1), mov = g == null ? -1 : g.optLong("movingAgeMs", -1);
        boolean parked = fix >= 0 && fix < 10_000 && (mov < 0 || mov > 180_000);   // dashcam-sync.js: GRACE (3 dk)
        if (parked && !event && d.optBoolean("skipStill")) return "Kutuda saklanıyor";
        return event || d.optInt("onBox") > 0 || d.optInt("onCamCount") > 0 ? "Gönderim bekliyor" : "Gönderilecek yok";
    }

    static String size(long b) {
        Locale tr = new Locale("tr");
        return b <= 0 ? "0 MB" : b < 1_000_000 ? "1 MB" : b < 1_000_000_000L ? (b / 1_000_000) + " MB" : String.format(tr, "%.1f GB", b / 1e9);
    }

    // ---------- Çizim ----------
    private static void draw(Context c, View v, boolean force) {
        String sig = v.sig();
        if (!force && sig.equals(drawn)) return;
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        for (int id : ids(c)) {
            Bundle o = m.getAppWidgetOptions(id);
            // Yatay ekranda: genişlik MAX_WIDTH, yükseklik MIN_HEIGHT (dp)
            m.updateAppWidget(id, views(c, v, o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH), o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)));
        }
        drawn = sig;
    }

    static RemoteViews views(Context c, View v, int w, int h) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.box_widget);
        // Yazılar widget'ın boyuyla büyür (kutu 1 metreden okunuyor)
        float k = w > 0 && h > 0 ? Math.max(0.8f, Math.min(1.7f, Math.min(w / 460f, h / 150f))) : 1f;
        cell(r, k, R.id.w_cam_t, R.id.w_cam_dot, R.id.w_cam, R.id.w_cam_s, v.cam, v.camSub, v.camDot);
        cell(r, k, R.id.w_net_t, R.id.w_net_dot, R.id.w_net, R.id.w_net_s, v.net, v.netSub, v.netDot);
        cell(r, k, R.id.w_gps_t, R.id.w_gps_dot, R.id.w_gps, R.id.w_gps_s, v.car, v.carSub, v.carDot);
        // Alt sırada beş düğme var: yazıları genişliğe göre biraz daha küçük, dar widget'ta kısa
        boolean narrow = w > 0 && w < 440;
        float kb = w > 0 ? Math.max(0.75f, Math.min(k, w / (narrow ? 430f : 580f))) : k;
        for (int id : new int[]{R.id.w_rec_l, R.id.w_hol_l, R.id.w_player_l, R.id.w_files_l, R.id.w_dash_l}) size(r, id, 14 * kb);

        boolean stopped = Boolean.TRUE.equals(v.stopped), can = v.stopped != null && !v.busy;
        r.setTextViewText(R.id.w_rec_l, v.busy ? "Bekleyin…" : v.stopped == null ? "Kayıt" : stopped ? (narrow ? "Başlat" : "Kaydı başlat") : narrow ? "Durdur" : "Kaydı durdur");
        boolean hol = Boolean.TRUE.equals(v.holiday), canHol = v.holiday != null && !v.busy;
        r.setTextViewText(R.id.w_hol_l, narrow || v.holiday == null ? "Tatil" : hol ? "Tatil: açık" : "Tatil: kapalı");
        // Dar widget'ta yazı sığsın diye simgeler çizilmez
        boolean icons = w <= 0 || w >= 500;
        icon(r, R.id.w_rec_l, icons, stopped || v.stopped == null ? R.drawable.widget_ic_rec : R.drawable.widget_ic_stop);
        icon(r, R.id.w_hol_l, icons, R.drawable.widget_ic_holiday);
        icon(r, R.id.w_player_l, icons, R.drawable.widget_ic_play);
        icon(r, R.id.w_files_l, icons, R.drawable.widget_ic_files);
        icon(r, R.id.w_dash_l, icons, R.drawable.widget_ic_cam);
        r.setInt(R.id.w_rec, "setBackgroundResource", !can ? R.drawable.widget_btn : stopped ? R.drawable.widget_btn_start : R.drawable.widget_btn_stop);
        // Düğme yazdığı işi yapar: widget eskimiş olsa da tersini yapmaz
        int f = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        r.setOnClickPendingIntent(R.id.w_rec, !can ? null : PendingIntent.getBroadcast(c, 0,
                new Intent(c, BoxWidget.class).setAction(stopped ? START : STOP).addFlags(Intent.FLAG_RECEIVER_FOREGROUND), f));
        r.setInt(R.id.w_hol, "setBackgroundResource", hol ? R.drawable.widget_btn_start : R.drawable.widget_btn);
        r.setOnClickPendingIntent(R.id.w_hol, !canHol ? null : PendingIntent.getBroadcast(c, 0,
                new Intent(c, BoxWidget.class).setAction(hol ? HOL_OFF : HOL_ON).addFlags(Intent.FLAG_RECEIVER_FOREGROUND), f));
        r.setOnClickPendingIntent(R.id.w_root, PendingIntent.getActivity(c, 10, new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), f));
        page(c, r, R.id.w_player, "/", f);
        page(c, r, R.id.w_files, "/dosya", f);
        page(c, r, R.id.w_dash, "/dosya#~dashcam", f);
        return r;
    }

    private static void cell(RemoteViews r, float k, int title, int dot, int main, int sub, String a, String b, int color) {
        size(r, title, 12 * k);
        size(r, dot, 15 * k);
        size(r, main, 17 * k);
        size(r, sub, 12 * k);
        r.setTextColor(dot, color);
        r.setTextViewText(main, a);
        r.setTextViewText(sub, b);
    }

    private static void icon(RemoteViews r, int id, boolean show, int res) { r.setTextViewCompoundDrawablesRelative(id, show ? res : 0, 0, 0, 0); }

    private static void size(RemoteViews r, int id, float sp) { r.setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_SP, sp); }

    /** Player sayfasını kutunun tarayıcısında aç (uygulamadaki "Player'ı bu ekranda aç" ile aynı yol) */
    private static void page(Context c, RemoteViews r, int id, String path, int flags) {
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:" + BuildConfig.SERVER_PORT + path)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        r.setOnClickPendingIntent(id, PendingIntent.getActivity(c, id, i, flags));
    }
}
