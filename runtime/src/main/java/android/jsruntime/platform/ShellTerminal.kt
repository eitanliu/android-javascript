package android.jsruntime.platform

import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

/**
 * 宿主在工作线程显式启动的 Android 交互式 Shell，拥有应用自身权限。directory 只指定起始目录。
 * 单个读者按 UTF-8 接收合并的标准输出和错误。取消会话时调用 close 中断读写并回收进程。
 */
@Keep
class ShellTerminal(directory: File, columns: Int = 80, rows: Int = 24) : AutoCloseable {
    private external fun spawn(directory: Int, columns: Int, rows: Int): Long
    private external fun status(pid: Int, reap: Boolean): Int

    private val pid: Int
    private val input: ParcelFileDescriptor.AutoCloseInputStream
    private val output: ParcelFileDescriptor.AutoCloseOutputStream
    private val result = CompletableDeferred<Int>()
    @Volatile
    private var closed = false

    init {
        require(directory.isDirectory)
        require(columns in 1..65535 && rows in 1..65535)
        val handle = RuntimePlatform.descriptor(directory.toPath()).use { spawn(it.fd, columns, rows) }
        if (handle < 0) throw ErrnoException("forkpty", -handle.toInt())
        pid = (handle ushr 32).toInt()
        val master = ParcelFileDescriptor.adoptFd(handle.toInt())
        try {
            input = ParcelFileDescriptor.AutoCloseInputStream(master)
            output = ParcelFileDescriptor.AutoCloseOutputStream(ParcelFileDescriptor.dup(master.fileDescriptor))
        } catch (error: Throwable) {
            master.close()
            runCatching { Os.kill(pid, OsConstants.SIGKILL) }.exceptionOrNull()?.let(error::addSuppressed)
            status(pid, true)
            throw error
        }
        Dispatchers.IO.asExecutor().execute {
            val code = status(pid, false)
            synchronized(this) {
                if (code == Int.MIN_VALUE || status(pid, true) == Int.MIN_VALUE) {
                    result.completeExceptionally(IOException("Shell wait failed"))
                } else result.complete(code)
            }
        }
    }

    /** 持续读取到终端结束，返回退出码或负信号编号。接收回调在 IO 线程执行。 */
    suspend fun read(receive: suspend (String) -> Unit): Int = withContext(Dispatchers.IO) {
        val reader = input.reader(Charsets.UTF_8)
        val buffer = CharArray(4096)
        while (!closed) {
            val count = try {
                reader.read(buffer)
            } catch (error: IOException) {
                // Linux 在最后一个从端关闭后可返回 EIO。
                if (closed || (error.cause as? ErrnoException)?.errno == OsConstants.EIO) break
                throw error
            }
            if (count < 0) break
            receive(String(buffer, 0, count))
        }
        result.await()
    }

    /** 输入原样写至主端，换行和控制字符由终端行规程处理。 */
    suspend fun write(text: String) = withContext(Dispatchers.IO) {
        check(!closed && !result.isCompleted) { "Shell closed" }
        output.write(text.encodeToByteArray())
    }

    @Synchronized
    override fun close() {
        if (closed) return
        closed = true
        try {
            if (!result.isCompleted) {
                try {
                    Os.kill(pid, OsConstants.SIGKILL)
                } catch (error: ErrnoException) {
                    if (error.errno != OsConstants.ESRCH) throw error
                }
            }
        } finally {
            try {
                output.close()
            } finally {
                input.close()
            }
        }
    }
}
