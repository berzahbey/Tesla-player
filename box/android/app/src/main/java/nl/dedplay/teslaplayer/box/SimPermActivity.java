package nl.dedplay.teslaplayer.box;

import android.Manifest;
import android.app.Activity;
import android.os.Bundle;

/** Görünmez ekran: SIM günlüğü için telefon iznini ister (yalnızca /sim.html'den). Verilmezse hiçbir şey değişmez. */
public class SimPermActivity extends Activity {
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (b != null) return;
        Expect.set("phone", 30_000);
        requestPermissions(new String[]{Manifest.permission.READ_PHONE_STATE}, 1);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        Expect.clear();
        SimLog.tick(this);
        finish();
        overridePendingTransition(0, 0);
    }
}
