/* Ses motoru saplaması: kutu sesi kendisi çalmaz. AAC/ALAC paketleri android_raop_callbacks.c
   içinden doğrudan Java'ya verilir (onAudioData), airplay.js çözüp tarayıcıya yollar. */
#include "audio_engine.h"
#include "log_sink.h"
#include <memory>
struct AudioEngine { int dummy; };
extern "C" {
void audio_engine_set_default_stream_values(int sampleRate, int framesPerBurst) { (void)sampleRate; (void)framesPerBurst; }
bool audio_engine_configure(AudioEngine *e, int a, int b, int c, bool d, bool f, bool g, bool h, bool i) { (void)e;(void)a;(void)b;(void)c;(void)d;(void)f;(void)g;(void)h;(void)i; return false; }
void audio_engine_set_client_gain(AudioEngine *e, float gain) { (void)e;(void)gain; }
void audio_engine_on_format(AudioEngine *e, int ct, int spf) { (void)e;(void)ct;(void)spf; }
bool audio_engine_start(AudioEngine *e) { (void)e; return false; }
void audio_engine_pause(AudioEngine *e) { (void)e; }
bool audio_engine_get_debug(AudioEngine *e, void *dst, size_t dstLen) { (void)e;(void)dst;(void)dstLen; return false; }
void audio_engine_destroy(AudioEngine *e) { (void)e; }
void audio_engine_decode(AudioEngine *e, const uint8_t *data, int len, int ct, int64_t pts_ns) { (void)e;(void)data;(void)len;(void)ct;(void)pts_ns; }
}
AudioEngine *audio_engine_create(std::shared_ptr<LogSink> log, int sampleRate, int channels) { (void)log;(void)sampleRate;(void)channels; return nullptr; }
