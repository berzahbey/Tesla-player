# AirPlay alıcısı (libairplay_native.so)

iPhone'un "Ekran Yansıtma" görüntüsünü alan yerel kısım. Java tarafı `NativeBridge` / `AirPlayReceiver`, Node tarafı `airplay.js`.

- `third_party/UxPlay_lib`: FDH2/UxPlay `lib/` (df67c212), jqssun/android-airplay-server'daki yamalar uygulanmış; `dnssd.c` yerine `android_dnssd_shim.c`.
- `native_bridge.cpp`, `android_*`: jqssun/android-airplay-server; paket adı değiştirildi.
- `audio_engine_stub.cpp`: boş; ses paketleri çözülmeden Java'ya verilir (`onAudioData`).
- `third_party/libplist`: libimobiledevice/libplist (yalnızca C kısmı).
- OpenSSL (libcrypto) depoda yok: `box/build-openssl.sh` derler.

Lisans: UxPlay ve android-airplay-server GPL-3.0, libplist LGPL-2.1, llhttp MIT. APK başkalarına dağıtılırsa kaynak kodu da verilmelidir.
