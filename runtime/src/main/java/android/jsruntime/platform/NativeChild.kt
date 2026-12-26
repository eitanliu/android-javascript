package android.jsruntime.platform

import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import androidx.annotation.RequiresApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import java.io.File
import java.io.IOException
import java.util.concurrent.CompletableFuture

/** Android 14 起可以在 posix_spawn 中使用工作目录描述符。仅由宿主准备可执行文件、参数和环境。 */
@Keep
@RequiresApi(34)
object NativeChild {
    private external fun start(
        executable: Int,
        directory: Int,
        input: Int,
        output: Int,
        error: Int,
        detached: Boolean,
        data: ByteArray,
        argc: Int,
    ): Int

    private external fun status(pid: Int, reap: Boolean): Int

    /** 仅返回本次创建的进程句柄，脚本不可传入 PID。waitFor 用负数区分信号和正常退出码。 */
    fun launch(builder: ProcessBuilder, stdio: List<String>, detached: Boolean): Process {
        val command = builder.command().toList()
        val program = File(command.first())
        require(program.isAbsolute && stdio.size == 3)
        val directory = requireNotNull(builder.directory()).canonicalFile
        val fields = command + builder.environment().map { (key, value) -> "$key=$value" }
        require(fields.none { '\u0000' in it })
        val data = fields.joinToString("\u0000", postfix = "\u0000").encodeToByteArray()
        val owned = mutableListOf<ParcelFileDescriptor>()
        try {
            val pipes = stdio.map { mode ->
                if (mode == "pipe") ParcelFileDescriptor.createPipe().also { owned.addAll(it) }
                else {
                    val discard = File("/dev/null")
                    arrayOf(
                        ParcelFileDescriptor.open(discard, ParcelFileDescriptor.MODE_READ_ONLY).also(owned::add),
                        ParcelFileDescriptor.open(discard, ParcelFileDescriptor.MODE_WRITE_ONLY).also(owned::add),
                    )
                }
            }
            val pid = RuntimePlatform.descriptor(program.canonicalFile.toPath()).use { executable ->
                RuntimePlatform.descriptor(directory.toPath()).use { cwd ->
                    start(executable.fd, cwd.fd, pipes[0][0].fd, pipes[1][1].fd, pipes[2][1].fd, detached, data, command.size)
                }
            }
            if (pid <= 0) throw ErrnoException("posix_spawn", -pid)
            val parent = listOf(pipes[0][1], pipes[1][0], pipes[2][0])
            val child = Handle(pid, detached, parent[0], parent[1], parent[2])
            owned.removeAll(parent)
            return child
        } finally {
            data.fill(0)
            for (descriptor in owned) descriptor.close()
        }
    }

    private class Handle(
        val pid: Int,
        private val group: Boolean,
        stdin: ParcelFileDescriptor,
        stdout: ParcelFileDescriptor,
        stderr: ParcelFileDescriptor,
    ) : Process() {
        private val writer = ParcelFileDescriptor.AutoCloseOutputStream(stdin)
        private val reader = ParcelFileDescriptor.AutoCloseInputStream(stdout)
        private val errors = ParcelFileDescriptor.AutoCloseInputStream(stderr)
        private val result = CompletableFuture<Int>()
        private var released = false

        init {
            Dispatchers.IO.asExecutor().execute {
                val ready = status(pid, false)
                synchronized(result) {
                    // 组长先退出时，后代仍可能持有输出管道。保留组长 PID，直到句柄释放才回收。
                    if (ready == Int.MIN_VALUE || ((!group || released) && status(pid, true) == Int.MIN_VALUE)) {
                        result.completeExceptionally(IOException("ECHILD"))
                    } else result.complete(ready)
                }
            }
        }

        override fun getOutputStream() = writer
        override fun getInputStream() = reader
        override fun getErrorStream() = errors
        override fun waitFor(): Int = result.get()
        override fun exitValue() = if (result.isDone) result.get() else throw IllegalThreadStateException()
        override fun isAlive() = !result.isDone

        fun signal(number: Int, tree: Boolean) {
            synchronized(result) {
                if (!released && (!result.isDone || tree && group && !result.isCompletedExceptionally)) {
                    try {
                        Os.kill(if (tree && group) -pid else pid, number)
                    } catch (error: ErrnoException) {
                        if (error.errno != OsConstants.ESRCH) throw error
                    }
                }
            }
        }

        fun release() {
            synchronized(result) {
                if (released) return
                released = true
                if (group && result.isDone && !result.isCompletedExceptionally) status(pid, true)
            }
        }

        override fun destroy() = signal(OsConstants.SIGTERM, false)
        override fun destroyForcibly() = apply { signal(OsConstants.SIGKILL, true) }
    }

    /** 仅查询已启动的直接子进程。发信号仍须持有同一个 Handle，不能用数字创建句柄。 */
    fun systemPid(process: Process) = (process as Handle).pid

    /** 释放后禁止再向进程或进程组发送信号。等待中的进程由原来的等待线程回收。 */
    fun release(process: Process) = (process as Handle).release()

    fun signal(process: Process, number: Int, group: Boolean) {
        require(number > 0)
        (process as Handle).signal(number, group)
    }
}
