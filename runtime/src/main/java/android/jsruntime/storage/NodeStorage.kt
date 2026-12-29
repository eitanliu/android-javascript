package android.jsruntime.storage

import android.util.AtomicFile
import android.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File
import java.io.IOException

/** 会话或脚本子进程显式获得的目录。授权只覆盖该目录，镜像和句柄不自动传给其他会话。 */
sealed interface NodeDirectory {
    val writable: Boolean
}

/**
 * 一组 Node 文件的存储位置。Disk 按真实路径访问，Memory 只把路径用作卷内名称，不创建临时磁盘文件。
 * 对同一个 Memory 实例重新授权可重开已提交的文件，释放实例后不再保留。各会话的同步视图独立，
 * 新会话读取打开时已提交的内容。同一文件并发修改冲突报 EBUSY，取消或强制退出不等待最后一次同步。
 * 宿主文件操作是阻塞调用，在 IO 线程使用。工作目录等独立授权不受该选择影响。
 */
class NodeStorage(val mode: Mode) {
    enum class Mode { Disk, Memory }

    companion object {
        val Disk = NodeStorage(Mode.Disk)

        /**
         * 从宿主指定的单个私有文件恢复同步内存目录。文件不存在时从空目录开始，损坏时抛出异常。
         * 每批变更以完整快照原子替换，文件未加密。调用方在 IO 线程打开，同一文件同时只使用一个目录实例。
         * 适合小型配置和会话数据。取消或强制退出不等待尚未交付的变更。
         */
        fun openSnapshot(file: File): MemoryDirectory {
            val storage = NodeStorage(Mode.Memory)
            val bytes = Disk.read(file)
            if (bytes != null) {
                val values = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
                for ((path, value) in values) {
                    checkPath(path)
                    storage.entries["/$path"] = Entry(value.jsonObject, ++storage.revision)
                }
            }
            storage.snapshot = file
            return MemoryDirectory(storage, "")
        }

        private fun checkPath(path: String) {
            require(path.split('/').none { it.isEmpty() || it == "." || it == ".." || '\u0000' in it })
        }
    }

    private class Entry(val value: JsonObject, val version: Long)
    private val entries = mutableMapOf<String, Entry>()
    private var snapshot: File? = null
    private var revision = 0L

    /** 创建并授权可读写目录。磁盘的链接和权限位仍单独授权，内存节点只在卷内解析。 */
    fun writableDirectory(directory: File, links: Boolean = false, changeMode: Boolean = false): NodeDirectory {
        if (mode == Mode.Memory) return MemoryDirectory(this, directory.key())
        check(directory.isDirectory || directory.mkdirs() || directory.isDirectory) { "Cannot create directory" }
        return FileAccess(directory, writable = true, links = links, changeMode = changeMode)
    }

    private fun File.key() = absoluteFile.normalize().path.trimEnd('/')

    /** 宿主与 Node 共享已提交的普通文件，缺失时返回 null。 */
    @Synchronized
    fun read(file: File): ByteArray? {
        if (mode == Mode.Disk) return if (file.isFile) AtomicFile(file).readFully() else null
        val data = entries[file.key()]?.value?.get("data") ?: return null
        return Base64.decode(data.jsonPrimitive.content, Base64.DEFAULT)
    }

    /** 替换完整文件，失败时保留上次提交。 */
    @Synchronized
    fun write(file: File, data: ByteArray) {
        if (mode == Mode.Memory) {
            val value = buildJsonObject {
                put("mode", 0x81a4)
                put("mtime", System.currentTimeMillis())
                put("data", Base64.encodeToString(data, Base64.NO_WRAP))
            }
            entries[file.key()] = Entry(value, ++revision)
            return
        }
        val target = AtomicFile(file)
        val output = target.startWrite()
        try {
            output.write(data)
            target.finishWrite(output)
        } catch (failure: Throwable) {
            target.failWrite(output)
            throw failure
        }
    }

    @Synchronized
    fun delete(file: File) {
        if (mode == Mode.Memory) entries.remove(file.key()) else AtomicFile(file).delete()
    }

    /** 将原目录移到同级的空闲名称，原目录不存在时无需操作。 */
    @Synchronized
    fun moveDirectory(source: File, target: File) {
        require(source.parentFile == target.parentFile)
        if (mode == Mode.Disk) {
            if (source.exists() && (target.exists() || !source.renameTo(target))) throw IOException("Cannot move directory")
            return
        }
        val from = source.key()
        val to = target.key()
        val moved = entries.keys.filter { it == from || it.startsWith("$from/") }
        if (moved.isEmpty()) return
        if (entries.keys.any { it == to || it.startsWith("$to/") }) throw IOException("EEXIST")
        for (name in moved) {
            val entry = checkNotNull(entries.remove(name))
            entries[to + name.removePrefix(from)] = Entry(entry.value, ++revision)
        }
    }

    /** 每个授权对应一个独立的路径前缀。端口只收发相对路径和有版本号的变更。 */
    class MemoryDirectory(private val storage: NodeStorage, private val root: String) : NodeDirectory {
        override val writable = true

        fun perform(args: JsonArray): JsonElement = synchronized(storage) {
            val files = storage.entries
            when (args[1].jsonPrimitive.content) {
                "open" -> JsonArray(files.mapNotNull { (name, entry) ->
                    if (!name.startsWith("$root/")) null else JsonArray(
                        listOf(JsonPrimitive(name.substring(root.length + 1)), JsonPrimitive(entry.version), entry.value),
                    )
                })
                "commit" -> {
                    val changes = args[2].jsonArray.associate { change ->
                        val (name, version, value) = change.jsonArray
                        val path = name.jsonPrimitive.content
                        checkPath(path)
                        val key = "$root/$path"
                        if ((files[key]?.version ?: 0L) != version.jsonPrimitive.long) throw IOException("EBUSY")
                        key to if (value == JsonNull) null else value.jsonObject
                    }
                    storage.snapshot?.let { file ->
                        val next = buildJsonObject {
                            for ((key, entry) in files) if (key !in changes) put(key.drop(1), entry.value)
                            for ((key, value) in changes) if (value != null) put(key.drop(1), value)
                        }
                        Disk.write(file, next.toString().encodeToByteArray())
                    }
                    val version = ++storage.revision
                    for ((key, value) in changes) {
                        if (value == null) files.remove(key) else files[key] = Entry(value, version)
                    }
                    JsonPrimitive(version)
                }
                else -> throw SecurityException("Unknown volume operation")
            }
        }
    }
}
