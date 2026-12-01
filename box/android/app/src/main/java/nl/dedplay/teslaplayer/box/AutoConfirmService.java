package nl.dedplay.teslaplayer.box;

import android.accessibilityservice.AccessibilityService;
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
 * Android'in ayarlar, Bluetooth ve uygulama kurulum pencerelerinde çalışır; başka hiçbir şeye dokunmaz.
 */
public class AutoConfirmService extends AccessibilityService {
    private static final String TAG = "TeslaPlayerBox";
    private static final Set<String> PACKAGES = new HashSet<>(Arrays.asList(
            "com.android.settings", "com.android.bluetooth", "com.google.android.bluetooth",
            "com.android.packageinstaller", "com.google.android.packageinstaller",
            "com.android.permissioncontroller", "com.google.android.permissioncontroller",
            "com.android.systemui"));
    // Olumlu düğme yazıları (Türkçe / İngilizce); önce Android'in standart "button1"i denenir
    private static final List<String> POSITIVE = Arrays.asList(
            "Eşle", "Eşleştir", "İzin ver", "Yükle", "Güncelle", "Tamam", "Evet", "Aç",
            "Pair", "Allow", "Install", "Update", "OK", "Yes", "Turn on");

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (!Expect.active() || event == null) return;
        CharSequence pkg = event.getPackageName();
        if (pkg == null || !PACKAGES.contains(pkg.toString())) return;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        try {
            if (clickPositive(root)) {
                Log.i(TAG, "Otomatik onay: " + Expect.what() + " (" + pkg + ")");
                Expect.clear();
            }
        } catch (Throwable t) {
            Log.w(TAG, "Otomatik onay hatası", t);
        }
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
