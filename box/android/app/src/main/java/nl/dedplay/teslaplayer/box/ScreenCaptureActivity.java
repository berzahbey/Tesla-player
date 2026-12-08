package nl.dedplay.teslaplayer.box;

import android.app.Activity;
import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;

/**
 * Görünmez ekran: Android'in "ekranı paylaş" iznini ister (Kutu ekranı için). Pencereye Otomatik onay basar;
 * Mac'ten box-kurulum.sh çalıştırıldıysa (PROJECT_MEDIA izni) Android hiç sormaz.
 */
public class ScreenCaptureActivity extends Activity {
    private static final int REQ = 7;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        try {
            MediaProjectionManager m = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            // Android 14+: "tek uygulama" seçeneği çıkmasın, hep tüm ekran
            Intent i = Build.VERSION.SDK_INT >= 34
                    ? m.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
                    : m.createScreenCaptureIntent();
            startActivityForResult(i, REQ);
        } catch (Throwable e) {
            Screen.failed("Ekran izni istenemedi: " + e.getMessage());
            finish();
        }
    }

    @Override
    protected void onActivityResult(int req, int code, Intent data) {
        super.onActivityResult(req, code, data);
        if (req == REQ) {
            if (code == RESULT_OK && data != null) {
                Intent s = new Intent(this, ScreenService.class)
                        .putExtra(ScreenService.EXTRA_CODE, code)
                        .putExtra(ScreenService.EXTRA_DATA, data);
                try {
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(s); else startService(s);
                } catch (Throwable e) {
                    Screen.failed("Ekran hizmeti başlatılamadı: " + e.getMessage());
                }
            } else {
                Screen.failed("Ekran paylaşma izni verilmedi");
            }
        }
        finish();
        overridePendingTransition(0, 0);
    }
}
