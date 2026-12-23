#!/usr/bin/env bash
# AirPlay alıcısının (cpp/airplay) şifreleme kütüphanesi: OpenSSL libcrypto.a, Android arm64.
#   bash box/build-openssl.sh <çıktı-klasörü>
# Çıktı: <çıktı>/arm64-v8a/{include,lib/libcrypto.a}
# Ortam: ANDROID_NDK_HOME (ya da ANDROID_NDK_LATEST_HOME)
set -euo pipefail

VER=3.4.4
SHA=7bdf55ac20f2779e99e5eca306f824fad2b37dee5a06cc35ed5a8b85a6060010
OUT="$(mkdir -p "$1" && cd "$1" && pwd)"
export ANDROID_NDK_ROOT="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}"
[ -d "$ANDROID_NDK_ROOT" ] || { echo "NDK bulunamadı"; exit 1; }
export PATH="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT

echo "== OpenSSL $VER indiriliyor"
curl -fsSL --retry 5 -o "$W/o.tgz" "https://github.com/openssl/openssl/releases/download/openssl-$VER/openssl-$VER.tar.gz"
echo "$SHA  $W/o.tgz" | sha256sum -c -
tar -xzf "$W/o.tgz" -C "$W"
cd "$W/openssl-$VER"
echo "== OpenSSL derleniyor (arm64-v8a)"
./Configure android-arm64 -D__ANDROID_API__=24 no-shared no-tests no-apps no-docs no-module no-engine no-legacy no-ssl3 no-comp > conf.log 2>&1 || { tail -30 conf.log; exit 1; }
make -j"$(nproc)" build_generated libcrypto.a > make.log 2>&1 || { tail -40 make.log; exit 1; }
D="$OUT/arm64-v8a"; rm -rf "$D"; mkdir -p "$D/lib"
cp -R include "$D/include"
cp libcrypto.a "$D/lib/"
ls -la "$D/lib"
