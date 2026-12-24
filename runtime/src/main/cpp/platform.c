#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

// 不接收 PID、路径或脚本提供的原生指针。文件描述符由 Kotlin 在本次调用期间持有。
static void fail(JNIEnv *env, const char *message) {
    jclass exception = (*env)->FindClass(env, "java/io/IOException");
    if (exception == NULL || (*env)->ExceptionCheck(env)) return;
    (*env)->ThrowNew(env, exception, message);
    (*env)->DeleteLocalRef(env, exception);
}

static jlong micros(const struct timeval *value) {
    return (jlong) value->tv_sec * 1000000 + value->tv_usec;
}

JNIEXPORT jlongArray JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeUsage(JNIEnv *env, jobject self, jboolean thread) {
    (void) self;
    struct rusage data = {0};
    if (getrusage(thread ? RUSAGE_THREAD : RUSAGE_SELF, &data) != 0) {
        fail(env, "Unable to query resource usage");
        return NULL;
    }
    const jlong values[] = {
        micros(&data.ru_utime), micros(&data.ru_stime), data.ru_maxrss, data.ru_ixrss,
        data.ru_idrss, data.ru_isrss, data.ru_minflt, data.ru_majflt, data.ru_nswap,
        data.ru_inblock, data.ru_oublock, data.ru_msgsnd, data.ru_msgrcv, data.ru_nsignals,
        data.ru_nvcsw, data.ru_nivcsw,
    };
    const jsize count = sizeof(values) / sizeof(values[0]);
    jlongArray result = (*env)->NewLongArray(env, count);
    if (result == NULL || (*env)->ExceptionCheck(env)) return NULL;
    (*env)->SetLongArrayRegion(env, result, 0, count, values);
    return (*env)->ExceptionCheck(env) ? NULL : result;
}

JNIEXPORT jintArray JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeGroups(JNIEnv *env, jobject self) {
    (void) self;
    int count = getgroups(0, NULL);
    if (count < 0) {
        fail(env, "Unable to count application groups");
        return NULL;
    }
    if (count == 0) return (*env)->NewIntArray(env, 0);
    gid_t *groups = calloc((size_t) count, sizeof(gid_t));
    if (groups == NULL) {
        fail(env, "Unable to allocate application groups");
        return NULL;
    }
    int size = getgroups(count, groups);
    if (size < 0 || size > count) {
        free(groups);
        fail(env, "Unable to read application groups");
        return NULL;
    }
    jintArray result = (*env)->NewIntArray(env, size);
    if (result == NULL || (*env)->ExceptionCheck(env)) {
        free(groups);
        return NULL;
    }
    _Static_assert(sizeof(gid_t) == sizeof(jint), "Unsupported group ID size");
    (*env)->SetIntArrayRegion(env, result, 0, size, (const jint *) groups);
    free(groups);
    return (*env)->ExceptionCheck(env) ? NULL : result;
}

JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativePathFlags(JNIEnv *env, jobject self) {
    (void) env;
    (void) self;
    return O_PATH | O_NOFOLLOW | O_CLOEXEC;
}

JNIEXPORT void JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeReset(JNIEnv *env, jobject self, jint fd) {
    (void) self;
    const struct linger reset = { .l_onoff = 1, .l_linger = 0 };
    if (fd < 0 || setsockopt(fd, SOL_SOCKET, SO_LINGER, &reset, sizeof(reset)) != 0) {
        fail(env, "Unable to configure TCP reset");
    }
}

// 仅接受 IPv4 组播地址。接口与可选来源都固定在回环设备。
JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeMembership(JNIEnv *env, jobject self, jint fd,
                                                            jint group, jboolean specific, jboolean join) {
    (void) env;
    (void) self;
    if (fd < 0 || !IN_MULTICAST((uint32_t) group)) return EINVAL;
    struct ip_mreq_source request = {
        .imr_multiaddr.s_addr = htonl((uint32_t) group),
        .imr_interface.s_addr = htonl(INADDR_LOOPBACK),
        .imr_sourceaddr.s_addr = htonl(INADDR_LOOPBACK),
    };
    if (specific) {
        const int opt = join ? IP_ADD_SOURCE_MEMBERSHIP : IP_DROP_SOURCE_MEMBERSHIP;
        if (setsockopt(fd, IPPROTO_IP, opt, &request, sizeof(request)) != 0) return errno;
    } else {
        struct ip_mreq address = { request.imr_multiaddr, request.imr_interface };
        const int opt = join ? IP_ADD_MEMBERSHIP : IP_DROP_MEMBERSHIP;
        if (setsockopt(fd, IPPROTO_IP, opt, &address, sizeof(address)) != 0) return errno;
    }
    return 0;
}

JNIEXPORT jlong JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeType(JNIEnv *env, jobject self, jint fd) {
    (void) self;
    struct statfs info;
    if (fd < 0 || fstatfs(fd, &info) != 0) {
        fail(env, "Unable to query filesystem type");
        return 0;
    }
    return (jlong) (uint32_t) info.f_type;
}

static int timestamp(jlong millis, struct timespec *result) {
    jlong seconds = millis / 1000;
    jlong residue = millis % 1000;
    if (residue < 0) {
        seconds--;
        residue += 1000;
    }
    result->tv_sec = (time_t) seconds;
    result->tv_nsec = (long) residue * 1000000;
    return (jlong) result->tv_sec == seconds;
}

JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeTimes(JNIEnv *env, jobject self, jint fd, jboolean link,
                                                       jlong atime, jlong mtime) {
    (void) env;
    (void) self;
    struct stat info;
    if (fd < 0 || fstat(fd, &info) != 0) return EBADF;
    if (link ? !S_ISLNK(info.st_mode) : !(S_ISREG(info.st_mode) || S_ISDIR(info.st_mode))) return EINVAL;
    struct timespec times[2];
    if (!timestamp(atime, &times[0]) || !timestamp(mtime, &times[1])) return EOVERFLOW;
    if (link) {
        if (utimensat(fd, "", times, AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW) != 0) return errno;
    } else if (futimens(fd, times) != 0) return errno;
    return 0;
}
