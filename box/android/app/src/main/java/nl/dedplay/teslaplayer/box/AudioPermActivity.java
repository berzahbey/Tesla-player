package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.app.Activity;
import android.os.Build;
import android.os.Bundle;

/** Görünmez ekran: kutunun sesini Ekran sayfasına gönderebilmek için ses kaydı iznini ister (Otomatik onay basar). */
public class AudioPermActivity extends Activity {
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (Build.VERSION.SDK_INT >= 23 && !AudioCap.hasPermission(this)) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        } else {
            finish();
        }
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        finish();
        overridePendingTransition(0, 0);
    }
}
