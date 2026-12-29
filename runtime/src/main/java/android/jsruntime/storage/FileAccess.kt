package android.jsruntime.storage

import android.jsruntime.platform.NativeSqlite
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/**
 * 仅授权宿主独占的应用私有目录。写入和删除需要开启 writable。
 * links 允许在授权根内创建、查询和跟随链接。虚拟绝对路径从授权根开始，链接自身操作不跟随末级链接。
 * changeMode 和 changeOwner 分别开放文件权限位与文件归属操作，最终结果由系统文件权限决定。
 * exposeRealPaths 允许本会话的 realpath 返回授权目录内实际路径，便于与已授权命令交换文件名。
 * 目录外仍不可访问，默认只提供虚拟路径。此选项不授予写入、子进程或链接权限。
 */
class FileAccess(
    directory: File,
    override val writable: Boolean = false,
    links: Boolean = false,
    changeMode: Boolean = false,
    changeOwner: Boolean = false,
    exposeRealPaths: Boolean = false,
) : NodeDirectory {
    private val paths = AuthorizedDirectory(directory, writable, links, changeMode, changeOwner)
    val exposedRoot = if (exposeRealPaths) paths.root.toString() else null
    private val lock = Mutex()

    fun watches() = FileWatches(lock) { name -> paths.resolve(name).toPath() }

    // 路径、句柄和数据库映像共用授权目录锁。文件监听等待事件时不占用该锁。
    private suspend fun <T> locked(action: suspend () -> T): T = withContext(Dispatchers.IO) {
        lock.withLock { action() }
    }

    /** 连接由调用方关闭。只读连接不创建文件，SQLite 打开后立即释放借用的描述符。 */
    suspend fun sqliteDatabase(name: String, options: JsonObject): NativeSqlite = locked {
        val readOnly = options["readOnly"]?.jsonPrimitive?.boolean == true
        val path = paths.resolve(name).toPath()
        check(path != paths.root && (readOnly || writable)) { "EACCES" }
        val flags = if (readOnly) OsConstants.O_RDONLY else OsConstants.O_RDWR or OsConstants.O_CREAT
        val closeOnExec = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) OsConstants.O_CLOEXEC else 0
        val descriptor = Os.open(
            path.toString(),
            flags or closeOnExec or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK,
            OsConstants.S_IRUSR or OsConstants.S_IWUSR,
        )
        try {
            check(OsConstants.S_ISREG(Os.fstat(descriptor).st_mode)) { "SQLITE_CANTOPEN" }
            ParcelFileDescriptor.dup(descriptor).use { NativeSqlite(it, options) }
        } finally {
            Os.close(descriptor)
        }
    }

    /**
     * SQLite WASM 在授权目录读入主文件，在交付脚本结果前提交完整的一致性快照。
     * 同进程提交串行比较原文件内容。外部写入冲突或活动日志不能用过期快照覆盖。
     */
    suspend fun sqliteImage(args: JsonArray): JsonElement = locked { paths.sqliteImage(args) }

    suspend fun perform(args: JsonArray) = perform(args, identity = false)

    /** 仅在会话获得身份权限时返回宿主应用所有文件的归属。 */
    suspend fun perform(args: JsonArray, identity: Boolean): JsonElement = locked { paths.perform(args, identity) }

    /** 会话编号只映射到本会话已打开的文件。改名或删除不会把操作转移到同名新文件。 */
    inner class Handles(
        identity: Boolean = false,
        nextId: AtomicInteger = AtomicInteger(3),
    ) : AutoCloseable {
        private val files = FileHandles(paths, identity, nextId)

        suspend fun perform(args: JsonArray): JsonElement = locked { files.perform(args) }

        override fun close() = files.close()
    }
}
