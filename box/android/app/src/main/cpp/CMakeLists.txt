cmake_minimum_required(VERSION 3.10)
project(teslaplayerbox)

# nodejs-mobile (libnode.so) ve başlıkları: box/prepare.sh indirir -> app/libnode/{include,bin/<abi>}
set(LIBNODE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../../libnode)

add_library(native-lib SHARED native-lib.cpp)
target_include_directories(native-lib PRIVATE ${LIBNODE_DIR}/include/node)

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES IMPORTED_LOCATION ${LIBNODE_DIR}/bin/${ANDROID_ABI}/libnode.so)

find_library(log-lib log)
target_link_libraries(native-lib libnode ${log-lib})

# AirPlay alıcısı ("dedplay"): yalnızca 64 bit kutular; OpenSSL'i box/build-openssl.sh hazırlar
if(ANDROID_ABI STREQUAL "arm64-v8a")
  set(OPENSSL_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../../openssl/${ANDROID_ABI})
  if(EXISTS ${OPENSSL_DIR}/lib/libcrypto.a)
    add_subdirectory(airplay)
  else()
    message(WARNING "OpenSSL yok (box/build-openssl.sh): AirPlay alıcısı bu derlemede olmayacak")
  endif()
endif()
