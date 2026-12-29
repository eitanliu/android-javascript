#include <jni.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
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

// 交互式 Shell 由宿主显式创建。forkpty 只为子进程设置控制终端，父进程继续持有自己的标准流。
JNIEXPORT jlong JNICALL
Java_android_jsruntime_platform_ShellTerminal_spawn(JNIEnv *env, jobject self, jint directory,
                                                   jint columns, jint rows) {
    (void) env;
    (void) self;
    if (directory < 0 || columns < 1 || columns > USHRT_MAX || rows < 1 || rows > USHRT_MAX) return -EINVAL;
    char link[64], home[PATH_MAX + 6] = "HOME=";
    snprintf(link, sizeof(link), "/proc/self/fd/%d", directory);
    ssize_t length = readlink(link, home + 5, PATH_MAX);
    if (length < 0) return -errno;
    if (length == PATH_MAX) return -ENAMETOOLONG;
    home[length + 5] = 0;
    // 编辑和历史由输入界面处理，避免 Shell 再发送光标移动与行重绘序列。
    char *args[] = {"sh", "-i", "+o", "emacs", "+o", "vi", NULL};
    char *variables[] = {home, "ENV=/dev/null", "PATH=/system/bin:/system/xbin", "TERM=dumb", "LANG=C.UTF-8",
                         "PS1=$ ", "PS2=> ", NULL};
    struct winsize size = {.ws_row = (unsigned short) rows, .ws_col = (unsigned short) columns};
    long maximum = sysconf(_SC_OPEN_MAX);
    if (maximum < 0) return -(errno ? errno : EINVAL);
    sigset_t mask;
    sigemptyset(&mask);
    int master;
    pid_t pid = forkpty(&master, NULL, NULL, &size);
    if (pid < 0) return -errno;
    if (pid == 0) {
        // fork 与 exec 之间不调用 JVM，不继承应用的文件、套接字或信号屏蔽。
        if (fchdir(directory) < 0) _exit(126);
        for (int fd = 3; fd < maximum; fd++) close(fd);
        sigprocmask(SIG_SETMASK, &mask, NULL);
        signal(SIGPIPE, SIG_DFL);
        execve("/system/bin/sh", args, variables);
        _exit(127);
    }
    if (fcntl(master, F_SETFD, FD_CLOEXEC) == -1) {
        int error = errno;
        close(master);
        kill(pid, SIGKILL);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
        return -error;
    }
    return ((jlong) pid << 32) | (uint32_t) master;
}
