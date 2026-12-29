package android.jsruntime.bridge

import android.jsruntime.SessionOptions
import android.jsruntime.platform.NativeSqlite
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.atomic.AtomicInteger

/** 每个会话共用一组文件编号。磁盘挂载拥有独立的句柄和监听器，内存目录只访问获准的存储实例。 */
class HostFiles(options: SessionOptions) : AutoCloseable {
    private class Disk(
        val access: FileAccess,
        private val identity: Boolean,
        private val point: String,
        private val synchronous: Set<String>,
        nextFile: AtomicInteger,
    ) : AutoCloseable {
        private val handles = access.Handles(identity, nextFile)
        private val watches = access.watches()

        suspend fun perform(method: String, args: JsonArray) = when (method) {
            "fs" -> access.perform(args, identity)
            "file" -> handles.perform(args)
            "watch" -> watches.perform(args)
            "sqliteImage" -> {
                check(point + args[1].jsonPrimitive.content in synchronous) { "Database snapshot denied" }
                access.sqliteImage(args)
            }
            else -> throw SecurityException("Unknown volume operation")
        }

        override fun close() {
            handles.close()
            watches.close()
        }
    }

    private val nextFile = AtomicInteger(3)
    private val rootPoint = options.fileMount.orEmpty()
    private val synchronous = options.synchronousDatabases
    private val disk = (options.fileAccess as? FileAccess)?.let {
        Disk(it, options.processAccess.identity, rootPoint, synchronous, nextFile)
    }
    private val mounts = options.fileMounts.filterValues { it is FileAccess }.mapValues { (point, directory) ->
        Disk(directory as FileAccess, options.processAccess.identity, point, synchronous, nextFile)
    }
    private val memory = buildMap {
        val root = options.fileAccess
        if (root is NodeStorage.MemoryDirectory) put(options.fileMount ?: "/", root)
        for ((point, directory) in options.fileMounts) {
            if (directory is NodeStorage.MemoryDirectory) put(point, directory)
        }
    }
    val diskMounts get() = mounts.keys
    val memoryMounts get() = memory.keys

    /** 只为匹配的磁盘挂载打开连接。非磁盘路径交回会话内存卷，打开失败不改走其他挂载。 */
    suspend fun sqliteDatabase(path: String, config: JsonObject): NativeSqlite? {
        require(path.startsWith('/') && path.drop(1).split('/').none { it.isEmpty() || it == "." || it == ".." })
        // 挂载点是目录。不能因缺少相对文件名而把它当作未挂载的内存文件。
        require(path != rootPoint && path !in mounts && path !in memory)
        check(path !in synchronous) { "Database requires synchronous access" }
        if (disk != null && path.startsWith("$rootPoint/")) {
            return disk.access.sqliteDatabase(path.removePrefix(rootPoint), config)
        }
        val point = mounts.keys.firstOrNull { path.startsWith("$it/") } ?: return null
        return mounts.getValue(point).access.sqliteDatabase(path.removePrefix(point), config)
    }

    suspend fun perform(method: String, args: JsonArray): JsonElement = when (method) {
        "memory" -> withContext(Dispatchers.IO) {
            memory[args[0].jsonPrimitive.content]?.perform(args)
                ?: throw SecurityException("File access denied")
        }
        "mount" -> {
            val directory = mounts[args[0].jsonPrimitive.content] ?: throw SecurityException("File access denied")
            directory.perform(args[1].jsonPrimitive.content, args[2].jsonArray)
        }
        else -> checkNotNull(disk) { "File access denied" }.perform(method, args)
    }

    override fun close() {
        disk?.close()
        mounts.values.forEach { it.close() }
    }
}
