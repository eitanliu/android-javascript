#include <jni.h>
#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

// 只创建新的一对 PTY，不打开已有终端，也不更改应用进程的标准流或控制终端。
JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_SessionTerminal_openPair(JNIEnv *env, jobject self,
                                                        jintArray result, jbyteArray saved) {
    (void) self;
    if (!result || !saved || (*env)->GetArrayLength(env, result) != 4 ||
        (*env)->GetArrayLength(env, saved) < (jsize) sizeof(struct termios)) return EINVAL;
    int fds[2];
    struct winsize size = {.ws_row = 24, .ws_col = 80};
    if (openpty(&fds[0], &fds[1], NULL, NULL, &size) < 0) return errno;
    int error;
    for (int i = 0; i < 2; i++) {
        int flags = fcntl(fds[i], F_GETFL);
        if (flags < 0 || fcntl(fds[i], F_SETFL, flags | O_NONBLOCK) < 0 ||
            fcntl(fds[i], F_SETFD, FD_CLOEXEC) < 0) goto failure;
    }
    struct termios original = {0};
    if (tcgetattr(fds[1], &original) < 0 || ioctl(fds[1], TIOCGWINSZ, &size) < 0) goto failure;
    jint values[] = {fds[0], fds[1], size.ws_col, size.ws_row};
    (*env)->SetByteArrayRegion(env, saved, 0, sizeof(original), (const jbyte *) &original);
    if (!(*env)->ExceptionCheck(env)) (*env)->SetIntArrayRegion(env, result, 0, 4, values);
    if (!(*env)->ExceptionCheck(env)) return 0;
    errno = ENOMEM;
failure:
    error = errno;
    close(fds[0]);
    close(fds[1]);
    return error;
}

JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_SessionTerminal_termiosSize(JNIEnv *env, jobject self) {
    (void) env;
    (void) self;
    return sizeof(struct termios);
}

JNIEXPORT jint JNICALL
Java_android_jsruntime_platform_SessionTerminal_setMode(JNIEnv *env, jobject self, jint slave,
                                                       jbyteArray saved, jint mode) {
    (void) self;
    struct termios state;
    if (!saved || (*env)->GetArrayLength(env, saved) != sizeof(state)) return EINVAL;
    (*env)->GetByteArrayRegion(env, saved, 0, sizeof(state), (jbyte *) &state);
    if ((*env)->ExceptionCheck(env)) return EINVAL;
    if (mode == 2 || mode == 3) {
        cfmakeraw(&state);
        if (mode == 3) state.c_oflag |= OPOST;
    } else if (mode != 0) return EINVAL;
    return tcsetattr(slave, TCSANOW, &state) == 0 ? 0 : errno;
}
