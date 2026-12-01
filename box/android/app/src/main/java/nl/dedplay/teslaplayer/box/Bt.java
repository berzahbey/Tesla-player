package nl.dedplay.teslaplayer.box;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Bluetooth: aç/kapat, eşli cihazlar, tarama, eşleştirme, eşleşmeyi kaldırma, görünür yapma.
 * Android 13+ uygulamaların Bluetooth'u kendisinin açıp kapatmasına izin vermiyor: Android'in kendi
 * "izin ver" penceresi açılır, AutoConfirmService onu onaylar (yalnızca bu işlem başlatıldığında).
 */
@SuppressLint("MissingPermission")
final class Bt {
    private static final String TAG = "TeslaPlayerBox";
    private static final Map<String, JSONObject> found = new LinkedHashMap<>();
    private static volatile boolean scanning = false;
    private static boolean receiverOn = false;
    private static volatile String lastResult = "";

    private Bt() {}

    static BluetoothAdapter adapter(Context c) {
        BluetoothManager bm = (BluetoothManager) c.getSystemService(Context.BLUETOOTH_SERVICE);
        return bm != null ? bm.getAdapter() : null;
    }

    private static String typeName(BluetoothDevice d) {
        try {
            if (d.getBluetoothClass() == null) return "";
            int major = d.getBluetoothClass().getMajorDeviceClass();
            switch (major) {
                case 0x0200: return "telefon";
                case 0x0100: return "bilgisayar";
                case 0x0400: return "ses";
                case 0x0500: return "kumanda/klavye";
                default: return "";
            }
        } catch (Throwable t) {
            return "";
        }
    }

    private static JSONObject dev(BluetoothDevice d) throws Exception {
        String name = null;
        try { name = d.getName(); } catch (Throwable ignored) {}
        boolean named = name != null && !name.trim().isEmpty();
        return new JSONObject().put("address", d.getAddress()).put("name", named ? name : d.getAddress()).put("named", named)
                .put("kind", typeName(d)).put("bonded", d.getBondState() == BluetoothDevice.BOND_BONDED)
                .put("bonding", d.getBondState() == BluetoothDevice.BOND_BONDING);
    }

    static JSONObject status(Context c) throws Exception {
        JSONObject o = new JSONObject();
        BluetoothAdapter a = adapter(c);
        o.put("supported", a != null);
        o.put("permission", Status.hasBluetoothPerm(c));
        o.put("lastResult", lastResult);
        if (a == null || !Status.hasBluetoothPerm(c)) return o;
        try {
            o.put("enabled", a.isEnabled());
            try { o.put("name", a.getName()); } catch (Throwable ignored) {}
            JSONArray bonded = new JSONArray();
            if (a.isEnabled()) for (BluetoothDevice d : a.getBondedDevices()) bonded.put(dev(d));
            o.put("bonded", bonded);
            o.put("scanning", scanning);
            JSONArray f = new JSONArray();
            synchronized (found) {
                for (JSONObject x : found.values()) f.put(x);
            }
            o.put("found", f);
            o.put("discoverable", a.getScanMode() == BluetoothAdapter.SCAN_MODE_CONNECTABLE_DISCOVERABLE);
        } catch (SecurityException e) {
            o.put("permission", false);
        }
        return o;
    }

    private static void startUi(Context c, Intent i, String expect) {
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Expect.set(expect, 45_000);
        c.startActivity(i);
    }

    static String setEnabled(Context c, boolean on) {
        BluetoothAdapter a = adapter(c);
        if (a == null) return lastResult = "Bu cihazda Bluetooth yok";
        try {
            if (a.isEnabled() == on) return lastResult = on ? "Zaten açık" : "Zaten kapalı";
            if (Build.VERSION.SDK_INT < 33) {
                //noinspection deprecation
                boolean ok = on ? a.enable() : a.disable();
                return lastResult = ok ? (on ? "Açılıyor" : "Kapanıyor") : "Sistem reddetti";
            }
            // Android 13+: sistemin onay penceresi (otomatik onaylanır)
            Intent i = new Intent(on ? BluetoothAdapter.ACTION_REQUEST_ENABLE : "android.bluetooth.adapter.action.REQUEST_DISABLE");
            startUi(c, i, "bt");
            return lastResult = (on ? "Açılıyor" : "Kapanıyor") + (Status.accessibilityOn(c) ? "" : " (kutunun ekranında onay gerekiyor: Otomatik onay kapalı)");
        } catch (Throwable t) {
            Log.w(TAG, "Bluetooth aç/kapat", t);
            return lastResult = "Olmadı: " + t.getMessage();
        }
    }

