package nl.dedplay.teslaplayer.box;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Otomatik onay: kutunun ekranı olmadığı için Android'in "İzin ver / Eşle / Yükle" pencerelerini onaylar.
 * Yalnızca Kutu ayarları sayfasından bir işlem başlatıldıktan sonraki kısa süre içinde (Expect) ve yalnızca
 * Android'in ayarlar, Bluetooth ve uygulama kurulum pencerelerinde çalışır.
 *
 * Kutu ekranı: Tesla Player'daki Ekran sayfasında yapılan dokunma, kaydırma, Geri/Ana ekran ve yazı
 * buradan kutunun ekranına uygulanır (yalnızca o sayfadan gelen komutlarla; kendiliğinden hiçbir şey yapmaz).
 */
public class AutoConfirmService extends AccessibilityService {
    static volatile AutoConfirmService instance;

    private static final String TAG = "TeslaPlayerBox";
    private static final String VPN_DIALOG = "com.android.vpndialogs";
    private static final Set<String> PACKAGES = new HashSet<>(Arrays.asList(
            "com.android.settings", "com.android.bluetooth", "com.google.android.bluetooth",
            "com.android.packageinstaller", "com.google.android.packageinstaller",
            "com.android.permissioncontroller", "com.google.android.permissioncontroller",
            "com.android.systemui", VPN_DIALOG));
    // Olumlu düğme yazıları (Türkçe / İngilizce); önce Android'in standart "button1"i denenir
    private static final List<String> POSITIVE = Arrays.asList(
            "Kaydet", "Eşle", "Eşleştir", "İzin ver", "Yükle", "Güncelle", "Tamam", "Evet", "Aç", "Şimdi başlat", "Başlat",
            "Uygulamayı kullanırken", "Uygulama kullanılırken", "Uygulamayı kullanırken izin ver", "Yalnızca bu sefer",
            "Save", "Pair", "Allow", "Install", "Update", "OK", "Yes", "Turn on", "Start now", "Start",
            "While using the app", "Allow while using the app", "Only this time");

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    // ---- Kutu ekranı: uzaktan dokunma ----
    // x, y: 0..1 arası (ekranın genişliğine/yüksekliğine oranı)
    String tap(double x, double y, long ms) {
        int[] s = Screen.realSize(this);
        Path p = new Path();
        p.moveTo(px(x, s[0]), px(y, s[1]));
        return gesture(p, Math.max(1, ms));
    }

