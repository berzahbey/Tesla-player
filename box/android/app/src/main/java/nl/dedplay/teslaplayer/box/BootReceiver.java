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
        String a = intent.getAction();
        // Şifreli depolama henüz açılmadıysa (LOCKED_BOOT_COMPLETED) bekçi başlayamaz: kilit açılınca (USER_UNLOCKED /
        // BOOT_COMPLETED) yeniden denenir. Ekransız kutuda kilit olmadığı için bu birkaç saniye sürer.
        if ("android.intent.action.LOCKED_BOOT_COMPLETED".equals(a)) {
            android.os.UserManager um = (android.os.UserManager) context.getSystemService(Context.USER_SERVICE);
            if (android.os.Build.VERSION.SDK_INT >= 24 && um != null && !um.isUserUnlocked()) return;
        }
        KeeperService.start(context, a == null ? "açılış" : a.substring(a.lastIndexOf('.') + 1));
    }
}
