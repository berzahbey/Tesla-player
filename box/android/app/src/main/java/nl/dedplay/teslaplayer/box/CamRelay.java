package nl.dedplay.teslaplayer.box;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.util.Log;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;

/**
 * Dashcam aktarıcısı. Kutu hem kameranın Wi-Fi'ına (internetsiz) hem SIM'e bağlıyken Android uygulamaların
 * bağlantılarını varsayılan ağdan (SIM) gönderiyor: Node (dashcam.js) kameraya (192.168.42.1) ulaşamıyor.
 * Burada 127.0.0.1'de dinlenir ve bağlantı kameraya her zaman Wi-Fi ağı üzerinden açılır:
 *   127.0.0.1:17878 -> kamera:7878 (komut)   127.0.0.1:10554 -> kamera:554 (RTSP, TCP)   127.0.0.1:19090 -> kamera:9090 (dosyalar)
 */
final class CamRelay {
    private static final String TAG = "TeslaPlayerBox";
    static final int[][] PORTS = { { 17878, 7878 }, { 10554, 554 }, { 19090, 9090 } };
    private static volatile String host = "192.168.42.1";
    private static boolean started = false;
    private CamRelay() {}

    static synchronized String start(Context ctx, String h) {
        if (h != null && !h.trim().isEmpty()) host = h.trim();
        if (started) return "Aktarıcı açık (" + host + ")";
        final Context c = ctx.getApplicationContext();
        for (final int[] pp : PORTS) {
            try {
                final ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), pp[0]));
                Thread t = new Thread(() -> {
                    while (true) {
                        try {
                            Socket in = ss.accept();
                            new Thread(() -> pipe(c, in, pp[1]), "camrelay-" + pp[1]).start();
                        } catch (Throwable e) { Log.w(TAG, "Dashcam aktarıcı: " + e); try { Thread.sleep(1000); } catch (InterruptedException ignored) {} }
                    }
                }, "camrelay-accept-" + pp[1]);
                t.setDaemon(true);
                t.start();
            } catch (Throwable e) {
                Log.w(TAG, "Dashcam aktarıcı " + pp[0] + " açılamadı: " + e);
                return "Aktarıcı açılamadı: " + e.getMessage();
            }
        }
        started = true;
        Log.i(TAG, "Dashcam aktarıcı açık -> " + host);
        return "Aktarıcı açıldı (" + host + ")";
    }

    /** Kutu şu an kameranın ağında mı: adreslerinden biri kamerayla aynı ağda (konum izni gerektirmez) */
    static boolean onCameraNet() {
        String net = host.substring(0, host.lastIndexOf('.') + 1);
        if (net.isEmpty()) return false;
        for (String[] ip : Util.ipv4Addresses()) if (ip[1].startsWith(net) && !ip[1].equals(host)) return true;
        return false;
    }

    /** Kutunun bağlı olduğu Wi-Fi ağı (hotspot değil, istemci) */
    static Network wifiNetwork(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                // Yerel VPN (Tesla adresi) altındaki Wi-Fi'ı da bildirir: o ağ değil
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return n;
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private static void pipe(Context c, Socket in, int port) {
        Socket out = null;
        try {
            Network n = wifiNetwork(c);
            out = new Socket();
            if (n != null) n.bindSocket(out);
            out.connect(new InetSocketAddress(host, port), 5000);
            in.setTcpNoDelay(true); out.setTcpNoDelay(true);
            final Socket a = in, b = out;
            Thread t = new Thread(() -> copy(a, b), "camrelay-up");
            t.setDaemon(true);
            t.start();
            copy(b, a);
        } catch (Throwable e) {
            Log.w(TAG, "Dashcam aktarıcı: kameraya bağlanılamadı (" + host + ":" + port + "): " + e.getMessage());
        } finally {
            close(in); close(out);
        }
    }

    private static void copy(Socket from, Socket to) {
        byte[] buf = new byte[64 * 1024];
        try {
            InputStream is = from.getInputStream();
            OutputStream os = to.getOutputStream();
            int r;
            while ((r = is.read(buf)) > 0) { os.write(buf, 0, r); os.flush(); }
        } catch (Throwable ignored) {
        } finally {
            close(from); close(to);
        }
    }

    private static void close(Socket s) { try { if (s != null) s.close(); } catch (Throwable ignored) {} }
}
