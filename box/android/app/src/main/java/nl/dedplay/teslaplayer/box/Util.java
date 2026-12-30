package nl.dedplay.teslaplayer.box;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

final class Util {
    private Util() {}

    static String readText(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            return readAll(in);
        }
    }

    static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        return new String(b.toByteArray(), StandardCharsets.UTF_8);
    }

    static void writeText(File f, String s) throws IOException {
        File tmp = new File(f.getPath() + ".tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) {
            o.write(s.getBytes(StandardCharsets.UTF_8));
        }
        if (!tmp.renameTo(f)) throw new IOException("Yazılamadı: " + f);
    }

    static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** Takılı SD kart / USB bellekler: { yol, açıklama }. Android'in kendi listesinden (adı ne olursa olsun). */
    static List<String[]> removableVolumes(android.content.Context c) {
        List<String[]> out = new ArrayList<>();
        try {
            android.os.storage.StorageManager sm = (android.os.storage.StorageManager) c.getSystemService(android.content.Context.STORAGE_SERVICE);
            for (android.os.storage.StorageVolume v : sm.getStorageVolumes()) {
                if (v.isPrimary() || !android.os.Environment.MEDIA_MOUNTED.equals(v.getState())) continue;
                File dir = null;
                if (android.os.Build.VERSION.SDK_INT >= 30) dir = v.getDirectory();
                if (dir == null) {
                    try { dir = new File((String) v.getClass().getMethod("getPath").invoke(v)); } catch (Throwable ignored) { }
                }
                if (dir == null && v.getUuid() != null) dir = new File("/storage/" + v.getUuid());
                if (dir == null) continue;
                String d = "";
                try { d = v.getDescription(c); } catch (Throwable ignored) { }
                out.add(new String[]{dir.getAbsolutePath(), d == null ? "" : d});
            }
        } catch (Throwable ignored) { }
        // Yedek: uygulamanın dış klasörlerinden (…/Android/data/… öncesi kök)
        if (out.isEmpty()) {
            try {
                File[] dirs = c.getExternalFilesDirs(null);
                for (int i = 1; i < dirs.length; i++) {
                    if (dirs[i] == null) continue;
                    String p = dirs[i].getAbsolutePath();
                    int k = p.indexOf("/Android/");
                    if (k > 0) out.add(new String[]{p.substring(0, k), ""});
                }
            } catch (Throwable ignored) { }
        }
        return out;
    }

    /** Bu cihazın IPv4 adresleri: "arayüz  adres" (hotspot genelde ap0 / wlan1 / swlan0 olur); Tesla için eklenen adresler hariç */
    static List<String[]> ipv4Addresses() {
        List<String[]> out = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && !CarAddressVpn.isCarAddress(a.getHostAddress())) out.add(new String[]{ni.getName(), a.getHostAddress()});
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    /** Hotspot arayüzünün adresi (yoksa null). Tesla'ya yazılacak adres için: CarAddressVpn.addressForCar() */
    static String hotspotAddress() {
        for (String[] ip : ipv4Addresses()) {
            String n = ip[0];
            if (n.startsWith("ap") || n.startsWith("swlan") || n.equals("wlan1") || n.startsWith("softap")) return ip[1];
        }
        for (String[] ip : ipv4Addresses()) {
            // Bazı cihazlarda hotspot wlan0'da 192.168.43.x / 192.168.x.1 olur
            if (ip[1].endsWith(".1") && ip[1].startsWith("192.168.")) return ip[1];
        }
        return null;
    }

    /** Hotspot'tan Player'ı kullanan biri kaç sn önce vardı (0 = şu an var; -1 = öğrenilemedi) */
    static long hotspotIdleSec() { return idleSec("idleSec"); }

    /** Player'ı hotspot'tan ya da uzaktan (box.dedplay.nl) kullanan biri kaç sn önce vardı (0 = şu an var; -1 = öğrenilemedi) */
    static long playerIdleSec() { return idleSec("anyIdleSec"); }

    private static long idleSec(String key) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL("http://127.0.0.1:" + BuildConfig.SERVER_PORT + "/api/box/lan-idle").openConnection();
            c.setConnectTimeout(2000);
            c.setReadTimeout(3000);
            if (c.getResponseCode() != 200) return -1;
            return new org.json.JSONObject(readAll(c.getInputStream())).getLong(key);
        } catch (Exception e) {
            return -1;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Sunucu cevap veriyor mu (yerel) */
    static boolean serverAlive() {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL("http://127.0.0.1:" + BuildConfig.SERVER_PORT + "/api/config").openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(5000);
            return c.getResponseCode() == 200;
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
