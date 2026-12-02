package nl.dedplay.teslaplayer.box;

import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.os.Binder;
import android.os.Environment;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Tesla Player sunucusunu (Node.js) çalıştırır. Ayrı bir süreçte (":node") çalışır:
 * Node bir süreçte yalnızca bir kez başlatılabildiği için, sunucu kapanınca (ör. ayar değişikliğinden
 * sonra yeniden başlatma) bu süreç biter ve KeeperService'in bağlantısı sayesinde Android onu
 * kendiliğinden yeniden kurar.
 */
public class NodeService extends Service {
    static final String TAG = "TeslaPlayerBox";

    static {
        System.loadLibrary("node");
        System.loadLibrary("native-lib");
    }

    static native int startNodeWithArguments(String[] args);

    private static boolean started = false;
    private final IBinder binder = new Binder();

    @Override
    public void onCreate() {
        super.onCreate();
        synchronized (NodeService.class) {
            if (started) return;
            started = true;
        }
        Thread t = new Thread(null, this::runNode, "node", 16 * 1024 * 1024);
        t.start();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    private void runNode() {
        int code = -1;
        try {
            File project = prepareProject();
            File env = writeEnv();
            Log.i(TAG, "Node başlıyor: " + project);
            code = startNodeWithArguments(new String[]{
                    "node",
                    new File(project, "main.js").getAbsolutePath(),
                    env.getAbsolutePath()
            });
        } catch (Throwable e) {
            Log.e(TAG, "Node başlatılamadı", e);
            try { Thread.sleep(5000); } catch (InterruptedException ignored) {}
        }
        Log.w(TAG, "Node durdu (kod " + code + "), süreç yeniden başlatılıyor");
        // Node aynı süreçte tekrar başlatılamaz: süreci bitir, Android hizmeti yeniden kurar
        android.os.Process.killProcess(android.os.Process.myPid());
        System.exit(0);
    }

    /** assets/nodejs-project.zip'i uygulama güncellendiyse (veya ilk açılışta) diske açar. */
    private File prepareProject() throws Exception {
        File dir = new File(getFilesDir(), "nodejs-project");
        File stamp = new File(getFilesDir(), "nodejs-project.stamp");
        PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
        String want = pi.lastUpdateTime + ":" + pi.versionCode;
        String have = "";
        try { have = Util.readText(stamp).trim(); } catch (IOException ignored) {}
        if (want.equals(have) && new File(dir, "main.js").exists()) return dir;

        Log.i(TAG, "Sunucu dosyaları açılıyor");
        Util.deleteRecursive(dir);
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        String root = dir.getCanonicalPath() + File.separator;
        try (InputStream raw = getAssets().open("nodejs-project.zip");
             ZipInputStream zin = new ZipInputStream(raw)) {
            ZipEntry e;
            byte[] buf = new byte[65536];
            while ((e = zin.getNextEntry()) != null) {
                File out = new File(dir, e.getName());
                if (!out.getCanonicalPath().startsWith(root)) continue; // zip dışına yazma
                if (e.isDirectory()) {
                    //noinspection ResultOfMethodCallIgnored
                    out.mkdirs();
                    continue;
                }
                //noinspection ResultOfMethodCallIgnored
                out.getParentFile().mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zin.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
        }
        Util.writeText(stamp, want);
        return dir;
    }

    /** Sunucunun ortam ayarları (main.js okur). Player ayarları DATA_DIR'de kalır, güncellemede silinmez. */
    private File writeEnv() throws Exception {
        File data = new File(getFilesDir(), "data");
        //noinspection ResultOfMethodCallIgnored
        data.mkdirs();
        File tmp = new File(getCacheDir(), "tmp");
        //noinspection ResultOfMethodCallIgnored
        tmp.mkdirs();
        JSONObject env = new JSONObject();
        env.put("TP_BOX", "1");
        env.put("PORT", String.valueOf(BuildConfig.SERVER_PORT));
        env.put("DATA_DIR", data.getAbsolutePath());
        env.put("BOX_CONFIG", new File(data, "box-config.json").getAbsolutePath());
        env.put("TMPDIR", tmp.getAbsolutePath());
        // Node, Android uygulamalarında TMPDIR'i güvenlik gereği okumuyor (os.tmpdir() -> /tmp): ayrıca verilir
        env.put("TP_TMPDIR", tmp.getAbsolutePath());
        env.put("HOME", getFilesDir().getAbsolutePath());
        env.put("BOX_INTERNAL_STORAGE", Environment.getExternalStorageDirectory().getAbsolutePath());
        StringBuilder vols = new StringBuilder();
        for (String[] v : Util.removableVolumes(this)) { if (vols.length() > 0) vols.append('\n'); vols.append(v[0]); }
        env.put("BOX_EXTERNAL_STORAGE", vols.toString());
        // Kutuda olmayan araçlar: YouTube (yt-dlp/python), Intel VAAPI
        env.put("YT_DAEMON", "0");
        env.put("YTDLP_AUTO_UPDATE", "0");
        env.put("DISABLE_VAAPI", "1");
        // ffmpeg ileride APK'ya "libffmpeg.so" adıyla eklenirse kendiliğinden kullanılır
        File ff = new File(getApplicationInfo().nativeLibraryDir, "libffmpeg.so");
        File fp = new File(getApplicationInfo().nativeLibraryDir, "libffprobe.so");
        env.put("FFMPEG_BIN", ff.exists() ? ff.getAbsolutePath() : "");
        env.put("FFPROBE_BIN", fp.exists() ? fp.getAbsolutePath() : "");
        File f = new File(getFilesDir(), "node-env.json");
        Util.writeText(f, env.toString(2));
        return f;
    }
}
