#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <jni.h>
#include <pwd.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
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
Java_com_eitanliu_javascript_RuntimePlatform_nativeSetPriority(JNIEnv *env, jobject self, jint priority) {
    (void) env;
    (void) self;
    if (priority < -20 || priority > 19) return EINVAL;
    return setpriority(PRIO_PROCESS, getpid(), priority) == 0 ? 0 : errno;
}

JNIEXPORT jbyteArray JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeUserName(JNIEnv *env, jobject self) {
    (void) self;
    struct passwd entry;
    struct passwd *result = NULL;
    long estimate = sysconf(_SC_GETPW_R_SIZE_MAX);
    size_t size = estimate > 0 ? (size_t) estimate : 1024;
    char *buffer = NULL;
    for (;;) {
        char *next = realloc(buffer, size);
        if (next == NULL) {
            free(buffer);
            fail(env, "Unable to allocate application user name");
            return NULL;
        }
        buffer = next;
        int status = getpwuid_r(getuid(), &entry, buffer, size, &result);
        if (status == 0) break;
        if (status != ERANGE || size > SIZE_MAX / 2) {
            free(buffer);
            return NULL;
        }
        size *= 2;
    }
    if (result == NULL || result->pw_name == NULL || strlen(result->pw_name) > INT32_MAX) {
        free(buffer);
        return NULL;
    }
    jsize length = (jsize) strlen(result->pw_name);
    jbyteArray name = (*env)->NewByteArray(env, length);
    if (name != NULL && !(*env)->ExceptionCheck(env)) {
        (*env)->SetByteArrayRegion(env, name, 0, length, (const jbyte *) result->pw_name);
    }
    free(buffer);
    return (*env)->ExceptionCheck(env) ? NULL : name;
}

// Android 的应用 seccomp 策略可能以 SIGSYS 终止调用者，不能用试调用探测是否允许切换凭据。
static int credential_policy(void) {
    int mode = prctl(PR_GET_SECCOMP, 0, 0, 0, 0);
    if (mode < 0) return errno;
    return mode == 0 ? 0 : EPERM;
}

JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeSetIdentity(JNIEnv *env, jobject self, jboolean group,
                                                             jboolean effective, jint value) {
    (void) env;
    (void) self;
    if (group) {
        if (getegid() == (gid_t) value && (effective || getgid() == (gid_t) value)) return 0;
    } else if (geteuid() == (uid_t) value && (effective || getuid() == (uid_t) value)) return 0;
    int policy = credential_policy();
    if (policy != 0) return policy;
    int result;
    if (group) result = effective ? setegid((gid_t) value) : setgid((gid_t) value);
    else result = effective ? seteuid((uid_t) value) : setuid((uid_t) value);
    return result == 0 ? 0 : errno;
}

JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeSetGroups(JNIEnv *env, jobject self, jintArray values) {
    (void) self;
    if (values == NULL) return EINVAL;
    int policy = credential_policy();
    if (policy != 0) return policy;
    jsize count = (*env)->GetArrayLength(env, values);
    if ((*env)->ExceptionCheck(env) || count < 0) return EINVAL;
    if (count == 0) return setgroups(0, NULL) == 0 ? 0 : errno;
    _Static_assert(sizeof(gid_t) == sizeof(jint), "Unsupported group ID size");
    gid_t *groups = calloc((size_t) count, sizeof(gid_t));
    if (groups == NULL) return ENOMEM;
    (*env)->GetIntArrayRegion(env, values, 0, count, (jint *) groups);
    if ((*env)->ExceptionCheck(env)) {
        free(groups);
        return EINVAL;
    }
    int result = setgroups((size_t) count, groups) == 0 ? 0 : errno;
    free(groups);
    return result;
}

JNIEXPORT jint JNICALL
Java_com_eitanliu_javascript_RuntimePlatform_nativeInitGroups(JNIEnv *env, jobject self, jstring user, jint group) {
    (void) self;
    if (user == NULL) return EINVAL;
    int policy = credential_policy();
    if (policy != 0) return policy;
    const char *name = (*env)->GetStringUTFChars(env, user, NULL);
    if (name == NULL) return ENOMEM;
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ReleaseStringUTFChars(env, user, name);
        return EINVAL;
    }
    int result = initgroups(name, (gid_t) group) == 0 ? 0 : errno;
    (*env)->ReleaseStringUTFChars(env, user, name);
    return result;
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