    /** Çift dokunma: iki kısa dokunuş tek hareket olarak (aralarında 120 ms) — ağ gecikmesi araya girmez. */
    String doubleTap(double x, double y) {
        if (Build.VERSION.SDK_INT < 24) return "Bu Android sürümünde dokunma yok";
        int[] s = Screen.realSize(this);
        Path p1 = new Path(), p2 = new Path();
        p1.moveTo(px(x, s[0]), px(y, s[1]));
        p2.moveTo(px(x, s[0]), px(y, s[1]));
        GestureDescription g = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p1, 0, 60))
                .addStroke(new GestureDescription.StrokeDescription(p2, 180, 60)).build();
        return dispatchGesture(g, null, null) ? "ok" : "Dokunma uygulanamadı";
    }

    String swipe(double x1, double y1, double x2, double y2, long ms) {
        int[] s = Screen.realSize(this);
        Path p = new Path();
        p.moveTo(px(x1, s[0]), px(y1, s[1]));
        p.lineTo(px(x2, s[0]), px(y2, s[1]));
        return gesture(p, Math.max(50, Math.min(ms, 3000)));
    }

    /**
     * Basılı tutup sürükle (ana ekranda uygulamayı taşımak / kaldırmak için): başlangıçta basılı tutar, parmağı
     * kaldırmadan hedefe götürür, hedefte kısa bekleyip bırakır (başlatıcı "buraya bırak" alanını görsün).
     */
    @android.annotation.TargetApi(26)
    String drag(double x1, double y1, double x2, double y2, long hold, long move) {
        if (Build.VERSION.SDK_INT < 26) return swipe(x1, y1, x2, y2, hold + move);
        int[] s = Screen.realSize(this);
        final float ax = px(x1, s[0]), ay = px(y1, s[1]), bx = px(x2, s[0]), by = px(y2, s[1]);
        Path p1 = new Path(); p1.moveTo(ax, ay); p1.lineTo(ax + 1, ay);          // basılı tut (kıpırdamadan)
        final GestureDescription.StrokeDescription st1 = new GestureDescription.StrokeDescription(p1, 0, Math.max(400, Math.min(hold, 3000)), true);
        Path p2 = new Path(); p2.moveTo(ax + 1, ay); p2.lineTo(bx, by);           // sürükle
        final GestureDescription.StrokeDescription st2 = st1.continueStroke(p2, 0, Math.max(200, Math.min(move, 4000)), true);
        Path p3 = new Path(); p3.moveTo(bx, by); p3.lineTo(bx + 1, by);           // hedefte bekle, sonra bırak
        final GestureDescription.StrokeDescription st3 = st2.continueStroke(p3, 0, 500, false);
        boolean ok = dispatchGesture(new GestureDescription.Builder().addStroke(st1).build(), new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription g) {
                dispatchGesture(new GestureDescription.Builder().addStroke(st2).build(), new GestureResultCallback() {
                    @Override public void onCompleted(GestureDescription g2) {
                        dispatchGesture(new GestureDescription.Builder().addStroke(st3).build(), null, null);
                    }
                }, null);
            }
        }, null);
        return ok ? "ok" : "Dokunma uygulanamadı";
    }

    // ---- Canlı dokunma: parmak/fare hareketi akarken ekranda gerçek zamanlı yürüyen tek bir dokunuş ----
    // Tarayıcı "down", ardından ~40 ms'de bir "move", sonunda "up" gönderir. Dokunuş küçük parçalar halinde
    // (continueStroke) sürdürülür: bir parça bitince en son gelen noktaya giden yeni parça gönderilir; parmak
    // duruyorsa yerinde bekleyen kısa parçalar gönderilir (basılı tutma). Böylece sürükleme, kaydırma, basılı
    // tutup taşıma tablette olduğu gibi çalışır.
    private final Object liveLock = new Object();
    private GestureDescription.StrokeDescription liveStroke;   // son gönderilen parça (devam edecekse)
    private float liveX, liveY;
    private float[] liveTarget;           // henüz gidilmemiş en son nokta
    private boolean liveBusy, liveUp;
    private int liveJitter = 1;
    private long liveDownAt, liveGen;
    private long liveSeenAt, liveT;       // son olayın geliş zamanı; son gidilen noktanın tarayıcıdaki zamanı (ms)
    private long liveTargetT;
    private boolean liveBeat;             // tarayıcı parmak basılıyken yarım saniyede bir haber verir (komut kuyruğu)
    private static final long LIVE_SILENT_MS = 2_500;   // haber kesildi (bağlantı koptu): parmak kaldırılır
    private static final long LIVE_MAX_MS = 60_000;   // "up" hiç gelmezse (bağlantı koptu) en fazla 1 dk basılı kalır

    String live(String phase, double x, double y) { return live(phase, x, y, 0); }

    /** Süren canlı dokunuş bitti mi (yeni bir dokunma onu iptal etmesin) */
    boolean liveIdle() { synchronized (liveLock) { return liveStroke == null && !liveBusy; } }

    /** t: olayın tarayıcıdaki zamanı (ms); parçaların süresi buna göre, fırlatma hızı parmağınki gibi olur. 0: bilinmiyor */
    @android.annotation.TargetApi(26)
    String live(String phase, double x, double y, long t) {
        if (Build.VERSION.SDK_INT < 26) return "Bu Android sürümünde canlı dokunma yok";
        int[] s = Screen.realSize(this);
        float fx = px(x, s[0]), fy = px(y, s[1]);
        synchronized (liveLock) {
            liveSeenAt = System.currentTimeMillis();
            switch (phase) {
                case "down": {
                    liveGen++;
                    liveTarget = null; liveUp = false; liveX = fx; liveY = fy; liveDownAt = System.currentTimeMillis();
                    liveT = liveTargetT = t; liveBeat = t > 0;
                    Path p = new Path(); p.moveTo(fx, fy); p.lineTo(fx + 1, fy); liveX = fx + 1;
                    return liveSend(new GestureDescription.StrokeDescription(p, 0, t > 0 ? 10 : 40, true)) ? "ok" : "Dokunma uygulanamadı";
                }
                case "move":
                    if (liveStroke == null) return "ok";
                    liveTarget = new float[]{fx, fy};
                    liveTargetT = t;
                    if (!liveBusy) livePump();
                    return "ok";
                case "up":
                    if (liveStroke == null) return "ok";
                    liveTarget = new float[]{fx, fy};
                    liveTargetT = t;
                    liveUp = true;
                    if (!liveBusy) livePump();
                    return "ok";
                default:
                    return "Bilinmeyen dokunma";
            }
        }
    }

    @android.annotation.TargetApi(26)
    private boolean liveSend(GestureDescription.StrokeDescription st) {
        liveStroke = st.willContinue() ? st : null;
        liveBusy = true;
        final long gen = liveGen;
        boolean ok = dispatchGesture(new GestureDescription.Builder().addStroke(st).build(), new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription g) {
                synchronized (liveLock) { if (gen == liveGen) { liveBusy = false; livePump(); } }
            }
            @Override public void onCancelled(GestureDescription g) {
                synchronized (liveLock) { if (gen == liveGen) { liveBusy = false; liveStroke = null; liveTarget = null; } }
            }
        }, null);
        if (!ok) { liveBusy = false; liveStroke = null; }
        return ok;
    }

    /** liveLock tutulurken çağrılır: sıradaki parçayı gönder */
    @android.annotation.TargetApi(26)
    private void livePump() {
        if (liveStroke == null || liveBusy) return;
        long now = System.currentTimeMillis();
        boolean timeout = now - liveDownAt > LIVE_MAX_MS || (liveBeat && now - liveSeenAt > LIVE_SILENT_MS);
        float[] t = liveTarget;
        liveTarget = null;
        Path p = new Path();
        p.moveTo(liveX, liveY);
        long ms;
        if (t != null && Math.hypot(t[0] - liveX, t[1] - liveY) >= 1) {
            p.lineTo(t[0], t[1]);
            liveX = t[0]; liveY = t[1];
            ms = liveTargetT > 0 && liveT > 0 ? Math.max(12, Math.min(60, liveTargetT - liveT)) : 35;
        } else {
            // Parmak yerinde: kıpırdamadan bekle (1 piksel ileri-geri)
            liveJitter = -liveJitter;
            liveX += liveJitter;
            p.lineTo(liveX, liveY);
            ms = liveBeat ? 16 : 60;   // kısa parça: parmak yeniden kıpırdayınca beklenmesin
        }
        liveT = liveTargetT;
        boolean end = liveUp || timeout;
        if (end) liveUp = false;
        liveSend(liveStroke.continueStroke(p, 0, ms, !end));
    }

    private static float px(double v, int size) {
        return (float) Math.max(0, Math.min(size - 1, v * size));
    }

    private String gesture(Path p, long ms) {
        if (Build.VERSION.SDK_INT < 24) return "Bu Android sürümünde dokunma yok";
        GestureDescription g = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, ms)).build();
        return dispatchGesture(g, null, null) ? "ok" : "Dokunma uygulanamadı";
    }

    String key(String k) {
        int a;
        switch (k) {
            case "back": a = GLOBAL_ACTION_BACK; break;
            case "home": a = GLOBAL_ACTION_HOME; break;
            case "recents": a = GLOBAL_ACTION_RECENTS; break;
            case "notifications": a = GLOBAL_ACTION_NOTIFICATIONS; break;
            case "quick": a = GLOBAL_ACTION_QUICK_SETTINGS; break;
            default: return "Bilinmeyen tuş";
        }
        return performGlobalAction(a) ? "ok" : "Tuş uygulanamadı";
    }

    // Şifre alanı: Android erişilebilirliğe şifrenin yerine "•••" veriyor. Mevcut metne ekleyince şifre "•••E…" gibi
    // bozuluyordu (ikinci yazışta, ör. büyük harf için Shift'e basınca). Şifre alanında yazılanı burada tutarız.
    private String pwText = "";
    private int pwNode = 0;

    /** Odaktaki yazı alanına yazı ekler; back=true son harfi siler, enter=true "Git/Tamam"a basar. */
    String text(String add, boolean back, boolean enter) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        AccessibilityNodeInfo n = root != null ? root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) : null;
        if (n == null) return "Önce kutunun ekranında bir yazı alanına dokun";
        CharSequence cur = n.getText();
        String now = cur == null ? "" : cur.toString();
        boolean hint = Build.VERSION.SDK_INT >= 26 && n.isShowingHintText();
        if (hint) now = "";
        boolean pw = n.isPassword();
        if (pw) {
            int id = n.hashCode();
            if (id != pwNode || hint || now.isEmpty()) { pwNode = id; pwText = ""; }
            now = pwText;
        }
        if (back) now = now.isEmpty() ? now : now.substring(0, now.offsetByCodePoints(now.length(), -1));
        if (add != null) now = now + add;
        if (pw) pwText = now;
        if (add != null || back) {
            Bundle b = new Bundle();
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, now);
            if (!n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b)) return "Bu alana yazılamadı";
        }
        if (enter) {
            if (Build.VERSION.SDK_INT >= 30) {
                n.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId());
            } else {
                return "Bu Android sürümünde Enter yok, ekrandaki düğmeye dokun";
            }
        }
        return "ok";
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (!Expect.active() || event == null) return;
        CharSequence pkg = event.getPackageName();
        if (pkg == null || !PACKAGES.contains(pkg.toString())) return;
        // VPN izni yalnızca Tesla adresi açılırken onaylanır (başka uygulamanın VPN isteğine basma)
        if (VPN_DIALOG.contentEquals(pkg) != "vpn".equals(Expect.what())) return;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        try {
            String w = Expect.what();
            if ("wifioff".equals(w) || "wifion".equals(w)) {
                if (clickWifiSwitch(root, "wifion".equals(w))) {
                    Log.i(TAG, "Wi-Fi anahtarı: " + w);
                    Expect.clear();
                    performGlobalAction(GLOBAL_ACTION_BACK);
                }
                return;
            }
            if ("wificam".equals(w)) {
                if (!"com.android.settings".contentEquals(pkg)) return;
                if (clickCamera(root)) {
                    KeeperService.note("listede kameranın ağına basıldı");
                    Expect.set("wificam-soru", 45_000);
                    main.postDelayed(this::closeSettings, 4_000);
                }
                return;
            }
            if ("wificam-soru".equals(w)) {
                if (acceptNoInternet(root)) { KeeperService.note("\"internet yok\" sorusuna Evet denildi"); Expect.clear(); }
                return;
            }
            if ("gpsbg".equals(w)) {   // konum izni ekranı: yalnızca "Her zaman izin ver"
                if (clickAlways(root)) { Log.i(TAG, "Otomatik onay: konum her zaman"); Expect.clear(); performGlobalAction(GLOBAL_ACTION_BACK); }
                return;
            }
            if (clickPositive(root)) {
                Log.i(TAG, "Otomatik onay: " + Expect.what() + " (" + pkg + ")");
                Expect.clear();
            }
        } catch (Throwable t) {
            Log.w(TAG, "Otomatik onay hatası", t);
        }
    }

    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());

    /** Box'un kendisinin açtığı Wi-Fi ayarlarını kapat (önde başka bir uygulama varsa dokunma) */
    void closeSettings() {
        AccessibilityNodeInfo r = getRootInActiveWindow();
        if (r != null && r.getPackageName() != null && "com.android.settings".contentEquals(r.getPackageName())) performGlobalAction(GLOBAL_ACTION_BACK);
    }

    /** Wi-Fi listesinde adı "Botslab" ile başlayan satıra bas */
    private boolean clickCamera(AccessibilityNodeInfo root) {
        for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText("Botslab")) {
            CharSequence t = n.getText();
            if (t == null || !t.toString().trim().toLowerCase(java.util.Locale.ROOT).startsWith("botslab")) continue;
            AccessibilityNodeInfo c = clickableAncestor(n);
            if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        }
        return false;
    }

    /** "Bu ağda internet yok, bağlı kalınsın mı?": yalnızca "bir daha sorma" kutusu olan pencerede; kutuyu işaretle, Evet'e bas */
    private boolean acceptNoInternet(AccessibilityNodeInfo root) {
        AccessibilityNodeInfo box = findCheckBox(root, 0);
        if (box == null) return false;
        List<AccessibilityNodeInfo> yes = root.findAccessibilityNodeInfosByViewId("android:id/button1");
        if (yes.isEmpty()) return false;
        if (!box.isChecked()) {
            AccessibilityNodeInfo b = box.isClickable() ? box : clickableAncestor(box);
            if (b != null) b.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        }
        AccessibilityNodeInfo c = clickableAncestor(yes.get(0));
        return c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
    }

    private static AccessibilityNodeInfo findCheckBox(AccessibilityNodeInfo n, int depth) {
        if (n == null || depth > 25) return null;
        CharSequence cls = n.getClassName();
        if (n.isCheckable() && cls != null && cls.toString().endsWith("CheckBox")) return n;
        for (int i = 0; i < n.getChildCount(); i++) {
            AccessibilityNodeInfo r = findCheckBox(n.getChild(i), depth + 1);
            if (r != null) return r;
        }
        return null;
    }

    private boolean clickAlways(AccessibilityNodeInfo root) {
        for (String p : Arrays.asList("com.android.permissioncontroller", "com.google.android.permissioncontroller")) {
            for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByViewId(p + ":id/allow_always_radio_button")) {
                AccessibilityNodeInfo c = clickableAncestor(n);
                if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
        }
        for (String text : Arrays.asList("Her zaman izin ver", "Her zaman", "Allow all the time", "Allow always")) {
            for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText(text)) {
                CharSequence t = n.getText();
                if (t == null || !t.toString().trim().equalsIgnoreCase(text)) continue;
                AccessibilityNodeInfo c = clickableAncestor(n);
                if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
        }
        return false;
    }

    private boolean clickPositive(AccessibilityNodeInfo root) {
        List<AccessibilityNodeInfo> b1 = root.findAccessibilityNodeInfosByViewId("android:id/button1");
        for (AccessibilityNodeInfo n : b1) {
            AccessibilityNodeInfo c = clickableAncestor(n);
            if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
        }
        for (String text : POSITIVE) {
            for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText(text)) {
                CharSequence t = n.getText();
                if (t == null || !t.toString().trim().equalsIgnoreCase(text)) continue; // tam eşleşme: "Eşleme" gibi başlıklara basma
                AccessibilityNodeInfo c = clickableAncestor(n);
                if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
        }
        return false;
    }

    /**
     * Wi-Fi anahtarını bul ve istenen duruma getir (Wi-Fi paneli / ayarları).
     * Android 12+ panelinde "Mobil veri" anahtarı da var: yalnızca "Wi-Fi" yazısıyla AYNI SATIRDAKİ anahtara basılır,
     * yoksa hiçbir şeye basılmaz (yanlışlıkla mobil veri kapanmasın).
     */
    private boolean clickWifiSwitch(AccessibilityNodeInfo root, boolean wantOn) {
        java.util.ArrayList<AccessibilityNodeInfo> all = new java.util.ArrayList<>();
        collectSwitches(root, 0, all);
        for (String t : Arrays.asList("Kablosuz", "Wi-Fi", "Wi‑Fi", "WLAN", "Wi-Fi'yi kullan", "Use Wi-Fi")) {
            for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText(t)) {
                AccessibilityNodeInfo sw = sameRow(n, all);
                if (sw == null) continue;
                if (sw.isChecked() == wantOn) { Expect.clear(); performGlobalAction(GLOBAL_ACTION_BACK); return false; }   // zaten istenen durumda
                AccessibilityNodeInfo c = sw.isClickable() ? sw : clickableAncestor(sw);
                if (c != null) return c.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
        }
        return false;
    }

    /** Yazının dikey ortası hangi anahtarın yüksekliği içindeyse (ya da tersi) o; birden çoksa en yakını */
    private static AccessibilityNodeInfo sameRow(AccessibilityNodeInfo text, List<AccessibilityNodeInfo> switches) {
        android.graphics.Rect a = new android.graphics.Rect(), b = new android.graphics.Rect();
        text.getBoundsInScreen(a);
        AccessibilityNodeInfo best = null;
        int bestD = Integer.MAX_VALUE;
        for (AccessibilityNodeInfo s : switches) {
            s.getBoundsInScreen(b);
            boolean row = (a.centerY() >= b.top && a.centerY() <= b.bottom) || (b.centerY() >= a.top && b.centerY() <= a.bottom);
            int d = Math.abs(a.centerY() - b.centerY());
            if (row && d < bestD) { best = s; bestD = d; }
        }
        return best;
    }

    private static void collectSwitches(AccessibilityNodeInfo n, int depth, List<AccessibilityNodeInfo> out) {
        if (n == null || depth > 25) return;
        CharSequence cls = n.getClassName();
        if (n.isCheckable() && cls != null && (cls.toString().contains("Switch") || cls.toString().contains("Toggle"))) out.add(n);
        for (int i = 0; i < n.getChildCount(); i++) collectSwitches(n.getChild(i), depth + 1, out);
    }

    private static AccessibilityNodeInfo clickableAncestor(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo c = n;
        for (int i = 0; c != null && i < 5; i++, c = c.getParent()) {
            if (c.isClickable() && c.isEnabled()) return c;
        }
        return null;
    }

    @Override
    public void onInterrupt() {}
}
