// Node.js'i (nodejs-mobile) uygulamanın içinde başlatır; Node'un çıktısını Android günlüğüne (logcat) aktarır.
#include <jni.h>
#include <string>
#include <vector>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>

#include "node.h"

static const char *TAG = "TeslaPlayerNode";
static int pipeStdout[2];
static int pipeStderr[2];

static void *logThread(void *arg) {
    int fd = *static_cast<int *>(arg);
    int prio = (fd == pipeStderr[0]) ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
    char buf[2048];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf) - 1)) > 0) {
        if (buf[n - 1] == '\n') n--;
        buf[n] = 0;
        __android_log_write(prio, TAG, buf);
    }
    return nullptr;
}

static void startRedirect() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    pipe(pipeStdout);
    pipe(pipeStderr);
    dup2(pipeStdout[1], STDOUT_FILENO);
    dup2(pipeStderr[1], STDERR_FILENO);
    pthread_t t1, t2;
    pthread_create(&t1, nullptr, logThread, &pipeStdout[0]);
    pthread_create(&t2, nullptr, logThread, &pipeStderr[0]);
    pthread_detach(t1);
    pthread_detach(t2);
}

extern "C" JNIEXPORT jint JNICALL
Java_nl_dedplay_teslaplayer_box_NodeService_startNodeWithArguments(JNIEnv *env, jclass, jobjectArray arguments) {
    // Node, argv'nin bellekte tek parça olmasını bekler
    jsize argc = env->GetArrayLength(arguments);
    std::vector<std::string> args;
    size_t total = 0;
    for (jsize i = 0; i < argc; i++) {
        auto js = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *s = env->GetStringUTFChars(js, nullptr);
        args.emplace_back(s);
        total += strlen(s) + 1;
        env->ReleaseStringUTFChars(js, s);
        env->DeleteLocalRef(js);
    }
    char *block = static_cast<char *>(calloc(total, 1));
    std::vector<char *> argv;
    char *p = block;
    for (auto &a : args) {
        memcpy(p, a.c_str(), a.size());
        argv.push_back(p);
        p += a.size() + 1;
    }

    static bool redirected = false;
    if (!redirected) { startRedirect(); redirected = true; }

    return jint(node::Start(argc, argv.data()));
}
