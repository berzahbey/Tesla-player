package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.app.Activity;
import android.os.Build;
import android.os.Bundle;

/** Görünmez ekran: GPS için konum iznini ister. Android "her zaman" iznini ayrı bir adımda verdiriyor (Otomatik onay basar). */
public class GpsPermActivity extends Activity {
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (b == null) next(0);
    }

    private void next(int done) {
        if (done < 1 && !Gps.hasPermission(this)) {
            Expect.set("gps", 30_000);
            requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, 1);
        } else if (done < 2 && Gps.hasPermission(this) && !Gps.hasBackground(this) && Build.VERSION.SDK_INT >= 29) {
            Expect.set("gpsbg", 45_000);
            requestPermissions(new String[]{Manifest.permission.ACCESS_BACKGROUND_LOCATION}, 2);
        } else {
            Expect.clear();
            Gps.restart(this);
            finish();
            overridePendingTransition(0, 0);
        }
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) { next(req); }
}
