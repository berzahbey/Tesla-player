package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.List;

/**
 * Kurulum ve durum ekranı (kutu monitöre bağlıyken görünür). Ana ekran (launcher) olarak da
 * kaydedilir: kutu her açıldığında önce bu uygulama çalışır ve sunucuyu başlatır.
 */
public class MainActivity extends Activity {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private TextView status;
    private LinearLayout steps;
    private Button autoHotspotBtn, updateBtn;
    private volatile boolean serverOk = false;
    private String stepsSig = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        KeeperService.start(this);
        buildUi();
    }

    @Override
    protected void onResume() {
        super.onResume();
        KeeperService.start(this);
        ui.post(refresh);
    }

    @Override
    protected void onPause() {
        super.onPause();
        ui.removeCallbacks(refresh);
    }

    @Override
    public void onBackPressed() {
        // Ana ekran olduğumuz için geri tuşu uygulamayı kapatmasın
        if (!isHome()) super.onBackPressed();
    }

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            new Thread(() -> {
                serverOk = Util.serverAlive();
                ui.post(MainActivity.this::render);
            }).start();
            ui.postDelayed(this, 3000);
        }
    };

    // ---------- Arayüz ----------
    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density + 0.5f); }

    private TextView text(String s, int sp, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(Color.WHITE);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(6));
        return t;
    }

    // Kumandayla seçili düğme belirgin olsun: sarı zemin + siyah yazı + biraz büyük
    static final int FOCUS_BG = Color.rgb(255, 204, 0);
    static final int NORMAL_BG = Color.rgb(48, 48, 48);

    static GradientDrawable rounded(int color, int radius, int stroke, int strokeColor) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radius);
        if (stroke > 0) g.setStroke(stroke, strokeColor);
        return g;
    }

    /** Düğmeye kumanda/dokunma için belirgin seçili görünüm verir (normalText: seçili değilken yazı rengi) */
    static void styleFocus(View v, int normalText, float density) {
        int r = (int) (10 * density);
        StateListDrawable bg = new StateListDrawable();
        bg.addState(new int[]{android.R.attr.state_focused}, rounded(FOCUS_BG, r, (int) (3 * density), Color.WHITE));
        bg.addState(new int[]{android.R.attr.state_pressed}, rounded(FOCUS_BG, r, 0, 0));
        bg.addState(new int[]{}, rounded(NORMAL_BG, r, 0, 0));
        v.setBackground(bg);
        if (v instanceof TextView) {
            ((TextView) v).setTextColor(new ColorStateList(
                    new int[][]{{android.R.attr.state_focused}, {android.R.attr.state_pressed}, {}},
                    new int[]{Color.BLACK, Color.BLACK, normalText}));
        }
        v.setFocusable(true);
        v.setOnFocusChangeListener((view, has) -> {
            view.animate().scaleX(has ? 1.03f : 1f).scaleY(has ? 1.03f : 1f).setDuration(120).start();
        });
    }

    private Button button(String s, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s);
        b.setAllCaps(false);
        b.setTextSize(18);
        b.setOnClickListener(l);
        int pad = dp(14);
        b.setPadding(pad, pad, pad, pad);
        styleFocus(b, Color.WHITE, getResources().getDisplayMetrics().density);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        b.setLayoutParams(lp);
        return b;
    }

    private void buildUi() {
        ScrollView sv = new ScrollView(this);
        sv.setBackgroundColor(Color.rgb(17, 17, 17));
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(28), dp(24), dp(28), dp(40));
        sv.addView(root);

        root.addView(text("Tesla Player Box " + BuildConfig.VERSION_NAME, 28, true));
        status = text("", 20, false);
        status.setTextColor(Color.rgb(220, 220, 220));
        root.addView(status);

        root.addView(text("Kurulum adımları", 22, true));
        steps = new LinearLayout(this);
        steps.setOrientation(LinearLayout.VERTICAL);
        root.addView(steps);

        root.addView(text("Hotspot", 22, true));
        root.addView(button("Hotspot'u şimdi aç (test)", v -> new Thread(() -> {
            String r = Hotspot.enable(this);
            ui.post(() -> Toast.makeText(this, "Hotspot: " + r, Toast.LENGTH_LONG).show());
        }).start()));
        root.addView(button("Hotspot adı ve şifresi (Android ayarları)", v -> openTetherSettings()));
        autoHotspotBtn = button("", v -> {
            Prefs.setAutoHotspot(this, !Prefs.autoHotspot(this));
            render();
        });
        root.addView(autoHotspotBtn);

        root.addView(text("İnternet (SIM)", 22, true));
        root.addView(button("Mobil veri / dolaşım (roaming) ayarları", v -> openFirst(
                new Intent(Settings.ACTION_DATA_ROAMING_SETTINGS),
                new Intent(Settings.ACTION_WIRELESS_SETTINGS))));

        root.addView(text("Diğer", 22, true));
        root.addView(button("Player'ı bu ekranda aç", v -> openFirst(
                new Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:" + BuildConfig.SERVER_PORT)))));
        updateBtn = button("Güncellemeleri denetle", v -> checkUpdate());
        root.addView(updateBtn);
        root.addView(button("Uygulamalar", v -> startActivity(new Intent(this, AppsActivity.class))));
        root.addView(button("Android ayarları", v -> openFirst(new Intent(Settings.ACTION_SETTINGS))));
        root.addView(button("Cihaz hakkında (Yapı numarası: 7 kez bas → geliştirici modu)", v -> {
            if (!openFirst(new Intent(Settings.ACTION_DEVICE_INFO_SETTINGS), new Intent(Settings.ACTION_SETTINGS)))
                Toast.makeText(this, "Açılamadı", Toast.LENGTH_LONG).show();
        }));
        root.addView(button("Geliştirici seçenekleri", v -> {
            boolean on = false;
            try { on = Settings.Global.getInt(getContentResolver(), Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1; } catch (Throwable ignored) { }
            if (!openFirst(new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) || !on)
                Toast.makeText(this, on ? "Açılamadı" : "Geliştirici modu kapalı: önce \"Cihaz hakkında\" → Yapı numarasına 7 kez basın", Toast.LENGTH_LONG).show();
        }));

        setContentView(sv);
    }

    private void render() {
        StringBuilder s = new StringBuilder();
        s.append("Sunucu: ").append(serverOk ? "çalışıyor ✓" : "başlıyor… (ilk açılışta 10–60 sn)").append('\n');
        String hs = Util.hotspotAddress();
        Boolean on = Hotspot.isEnabled(this);
        s.append("Hotspot: ").append(Boolean.TRUE.equals(on) ? "açık ✓" : on == null ? "bilinmiyor" : "kapalı");
        String last = Prefs.lastHotspotResult(this);
        if (!last.isEmpty()) s.append("  (son deneme: ").append(last).append(')');
        s.append('\n');
        s.append("Tesla tarayıcısına yazılacak adres: ")
                .append(hs != null ? "http://" + hs + ":" + BuildConfig.SERVER_PORT + "/arac" : "(hotspot açılınca görünür)").append('\n');
        s.append("Kutu ayarları (Jellyfin): …:" + BuildConfig.SERVER_PORT + "/box").append('\n');
        s.append("Bu cihazın adresleri:");
        for (String[] ip : Util.ipv4Addresses()) s.append("\n   ").append(ip[0]).append("  ").append(ip[1]);
        int pend = Prefs.pendingUpdate(this);
        if (pend > BuildConfig.VERSION_CODE) s.append("\n\nYeni sürüm var: 1.0.").append(pend).append(" → \"Güncellemeleri denetle\"");
        status.setText(s.toString());

        autoHotspotBtn.setText("Hotspot kapanınca otomatik aç: " + (Prefs.autoHotspot(this) ? "AÇIK" : "KAPALI"));

        // Adım düğmelerini yalnızca durumları değişince yeniden çiz (yoksa kumandanın seçimi kaybolur)
        boolean notif = Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        String sig = "" + hasStorage() + Hotspot.canWriteSettings(this) + ignoresBattery() + notif + isHome()
                + Status.canOverlay(this) + Status.accessibilityOn(this) + Status.hasBluetoothPerm(this);
        if (sig.equals(stepsSig)) return;
        stepsSig = sig;
        int focused = -1;
        for (int i = 0; i < steps.getChildCount(); i++) if (steps.getChildAt(i).hasFocus()) focused = i;
        steps.removeAllViews();
        step(hasStorage(), "1. Dosya erişimi (dahili hafıza + SD kart)", this::askStorage);
        step(Hotspot.canWriteSettings(this), "2. Sistem ayarlarını değiştirme (hotspot'u açabilmek için)", this::askWriteSettings);
        step(ignoresBattery(), "3. Pil optimizasyonunu kapat (arka planda hiç durmasın)", this::askBattery);
        if (Build.VERSION.SDK_INT >= 33) {
            step(checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED,
                    "4. Bildirim izni (durum bildirimi)", () -> requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 3));
        }
        step(isHome(), "5. Ana ekran olarak ayarla (kutu açılınca ilk bu uygulama çalışsın)", this::askHome);
        step(Status.canOverlay(this), "6. Diğer uygulamaların üzerinde göster (ekransız onay pencereleri için)", () -> openFirst(
                new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName()))));
        step(Status.accessibilityOn(this), "7. Otomatik onay (Erişilebilirlik → Tesla Player Box → Aç)", () -> openFirst(
                new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        if (Build.VERSION.SDK_INT >= 31) {
            step(Status.hasBluetoothPerm(this), "8. Bluetooth izni (Kutu ayarlarından Bluetooth yönetimi)", () -> requestPermissions(
                    new String[]{Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN,
                            Manifest.permission.BLUETOOTH_ADVERTISE}, 4));
        }
        if (focused >= 0 && focused < steps.getChildCount()) steps.getChildAt(focused).requestFocus();
    }

    private void step(boolean done, String label, Runnable action) {
        Button b = button((done ? "✓  " : "✗  ") + label, v -> action.run());
        styleFocus(b, done ? Color.rgb(120, 210, 120) : Color.rgb(255, 150, 150), getResources().getDisplayMetrics().density);
        b.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        steps.addView(b);
    }

    // ---------- İzinler ----------
    private boolean hasStorage() {
        return Status.hasStorage(this);
    }

    private void askStorage() {
        if (Build.VERSION.SDK_INT >= 30) {
            openFirst(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getPackageName())),
                    new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
        } else {
            requestPermissions(new String[]{Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE}, 1);
        }
    }

    private void askWriteSettings() {
        openFirst(new Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:" + getPackageName())));
    }

    private boolean ignoresBattery() {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        return pm.isIgnoringBatteryOptimizations(getPackageName());
    }

    private void askBattery() {
        openFirst(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())),
                new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
    }

    private boolean isHome() {
        Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME);
        ResolveInfo ri = getPackageManager().resolveActivity(i, PackageManager.MATCH_DEFAULT_ONLY);
        return ri != null && ri.activityInfo != null && getPackageName().equals(ri.activityInfo.packageName);
    }

    private void askHome() {
        if (!openFirst(new Intent(Settings.ACTION_HOME_SETTINGS))) {
            // Ayar ekranı yoksa: ana ekran seçicisi çıkar, "Tesla Player Box" + "Her zaman" seçin
            startActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME));
        }
    }

    private void openTetherSettings() {
        Intent a = new Intent().setComponent(new ComponentName("com.android.settings", "com.android.settings.TetherSettings"));
        Intent b = new Intent().setComponent(new ComponentName("com.android.settings", "com.android.settings.Settings$TetherSettingsActivity"));
        Intent c = new Intent().setComponent(new ComponentName("com.android.settings", "com.android.settings.Settings$WifiTetherSettingsActivity"));
        openFirst(c, b, a, new Intent(Settings.ACTION_WIRELESS_SETTINGS));
    }

    private boolean openFirst(Intent... intents) {
        for (Intent i : intents) {
            try {
                startActivity(i);
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) {
            }
        }
        Toast.makeText(this, "Bu ayar ekranı bu cihazda yok", Toast.LENGTH_LONG).show();
        return false;
    }

    // ---------- Güncelleme ----------
    private void checkUpdate() {
        updateBtn.setEnabled(false);
        updateBtn.setText("Denetleniyor…");
        new Thread(() -> {
            try {
                Updater.Release r = Updater.latest();
                if (r == null || r.code <= BuildConfig.VERSION_CODE) {
                    Prefs.setPendingUpdate(this, 0);
                    ui.post(() -> doneUpdate("Güncel (" + BuildConfig.VERSION_NAME + ")"));
                    return;
                }
                ui.post(() -> updateBtn.setText("İndiriliyor… 1.0." + r.code));
                Updater.install(this, r, pc -> ui.post(() -> updateBtn.setText("İndiriliyor… %" + pc)), false);
                ui.post(() -> doneUpdate("Kuruluyor…"));
            } catch (Exception e) {
                ui.post(() -> doneUpdate("Hata: " + e.getMessage()));
            }
        }).start();
    }

    private void doneUpdate(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
        updateBtn.setEnabled(true);
        updateBtn.setText("Güncellemeleri denetle");
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        render();
    }

    /** Ana ekranken diğer uygulamaları açabilmek için basit liste */
    static List<ResolveInfo> launchables(PackageManager pm) {
        Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        return pm.queryIntentActivities(i, 0);
    }
}
