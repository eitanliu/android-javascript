package android.jsruntime.storage

import android.jsruntime.platform.RuntimePlatform
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

/** 每个会话和挂载点独占打开的描述符。调用方串行执行 I/O，关闭可与在途读写并发。 */
class FileHandles(
    private val directory: AuthorizedDirectory,
    private val identity: Boolean,
    private val nextId: AtomicInteger,
) : AutoCloseable {
    private class OpenFile(val file: ParcelFileDescriptor, val append: Boolean, val birthtime: Long) : AutoCloseable {
        // 会话关闭可能与宿主 I/O 同时发生。原生操作借用独立副本，避免关闭后重用同一编号。
        @Synchronized
        fun duplicate() = file.dup()

        @Synchronized
        override fun close() = file.close()
    }

    private fun openFlags(value: JsonPrimitive): Int {
        val flags = if (value.isString) {
            val text = value.content
            val validFlags = setOf(
                "r", "r+", "rs", "sr", "rs+", "sr+",
                "w", "w+", "wx", "xw", "wx+", "xw+",
                "a", "a+", "ax", "xa", "ax+", "xa+", "as", "sa", "as+", "sa+",
            )
            require(text in validFlags) { "ERR_INVALID_ARG_VALUE" }
            var mode = when {
                '+' in text -> OsConstants.O_RDWR
                'r' in text -> OsConstants.O_RDONLY
                else -> OsConstants.O_WRONLY
            }
            if ('x' in text) mode = mode or OsConstants.O_EXCL
            if ('s' in text) mode = mode or OsConstants.O_SYNC
            if ('w' in text) mode = mode or OsConstants.O_CREAT or OsConstants.O_TRUNC
            if ('a' in text) mode = mode or OsConstants.O_CREAT or OsConstants.O_APPEND
            mode
        } else value.int
        require(flags and OsConstants.O_ACCMODE != OsConstants.O_ACCMODE) { "EINVAL" }
        val write = flags and OsConstants.O_ACCMODE != OsConstants.O_RDONLY
        val modifies = flags and (OsConstants.O_CREAT or OsConstants.O_TRUNC or OsConstants.O_APPEND) != 0
        if ((write || modifies) && !directory.writable) throw SecurityException("EACCES")
        require(write || flags and OsConstants.O_TRUNC == 0) { "EINVAL" }
        return flags or OsConstants.O_NOFOLLOW
    }

    private val files = mutableMapOf<Int, OpenFile>()
    private var closed = false

    private fun open(name: String, value: JsonPrimitive, mode: JsonElement?): JsonPrimitive {
        val flags = openFlags(value)
        val noFollow = !value.isString && value.int and OsConstants.O_NOFOLLOW != 0
        val file = directory.resolve(name, noFollow || flags and OsConstants.O_EXCL != 0)
        // O_DIRECTORY 交给内核判断，普通文件和 FIFO 均返回 ENOTDIR。管道只允许非阻塞打开。
        val directoryOnly = flags and RuntimePlatform.directoryFlag != 0
        val nonblocking = flags and OsConstants.O_NONBLOCK != 0
        if (!directoryOnly && file.exists() && !file.isFile && !file.isDirectory) {
            require(nonblocking && OsConstants.S_ISFIFO(Os.lstat(file.path).st_mode)) { "EINVAL" }
        }
        val permissions = mode?.jsonPrimitive?.int ?: (OsConstants.S_IRUSR or OsConstants.S_IWUSR)
        return synchronized(files) {
            check(!closed) { "EBADF" }
            val descriptor = Os.open(file.path, flags, permissions)
            try {
                val type = Os.fstat(descriptor).st_mode
                require(OsConstants.S_ISREG(type) || OsConstants.S_ISDIR(type) ||
                    nonblocking && OsConstants.S_ISFIFO(type)
                ) { "EINVAL" }
                val birthtime = attributes(file.toPath()).readAttributes().creationTime().toMillis()
                val id = nextId.getAndIncrement()
                files[id] = OpenFile(ParcelFileDescriptor.dup(descriptor), flags and OsConstants.O_APPEND != 0, birthtime)
                JsonPrimitive(id)
            } finally {
                Os.close(descriptor)
            }
        }
    }

    fun perform(args: JsonArray): JsonElement {
        try {
            val method = args[0].jsonPrimitive.content
            if (method == "open") {
                return open(args[1].jsonPrimitive.content, args[2].jsonPrimitive, args.getOrNull(3))
            }
            val id = args[1].jsonPrimitive.int
            val handle = synchronized(files) {
                if (method == "close") files.remove(id) else files[id]
            } ?: error("EBADF")
            val fd = handle.file.fileDescriptor
            when (method) {
                "close" -> handle.close()
                "chmod" -> {
                    val mode = args[2].jsonPrimitive.int
                    directory.checkMode()
                    Os.fchmod(fd, mode)
                }
                "chown" -> {
                    val (uid, gid) = directory.owner(args)
                    Os.fchown(fd, uid, gid)
                }
                "utimes" -> {
                    check(directory.writable) { "EACCES" }
                    handle.duplicate().use { file ->
                        check(RuntimePlatform.updateTimes(file, timestamp(args[2]), timestamp(args[3]))) { "ENOTSUP" }
                    }
                }
                "stat" -> return stat(Os.fstat(fd), handle.birthtime, identity)
                "sync" -> Os.fsync(fd)
                "datasync" -> Os.fdatasync(fd)
                "truncate" -> {
                    Os.ftruncate(fd, args[2].jsonPrimitive.long.coerceAtLeast(0))
                }
                "read" -> {
                    val length = args[2].jsonPrimitive.int
                    val position = args[3].jsonPrimitive.long
                    require(length >= 0 && position >= -1) { "EINVAL" }
                    val data = ByteArray(length)
                    val count = if (position == -1L) Os.read(fd, data, 0, length)
                    else Os.pread(fd, data, 0, length, position)
                    return JsonPrimitive(Base64.encodeToString(data, 0, count, Base64.NO_WRAP))
                }
                "write" -> {
                    val data = Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                    val position = args[3].jsonPrimitive.long
                    require(position >= -1) { "EINVAL" }
                    val size = if (handle.append || position == -1L) Os.write(fd, data, 0, data.size)
                    else Os.pwrite(fd, data, 0, data.size, position)
                    return JsonPrimitive(size)
                }
                else -> error("ENOTSUP")
            }
            return JsonNull
        } catch (error: IOException) {
            throw fileError(error)
        } catch (failure: ErrnoException) {
            error(OsConstants.errnoName(failure.errno) ?: "EIO")
        }
    }

    override fun close() {
        val active = synchronized(files) {
            closed = true
            files.values.toList().also { files.clear() }
        }
        for (handle in active) {
            try {
                handle.close()
            } catch (_: IOException) {
                // 继续释放同一会话中的其他句柄。
            }
        }
    }
}
