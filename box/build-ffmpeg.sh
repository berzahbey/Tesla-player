#!/usr/bin/env bash
# Tesla Player Box için Android ffmpeg/ffprobe derler (GitHub Actions'ta, NDK ile).
# Normal oynatmada görüntü KODLANMAZ (telefon işlemcisi H.264 kodlamayı kaldırmaz): görüntü kopyalanır,
# ses AAC'ye çevrilir, paket MP4/fMP4 HLS'e çevrilir, altyazılar WebVTT'ye çıkarılır.
# Tek istisna Tesla "sürüş modu": görüntü çözülüp hafif MPEG-1'e (480p) çevrilir, ses MP2'ye
# (Tesla araç hareketliyken <video>'yu donduruyor; MPEG-1 tarayıcıda JSMpeg ile <canvas>'a çiziliyor).
#
#   bash box/build-ffmpeg.sh <kaynak-klasörü> <çıktı-klasörü>
# Çıktı: <çıktı>/<abi>/libffmpeg.so ve libffprobe.so  (APK'da yerel kütüphane gibi durur, çalıştırılabilir)
# Dashcam (dashcam.js): kameranın RTSP canlı görüntüsü için rtsp/sdp/rtp ayrıştırıcıları ve udp/rtp protokolleri.
# Duran görüntü (dashcam-still.js): küçük gri kareler için rawvideo.
# Ortam: ANDROID_NDK_HOME (ya da ANDROID_NDK_LATEST_HOME), FF_ABIS (varsayılan "arm64-v8a armeabi-v7a")
# Yerelde parça listesini denemek için: FF_NATIVE=1 bash box/build-ffmpeg.sh <kaynak> <çıktı>
set -euo pipefail

SRC="$(cd "$1" && pwd)"
OUT="$(mkdir -p "$2" && cd "$2" && pwd)"
API=24
JOBS="$(nproc 2>/dev/null || echo 4)"

# Gereken parçalar (bunun dışında her şey kapalı: küçük ve hızlı derlenir)
COMMON=(
  --disable-everything --disable-autodetect --disable-doc --disable-debug
  --disable-ffplay --disable-avdevice --disable-postproc
  --enable-ffmpeg --enable-ffprobe --enable-swresample --enable-network --enable-zlib
  --enable-protocol=file,pipe,http,tcp,hls,httpproxy,data,concat,udp,rtp
  --enable-demuxer=matroska,mov,mpegts,mpegtsraw,hls,avi,flv,aac,ac3,eac3,mp3,flac,ogg,wav,dts,truehd,webvtt,srt,ass,concat,data,mpegps,h264,hevc,rtsp,sdp,rtp
  --enable-muxer=mp4,mov,ipod,hls,mpegts,webvtt,adts,null,segment,matroska,webm,image2,image2pipe,pcm_s16le,rawvideo
  --enable-decoder=h264,hevc,mpeg2video,mpeg4,mpeg1video,aac,aac_latm,ac3,eac3,dca,mp3,mp3float,mp2,mp2float,opus,vorbis,flac,truehd,mlp,alac,pcm_s16le,pcm_s24le,pcm_s32le,pcm_s16be,pcm_f32le,pcm_dvd,pcm_bluray,subrip,ass,ssa,webvtt,mov_text,text,srt,mjpeg,png
  --enable-encoder=aac,webvtt,mov_text,subrip,ass,mpeg1video,mp2,mjpeg,pcm_s16le,rawvideo
  --enable-parser=h264,hevc,aac,aac_latm,ac3,mpegaudio,dca,opus,vorbis,flac,mpeg4video,mpegvideo,vp9,av1,mlp,mjpeg,png
  --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc,extract_extradata,vp9_superframe,dts2pts,setts
  --enable-filter=scale,aresample,aformat,anull,null,format,abuffer,abuffersink,buffer,buffersink,copy,acopy,asetpts,setpts,volume,pan,channelmap
)

build() { # abi
  local abi="$1" b="$OUT/build-$1"
  rm -rf "$b" && mkdir -p "$b"
  local args=("${COMMON[@]}" --prefix="$b/install" --enable-pic --disable-shared --enable-static)
  if [ "${FF_NATIVE:-0}" != 1 ]; then
    local ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}"
    [ -d "$ndk" ] || { echo "NDK bulunamadı"; exit 1; }
    local tc="$ndk/toolchains/llvm/prebuilt/linux-x86_64"
    local arch cpu cc extra=()
    case "$abi" in
      arm64-v8a) arch=aarch64; cpu=armv8-a; cc="$tc/bin/aarch64-linux-android$API-clang" ;;
      armeabi-v7a) arch=arm; cpu=armv7-a; cc="$tc/bin/armv7a-linux-androideabi$API-clang"; extra=(--enable-neon --enable-thumb) ;;
      *) echo "bilinmeyen abi $abi"; exit 1 ;;
    esac
    args+=(--target-os=android --arch="$arch" --cpu="$cpu" --enable-cross-compile --cc="$cc" --cxx="$cc++"
      --nm="$tc/bin/llvm-nm" --ar="$tc/bin/llvm-ar" --ranlib="$tc/bin/llvm-ranlib" --strip="$tc/bin/llvm-strip"
      --sysroot="$tc/sysroot" --extra-ldflags="-Wl,-z,max-page-size=16384" "${extra[@]}")
  fi
  echo "== ffmpeg yapılandırılıyor: $abi"
  (cd "$b" && "$SRC/configure" "${args[@]}" > configure.log 2>&1) || { tail -40 "$b/configure.log"; exit 1; }
  echo "== ffmpeg derleniyor: $abi"
  (cd "$b" && make -j"$JOBS" > make.log 2>&1 && make install > /dev/null 2>&1) || { tail -60 "$b/make.log"; exit 1; }
  mkdir -p "$OUT/$abi"
  cp "$b/install/bin/ffmpeg" "$OUT/$abi/libffmpeg.so"
  cp "$b/install/bin/ffprobe" "$OUT/$abi/libffprobe.so"
  if [ "${FF_NATIVE:-0}" != 1 ]; then
    local tc="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}/toolchains/llvm/prebuilt/linux-x86_64"
    "$tc/bin/llvm-strip" "$OUT/$abi/libffmpeg.so" "$OUT/$abi/libffprobe.so"
  fi
  ls -la "$OUT/$abi"
  rm -rf "$b"
}

if [ "${FF_NATIVE:-0}" = 1 ]; then
  build native
else
  for abi in ${FF_ABIS:-arm64-v8a armeabi-v7a}; do build "$abi"; done
fi
echo "== ffmpeg hazır: $OUT"
