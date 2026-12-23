package nl.dedplay.teslaplayer.box;

import java.util.Map;

/**
 * AirPlay alıcı kütüphanesi (libairplay_native.so, kaynak: cpp/airplay). Adlar yerel koddan aranır: DEĞİŞTİRME.
 * Yalnızca arm64 kutularda vardır; yoksa load() hata verir, uygulamanın geri kalanı etkilenmez.
 */
final class NativeBridge {
    private static boolean loaded = false;

    static synchronized void load() {
        if (loaded) return;
        System.loadLibrary("airplay_native");
        loaded = true;
    }

    native long nativeInit(Object callback, byte[] hwAddr, String name, String keyFile, boolean nohold, boolean requirePin);
    native int nativeStart(long handle, int port);
    native void nativeStop(long handle);
    native void nativeDestroy(long handle);
    native void nativeSetDisplaySize(long handle, int w, int h, int fps);
    native void nativeSetPlist(long handle, String key, int value);
    native void nativeSetH265Enabled(long handle, boolean enabled);
    native void nativeSetHlsEnabled(long handle, boolean enabled);
    native void nativeUpdatePlaybackInfo(long handle, float position, float duration, float rate, boolean ready);
    native void nativeVideoEnded(long handle, float duration);
    native Map<String, String> nativeGetRaopTxtRecords(long handle);
    native Map<String, String> nativeGetAirplayTxtRecords(long handle);
    native String nativeGetRaopServiceName(long handle);
}
