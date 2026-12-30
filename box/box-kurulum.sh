#!/usr/bin/env bash
# Tesla Player Box – tek seferlik izinleri Mac'ten adb ile verir (kutunun ekranına gerek kalmaz).
#
# Kullanım:
#   bash box/box-kurulum.sh                      # USB ile bağlı tek cihaz
#   bash box/box-kurulum.sh 192.168.43.1         # Wi-Fi (adb tcpip / kablosuz hata ayıklama) ile
#   bash box/box-kurulum.sh 192.168.1.128 --tv   # TV'de deneme: ana ekran yapılmaz, hotspot otomatik açma kapatılır
#   bash box/box-kurulum.sh --apk ~/Downloads/TeslaPlayerBox.apk   # önce APK'yı da kurar
#
# Ön koşul: kutuda Geliştirici seçenekleri → "USB hata ayıklama" (veya "Kablosuz hata ayıklama") bir kere açılmış olmalı
# ve ilk bağlantıda kutunun ekranında çıkan "izin verilsin mi?" sorusu "Her zaman" ile onaylanmış olmalı.
# Mac'te adb yoksa: brew install android-platform-tools
set -u

PKG=nl.dedplay.teslaplayer.box
TV=0
APK=""
HOST=""
while [ $# -gt 0 ]; do
  case "$1" in
    \#*) break ;;  # yapıştırılan açıklama: sonrasını yok say
    --tv) TV=1 ;;
    --apk) APK="${2:-}"; shift ;;
    *) HOST="$1" ;;
  esac
  shift
done

command -v adb >/dev/null 2>&1 || { echo "adb bulunamadı. Önce: brew install android-platform-tools"; exit 1; }

ADB=(adb)
if [ -n "$HOST" ]; then
  case "$HOST" in *:*) ;; *) HOST="$HOST:5555" ;; esac
  echo "== Bağlanılıyor: $HOST"
  adb connect "$HOST" || true
  ADB=(adb -s "$HOST")
fi

if ! "${ADB[@]}" get-state >/dev/null 2>&1; then
  echo "Cihaza bağlanılamadı. Kutuda USB/kablosuz hata ayıklama açık mı, 'izin verilsin mi?' onaylandı mı?"
  "${ADB[@]}" devices
  exit 1
fi
SDK="$("${ADB[@]}" shell getprop ro.build.version.sdk | tr -d '\r')"
MODEL="$("${ADB[@]}" shell getprop ro.product.model | tr -d '\r')"
echo "== Cihaz: $MODEL (Android SDK $SDK)"

if [ -n "$APK" ]; then
  echo "== APK kuruluyor: $APK"
  "${ADB[@]}" install -r "$APK" || { echo "APK kurulamadı"; exit 1; }
fi

if ! "${ADB[@]}" shell pm path "$PKG" >/dev/null 2>&1; then
  echo "Tesla Player Box bu cihazda kurulu değil. --apk ile APK'yı verin."
  exit 1
fi

ok=0; fail=0
run() { # açıklama, komut...
  local label="$1"; shift
  if out="$("${ADB[@]}" shell "$@" 2>&1)" && ! echo "$out" | grep -qiE "exception|error|unknown|not found|denied"; then
    echo "  ✓ $label"; ok=$((ok+1))
  else
    echo "  ✗ $label  ($(echo "$out" | head -1 | tr -d '\r'))"; fail=$((fail+1))
  fi
}

echo "== İzinler"
if [ "$SDK" -ge 30 ]; then
  run "Dosya erişimi (tüm dosyalar)" appops set "$PKG" MANAGE_EXTERNAL_STORAGE allow
else
  run "Dosya erişimi" pm grant "$PKG" android.permission.READ_EXTERNAL_STORAGE
fi
run "Sistem ayarlarını değiştirme (hotspot)" appops set "$PKG" WRITE_SETTINGS allow
run "Pil optimizasyonu kapalı" dumpsys deviceidle whitelist +"$PKG"
[ "$SDK" -ge 33 ] && run "Bildirim izni" pm grant "$PKG" android.permission.POST_NOTIFICATIONS
run "Diğer uygulamaların üzerinde gösterme" appops set "$PKG" SYSTEM_ALERT_WINDOW allow
# Kutu ekranı (Tesla Player'daki Ekran sayfası): Android "ekranı paylaş" diye sormasın
run "Ekran paylaşma (Kutu ekranı)" appops set "$PKG" PROJECT_MEDIA allow
# Tesla adresi (http://100.99.9.9:8080): Android "VPN bağlantısı" diye sormasın
run "Tesla adresi (yerel VPN)" appops set "$PKG" ACTIVATE_VPN allow
[ "$SDK" -ge 29 ] && run "Kutunun sesi (Ekran sayfasında)" pm grant "$PKG" android.permission.RECORD_AUDIO
if [ "$SDK" -ge 31 ]; then
  run "Bluetooth izni (bağlanma)" pm grant "$PKG" android.permission.BLUETOOTH_CONNECT
  run "Bluetooth izni (arama)" pm grant "$PKG" android.permission.BLUETOOTH_SCAN
  run "Bluetooth izni (görünür olma)" pm grant "$PKG" android.permission.BLUETOOTH_ADVERTISE
fi

run "Konum izni (GPS: araç hareketli mi)" pm grant "$PKG" android.permission.ACCESS_FINE_LOCATION
[ "$SDK" -ge 29 ] && run "Konum izni (her zaman)" pm grant "$PKG" android.permission.ACCESS_BACKGROUND_LOCATION

echo "== Otomatik onay (erişilebilirlik hizmeti)"
# Kapanırsa (güncelleme, çökme) uygulama kendisi geri açabilsin
run "Telefon izni (SIM günlüğü: şebeke, 4G/3G, sinyal)" pm grant "$PKG" android.permission.READ_PHONE_STATE
run "Otomatik onay kendini onarabilsin" pm grant "$PKG" android.permission.WRITE_SECURE_SETTINGS
SVC="$PKG/$PKG.AutoConfirmService"
CUR="$("${ADB[@]}" shell settings get secure enabled_accessibility_services | tr -d '\r')"
if echo "$CUR" | grep -q "AutoConfirmService"; then
  echo "  ✓ zaten açık"; ok=$((ok+1))
else
  if [ -z "$CUR" ] || [ "$CUR" = "null" ]; then NEW="$SVC"; else NEW="$CUR:$SVC"; fi
  run "Otomatik onay açıldı" settings put secure enabled_accessibility_services "$NEW"
  "${ADB[@]}" shell settings put secure accessibility_enabled 1 >/dev/null 2>&1
fi

if [ "$TV" = 1 ]; then
  echo "== TV modu: ana ekran yapılmadı"
else
  echo "== Ana ekran (kutu açılınca ilk Tesla Player Box)"
  run "Ana ekran ayarlandı" cmd package set-home-activity "$PKG/.MainActivity"
fi

echo "== Uygulama başlatılıyor"
"${ADB[@]}" shell am start -n "$PKG/.MainActivity" >/dev/null 2>&1 && echo "  ✓ açıldı"

[ "$TV" = 1 ] && echo "  TV'de hotspot yok: Kutu ayarları sayfasında 'Kapanınca otomatik aç'ı KAPALI yapın."

echo
echo "Bitti: $ok başarılı, $fail başarısız."
[ "$fail" -gt 0 ] && echo "Başarısız olanları kutudaki Tesla Player Box ekranından (monitör / AiControl) tamamlayın."
echo "Kalan her şey Tesla tarayıcısında: http://<kutu-adresi>:8080 → ⚙ (Kutu ayarları)"
