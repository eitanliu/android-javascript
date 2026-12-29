package android.jsruntime.bridge

import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.atomic.AtomicInteger

/** 每个会话共用一组文件编号。磁盘挂载拥有独立的句柄和监听器，内存目录只访问获准的存储实例。 */
class HostFiles(options: SessionOptions) : AutoCloseable {
    private class Disk(
        private val access: FileAccess,
        private val identity: Boolean,
        nextFile: AtomicInteger,
    ) : AutoCloseable {
        private val handles = access.Handles(identity, nextFile)
        private val watches = access.watches()

        suspend fun perform(method: String, args: JsonArray) = when (method) {
            "fs" -> access.perform(args, identity)
            "file" -> handles.perform(args)
            "watch" -> watches.perform(args)
            "sqliteImage" -> access.sqliteImage(args)
            else -> throw SecurityException("Unknown volume operation")
        }

        override fun close() {
            handles.close()
            watches.close()
        }
    }

    private val nextFile = AtomicInteger(3)
    private val disk = (options.fileAccess as? FileAccess)?.let { Disk(it, options.processAccess.identity, nextFile) }
    private val mounts = options.fileMounts.filterValues { it is FileAccess }.mapValues { (_, directory) ->
        Disk(directory as FileAccess, options.processAccess.identity, nextFile)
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
