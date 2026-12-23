# AirPlay alıcısı: libairplay_native.so (ayrıntı: README.md)
# OPENSSL_DIR: box/build-openssl.sh çıktısı ({include,lib/libcrypto.a})
set(UX ${CMAKE_CURRENT_SOURCE_DIR}/third_party/UxPlay_lib)
set(PL ${CMAKE_CURRENT_SOURCE_DIR}/third_party/libplist)

add_library(plist STATIC
  ${PL}/src/base64.c ${PL}/src/bplist.c ${PL}/src/bytearray.c ${PL}/src/hashtable.c
  ${PL}/src/jplist.c ${PL}/src/jsmn.c ${PL}/src/oplist.c ${PL}/src/out-default.c ${PL}/src/out-limd.c
  ${PL}/src/out-plutil.c ${PL}/src/plist.c ${PL}/src/ptrarray.c ${PL}/src/time64.c ${PL}/src/xplist.c
  ${PL}/libcnary/cnary.c ${PL}/libcnary/node.c ${PL}/libcnary/node_list.c)
target_include_directories(plist PUBLIC ${PL}/include PRIVATE ${PL}/src ${PL}/libcnary/include)
target_compile_definitions(plist PRIVATE _GNU_SOURCE HAVE_STRNDUP PACKAGE_VERSION="2.6.0")

add_library(airplay_native SHARED
  ${UX}/airplay_video.c ${UX}/byteutils.c ${UX}/compat.c ${UX}/crypto.c
  ${UX}/fairplay_playfair.c ${UX}/http_request.c ${UX}/http_response.c ${UX}/httpd.c
  ${UX}/logger.c ${UX}/mirror_buffer.c ${UX}/netutils.c ${UX}/pairing.c ${UX}/raop.c
  ${UX}/raop_buffer.c ${UX}/raop_ntp.c ${UX}/raop_rtp.c ${UX}/raop_rtp_mirror.c
  ${UX}/srp.c ${UX}/utils.c
  ${UX}/llhttp/api.c ${UX}/llhttp/http.c ${UX}/llhttp/llhttp.c
  ${UX}/playfair/hand_garble.c ${UX}/playfair/modified_md5.c ${UX}/playfair/omg_hax.c
  ${UX}/playfair/playfair.c ${UX}/playfair/sap_hash.c
  android_dnssd_shim.c android_raop_callbacks.c native_bridge.cpp audio_engine_stub.cpp)
target_include_directories(airplay_native PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR} ${UX} ${UX}/llhttp ${UX}/playfair ${OPENSSL_DIR}/include)
target_compile_definitions(airplay_native PRIVATE ANDROID __STDC_CONSTANT_MACROS PLIST_210 TARGET_RT_LITTLE_ENDIAN=1)
target_link_libraries(airplay_native plist ${OPENSSL_DIR}/lib/libcrypto.a m log)
