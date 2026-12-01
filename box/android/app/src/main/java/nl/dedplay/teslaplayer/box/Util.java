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

    /** Bu cihazın IPv4 adresleri: "arayüz  adres" (hotspot genelde ap0 / wlan1 / swlan0 olur) */
    static List<String[]> ipv4Addresses() {
        List<String[]> out = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address) out.add(new String[]{ni.getName(), a.getHostAddress()});
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    /** Hotspot arayüzünün adresi (yoksa null). Tesla tarayıcısına yazılacak adres budur. */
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
