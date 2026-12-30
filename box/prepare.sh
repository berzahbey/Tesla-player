#!/usr/bin/env bash
# Tesla Player Box: APK derlemesinden önce gerekenleri hazırlar.
#  1) nodejs-mobile'ı (Android için Node.js) indirir -> box/android/app/libnode/{include,bin/<abi>}
#  2) Sunucuyu (server.js + public + node_modules + box/node/main.js) tek zip yapar
#     -> box/android/app/src/main/assets/nodejs-project.zip
# GitHub Actions bunu kendisi çalıştırır. Mac'te elle derlemek istersen: bash box/prepare.sh
# (gh, npm ve unzip gerekir).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/box/android/app"
NODEJS_MOBILE_VERSION="${NODEJS_MOBILE_VERSION:-}"   # boşsa en yeni sürüm
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "== nodejs-mobile indiriliyor ${NODEJS_MOBILE_VERSION:-(en yeni)}"
mkdir -p "$WORK/nm"
if [ -n "$NODEJS_MOBILE_VERSION" ]; then
  gh release download "$NODEJS_MOBILE_VERSION" -R nodejs-mobile/nodejs-mobile -p '*android*.zip' -D "$WORK/nm"
else
  gh release download -R nodejs-mobile/nodejs-mobile -p '*android*.zip' -D "$WORK/nm"
fi
ZIP="$(ls "$WORK"/nm/*.zip | head -1)"
echo "   $ZIP"
unzip -q "$ZIP" -d "$WORK/nm/x"

rm -rf "$APP/libnode"
mkdir -p "$APP/libnode/include" "$APP/libnode/bin"
# Başlıklar: node.h'nin bulunduğu klasör -> libnode/include/node
NODE_H="$(find "$WORK/nm/x" -name node.h -path '*include*' | head -1)"
[ -n "$NODE_H" ] || { echo "node.h bulunamadı"; exit 1; }
cp -R "$(dirname "$NODE_H")" "$APP/libnode/include/node"
# Kütüphaneler: .../<abi>/libnode.so -> libnode/bin/<abi>/libnode.so
ABIS=()
while IFS= read -r so; do
  abi="$(basename "$(dirname "$so")")"
  case "$abi" in arm64-v8a|armeabi-v7a|x86_64|x86) ;; *) continue ;; esac
  mkdir -p "$APP/libnode/bin/$abi"
  cp "$so" "$APP/libnode/bin/$abi/libnode.so"
  ABIS+=("$abi")
done < <(find "$WORK/nm/x" -name libnode.so)
[ ${#ABIS[@]} -gt 0 ] || { echo "libnode.so bulunamadı"; exit 1; }
# Araç kutuları ARM: yalnızca ARM sürümlerini koy (APK küçük kalsın)
KEEP=()
for a in "${ABIS[@]}"; do case "$a" in arm64-v8a|armeabi-v7a) KEEP+=("$a") ;; *) rm -rf "$APP/libnode/bin/$a" ;; esac; done
TP_ABIS="$(IFS=,; echo "${KEEP[*]}")"
echo "   işlemci türleri: $TP_ABIS"

echo "== Sunucu paketleniyor"
P="$WORK/nodejs-project"
mkdir -p "$P"
cp "$ROOT/server.js" "$ROOT/airplay.js" "$ROOT/sources.js" "$ROOT/smb-ntlmv2.js" "$ROOT/cover-art.js" "$ROOT/radio.js" "$ROOT/tunnel.js" "$ROOT/dashcam.js" "$ROOT/dashcam-store.js" "$ROOT/dashcam-sync.js" "$ROOT/dashcam-still.js" "$ROOT/faststart.js" "$ROOT/package.json" "$ROOT/package-lock.json" "$P/"
cp -R "$ROOT/public" "$P/public"
cp "$ROOT/box/node/main.js" "$P/main.js"
(cd "$P" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
rm -f "$P/package-lock.json"
mkdir -p "$APP/src/main/assets"
rm -f "$APP/src/main/assets/nodejs-project.zip"
(cd "$P" && zip -qr -X "$APP/src/main/assets/nodejs-project.zip" .)
ls -la "$APP/src/main/assets/nodejs-project.zip"

# Derleme ayarlarını iş akışına ver
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "TP_ABIS=$TP_ABIS" >> "$GITHUB_ENV"
else
  echo "Derlemeden önce: export TP_ABIS=$TP_ABIS"
fi
echo "== Hazır"