    private static final BroadcastReceiver receiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String act = intent.getAction();
            if (BluetoothDevice.ACTION_FOUND.equals(act)) {
                BluetoothDevice d = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                if (d == null) return;
                try {
                    synchronized (found) { found.put(d.getAddress(), dev(d)); }
                } catch (Throwable ignored) {}
            } else if (BluetoothAdapter.ACTION_DISCOVERY_FINISHED.equals(act)) {
                scanning = false;
            } else if (BluetoothDevice.ACTION_BOND_STATE_CHANGED.equals(act)) {
                BluetoothDevice d = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                int st = intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, -1);
                String n = d != null ? String.valueOf(d.getName()) : "";
                if (st == BluetoothDevice.BOND_BONDED) lastResult = "Eşleşti: " + n;
                else if (st == BluetoothDevice.BOND_NONE) lastResult = "Eşleşme yok: " + n;
                if (d != null) try { synchronized (found) { found.put(d.getAddress(), dev(d)); } } catch (Throwable ignored) {}
            }
        }
    };

    private static void ensureReceiver(Context c) {
        if (receiverOn) return;
        IntentFilter f = new IntentFilter();
        f.addAction(BluetoothDevice.ACTION_FOUND);
        f.addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED);
        f.addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED);
        Context app = c.getApplicationContext();
        if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, f, Context.RECEIVER_EXPORTED);
        else app.registerReceiver(receiver, f);
        receiverOn = true;
    }

    static String scan(Context c) {
        BluetoothAdapter a = adapter(c);
        if (a == null) return lastResult = "Bu cihazda Bluetooth yok";
        try {
            if (!a.isEnabled()) return lastResult = "Önce Bluetooth'u açın";
            ensureReceiver(c);
            synchronized (found) { found.clear(); }
            if (a.isDiscovering()) a.cancelDiscovery();
            scanning = a.startDiscovery();
            return lastResult = scanning ? "Aranıyor (~12 sn)" : "Arama başlatılamadı";
        } catch (Throwable t) {
            return lastResult = "Olmadı: " + t.getMessage();
        }
    }

    static String pair(Context c, String address) {
        BluetoothAdapter a = adapter(c);
        if (a == null) return lastResult = "Bu cihazda Bluetooth yok";
        try {
            ensureReceiver(c);
            if (a.isDiscovering()) a.cancelDiscovery();
            BluetoothDevice d = a.getRemoteDevice(address);
            Expect.set("pair", 60_000);
            boolean ok = d.createBond();
            return lastResult = ok ? "Eşleştiriliyor: " + d.getName() + " (diğer cihazda da onaylayın)" : "Eşleştirme başlatılamadı";
        } catch (Throwable t) {
            return lastResult = "Olmadı: " + t.getMessage();
        }
    }

    static String unpair(Context c, String address) {
        BluetoothAdapter a = adapter(c);
        if (a == null) return lastResult = "Bu cihazda Bluetooth yok";
        try {
            BluetoothDevice d = a.getRemoteDevice(address);
            Hotspot.bypass(); // removeBond gizli bir sistem çağrısı
            Method m = d.getClass().getMethod("removeBond");
            Object ok = m.invoke(d);
            return lastResult = Boolean.TRUE.equals(ok) ? "Eşleşme kaldırıldı: " + d.getName() : "Kaldırılamadı";
        } catch (Throwable t) {
            return lastResult = "Olmadı: " + (t.getCause() != null ? t.getCause().getMessage() : t.getMessage());
        }
    }

    static String discoverable(Context c, int seconds) {
        BluetoothAdapter a = adapter(c);
        if (a == null) return lastResult = "Bu cihazda Bluetooth yok";
        try {
            if (Build.VERSION.SDK_INT >= 31 && c.checkSelfPermission(android.Manifest.permission.BLUETOOTH_ADVERTISE)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return lastResult = "\"Bluetooth reklam\" izni yok: kurulum betiğini yeniden çalıştırın ya da kutunun ekranında 8. adımı yapın";
            }
            Intent i = new Intent(BluetoothAdapter.ACTION_REQUEST_DISCOVERABLE)
                    .putExtra(BluetoothAdapter.EXTRA_DISCOVERABLE_DURATION, seconds);
            startUi(c, i, "bt");
            return lastResult = "Kutu " + seconds + " sn görünür";
        } catch (Throwable t) {
            return lastResult = "Olmadı: " + t.getMessage();
        }
    }
}
