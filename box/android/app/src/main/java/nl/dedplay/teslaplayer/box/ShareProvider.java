package nl.dedplay.teslaplayer.box;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Kutudaki bir dosyayı başka bir uygulamaya geçici izinle verir (yalnızca okuma).
 * content://nl.dedplay.teslaplayer.box.share/f?p=<tam yol>. Dışa kapalı: izin yalnızca intent'le verilir
 * (FLAG_GRANT_READ_URI_PERMISSION), ör. Dosyalar → "dedplay'e yükle".
 */
public class ShareProvider extends ContentProvider {
    static final String AUTH = "nl.dedplay.teslaplayer.box.share";

    static Uri uriFor(File f) {
        return new Uri.Builder().scheme("content").authority(AUTH).path("f").appendQueryParameter("p", f.getAbsolutePath()).build();
    }

    private static File fileOf(Uri uri) throws FileNotFoundException {
        String p = uri.getQueryParameter("p");
        if (p == null) throw new FileNotFoundException();
        File f = new File(p);
        String c;
        try { c = f.getCanonicalPath(); } catch (Exception e) { throw new FileNotFoundException(); }
        // Yalnızca paylaşılan depolama (dahili hafıza, SD kart); uygulamanın kendi dosyaları değil
        if (!c.startsWith("/storage/") || !f.isFile()) throw new FileNotFoundException(p);
        return f;
    }

    @Override public boolean onCreate() { return true; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        return ParcelFileDescriptor.open(fileOf(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String sel, String[] args, String sort) {
        try {
            File f = fileOf(uri);
            MatrixCursor m = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
            m.addRow(new Object[]{f.getName(), f.length()});
            return m;
        } catch (FileNotFoundException e) { return null; }
    }

    @Override
    public String getType(Uri uri) {
        String p = uri.getQueryParameter("p");
        return p != null && p.toLowerCase().endsWith(".json") ? "application/json" : "application/octet-stream";
    }

    @Override public Uri insert(Uri uri, ContentValues v) { return null; }
    @Override public int delete(Uri uri, String s, String[] a) { return 0; }
    @Override public int update(Uri uri, ContentValues v, String s, String[] a) { return 0; }
}
