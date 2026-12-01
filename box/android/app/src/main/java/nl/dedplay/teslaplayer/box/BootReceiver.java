package nl.dedplay.teslaplayer.box;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** Kutu açılınca (veya uygulama güncellenince) bekçiyi, o da sunucuyu ve hotspot'u başlatır. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Log.i("TeslaPlayerBox", "Başlatma olayı: " + intent.getAction());
        KeeperService.start(context);
    }
}
