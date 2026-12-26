#define _GNU_SOURCE
#include <errno.h>
#include <jni.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>

// Kotlin 只在 API 34 起使用带 fchdir 的 posix_spawn。借用的程序、工作目录和管道描述符由调用方持有。
// argv 和环境按原生 UTF-8 传递，保留空参数，避免 Modified UTF-8 改变补充平面字符。
JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_NativeChild_start(JNIEnv *env, jobject self, jint executable, jint directory,
        jint input, jint output, jint error, jboolean detached, jbyteArray data, jint argc) {
    (void) self;
    if (!data || argc <= 0 || executable < 0 || directory < 0 || input < 0 || output < 0 || error < 0) return -EINVAL;
    jsize size = (*env)->GetArrayLength(env, data);
    if ((*env)->ExceptionCheck(env) || size <= 0 || argc > size) return -EINVAL;
    char *block = malloc((size_t) size);
    if (!block) return -ENOMEM;
    int result = -EINVAL;
    char **args = NULL;
    (*env)->GetByteArrayRegion(env, data, 0, size, (jbyte *) block);
    if ((*env)->ExceptionCheck(env) || block[size - 1] != 0) goto finish;
    size_t count = 0;
    for (jsize i = 0; i < size; ++i) count += block[i] == 0;
    if (count < (size_t) argc || count > SIZE_MAX / sizeof(char *) - 2) goto finish;
    args = calloc(count + 2, sizeof(char *));
    if (!args) {
        result = -ENOMEM;
        goto finish;
    }
    char *item = block;
    for (size_t i = 0; i < count; ++i) {
        args[i + (i >= (size_t) argc)] = item;
        item += strlen(item) + 1;
    }
    if (__builtin_available(android 34, *)) {
        char file[64];
        snprintf(file, sizeof(file), "/proc/self/fd/%d", executable);
        posix_spawn_file_actions_t actions;
        posix_spawnattr_t attr;
        int rc = posix_spawnattr_init(&attr);
        if (rc) {
            result = -rc;
            goto finish;
        }
        rc = posix_spawn_file_actions_init(&actions);
        if (!rc) {
            pid_t pid = 0;
            sigset_t reset;
            sigemptyset(&reset);
            rc = posix_spawnattr_setsigmask(&attr, &reset);
            sigaddset(&reset, SIGPIPE);
            if (!rc) rc = posix_spawnattr_setsigdefault(&attr, &reset);
            if (!rc) rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT |
                    POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | (detached ? POSIX_SPAWN_SETSID : 0));
            if (!rc) rc = posix_spawn_file_actions_addfchdir_np(&actions, directory);
            if (!rc) rc = posix_spawn_file_actions_adddup2(&actions, input, 0);
            if (!rc) rc = posix_spawn_file_actions_adddup2(&actions, output, 1);
            if (!rc) rc = posix_spawn_file_actions_adddup2(&actions, error, 2);
            if (!rc) rc = posix_spawn(&pid, file, &actions, &attr, args, args + argc + 1);
            posix_spawn_file_actions_destroy(&actions);
            result = rc ? -rc : pid;
        } else {
            result = -rc;
        }
        posix_spawnattr_destroy(&attr);
    } else {
        result = -ENOSYS;
    }
finish:
    free(args);
    for (jsize i = 0; i < size; ++i) ((volatile char *) block)[i] = 0;
    free(block);
    return result;
}

// 等待时先保留 PID。在 Kotlin 的同一把锁下回收或发送信号，避免 PID 被重用后误伤新进程。
JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_NativeChild_status(JNIEnv *env, jobject self, jint pid, jboolean reap) {
    (void) env;
    (void) self;
    if (pid <= 0) return INT32_MIN;
    siginfo_t info = {0};
    int rc;
    do {
        rc = waitid(P_PID, (id_t) pid, &info, WEXITED | (reap ? 0 : WNOWAIT));
    } while (rc < 0 && errno == EINTR);
    if (rc < 0) return INT32_MIN;
    return info.si_code == CLD_EXITED ? info.si_status : -info.si_status;
}

JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_ShellTerminal_status(JNIEnv *env, jobject self, jint pid, jboolean reap) {
    return Java_android_jsruntime_platform_NativeChild_status(env, self, pid, reap);
}
