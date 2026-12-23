package nl.dedplay.teslaplayer.box;

import android.app.Activity;
import android.content.Intent;
import android.net.VpnService;
import android.os.Bundle;

/** Görünmez ekran: Tesla adresi (CarAddressVpn) için Android'in tek seferlik VPN iznini ister. */
public class CarAddressPermActivity extends Activity {
    private static final int REQ = 9;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (b != null) return;   // ekran yeniden kuruldu: izin penceresi zaten açık
        try {
            Intent i = VpnService.prepare(this);
            if (i != null) startActivityForResult(i, REQ);
            else done(true);
        } catch (Throwable e) {
            CarAddressVpn.failed("VPN izni istenemedi: " + e.getMessage());
            finish();
        }
    }

    @Override
    protected void onActivityResult(int req, int code, Intent data) {
        super.onActivityResult(req, code, data);
        if (req == REQ) done(code == RESULT_OK);
    }

    private void done(boolean ok) {
        if (ok) {
            Expect.clear();
            CarAddressVpn.ensure(this);
        } else {
            CarAddressVpn.failed("VPN izni verilmedi");
        }
        finish();
        overridePendingTransition(0, 0);
    }
}
