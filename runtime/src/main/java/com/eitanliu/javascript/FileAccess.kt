package com.eitanliu.javascript

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.channels.NonReadableChannelException
import java.nio.channels.NonWritableChannelException
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.OpenOption
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.FileTime

/** 仅授权宿主独占的应用私有目录。写入和删除需要单独开启。 */
class FileAccess(directory: File, private val writable: Boolean = false) {
    private val root = directory.canonicalFile.toPath()
    private val lock = Mutex()
    private val limit = 1024 * 1024

    init {
        require(directory.isDirectory && root.parent != null)
    }

    private fun resolve(name: String): File {
        require(name.isNotEmpty() && '\u0000' !in name)
        var current = root
        for (part in name.split('/')) {
            if (part.isEmpty() || part == ".") continue
            require(part != "..") { "Outside authorized directory" }
            current = current.resolve(part)
            require(!Files.isSymbolicLink(current)) { "Symbolic links are not allowed" }
        }
        return current.toFile()
    }

    suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        // 同一授权对象下的文件检查和操作串行，避免并发追加绕过单文件大小限制。
        lock.withLock {
            performLocked(args)
        }
    }

    private fun performLocked(args: JsonArray): JsonElement {
        val operation = args[0].jsonPrimitive.content
        val file = resolve(args[1].jsonPrimitive.content)
        val path = file.toPath()
        if (operation !in setOf("readFile", "readdir", "stat", "access", "realpath")) {
            check(writable && path != root) { "Read-only directory" }
        }
        if (!file.exists() && operation !in setOf("writeFile", "appendFile", "mkdir", "mkdtemp")) {
            if (operation == "rm" && args[3].jsonPrimitive.boolean) return JsonNull
            error("ENOENT")
        }
        return try {
            when (operation) {
                "readFile" -> {
                    require(file.isFile && file.length() <= limit) { "Not a regular file or too large" }
                    val bytes = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS).use { it.readBytes() }
                    require(bytes.size <= limit)
                    JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
                }
                "writeFile", "appendFile" -> {
                    val data = Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                    val append = operation == "appendFile"
                    require(data.size <= limit && (!append || file.length() + data.size <= limit)) { "File too large" }
                    val mode = if (append) StandardOpenOption.APPEND else StandardOpenOption.TRUNCATE_EXISTING
                    Files.write(path, data, StandardOpenOption.CREATE, StandardOpenOption.WRITE, mode, LinkOption.NOFOLLOW_LINKS)
                    JsonNull
                }
                "readdir" -> {
                    val entries = checkNotNull(file.list()) { "ENOTDIR" }.sorted()
                    val types = args[2].jsonPrimitive.boolean
                    JsonArray(entries.map { name ->
                        if (types) {
                            val child = path.resolve(name)
                            buildJsonObject {
                                put("name", name)
                                put("parentPath", "/" + root.relativize(path))
                                put("directory", Files.isDirectory(child, LinkOption.NOFOLLOW_LINKS))
                                put("link", Files.isSymbolicLink(child))
                            }
                        } else {
                            JsonPrimitive(name)
                        }
                    })
                }
                "stat", "access" -> {
                    if (operation == "access") {
                        val mode = args[2].jsonPrimitive.int
                        require(mode in 0..7) { "EINVAL" }
                        if (mode and 4 != 0) check(file.canRead()) { "EACCES" }
                        if (mode and 2 != 0) check(writable && file.canWrite()) { "EACCES" }
                        if (mode and 1 != 0) check(file.canExecute()) { "EACCES" }
                    }
                    buildJsonObject {
                        put("directory", file.isDirectory)
                        put("size", file.length())
                        put("mtimeMs", file.lastModified())
                        val view = Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                        val attributes = view.readAttributes()
                        put("atimeMs", attributes.lastAccessTime().toMillis())
                        put("birthtimeMs", attributes.creationTime().toMillis())
                    }
                }
                "realpath" -> JsonPrimitive("/" + root.relativize(path))
                "utimes" -> {
                    val accessed = FileTime.fromMillis(args[2].jsonPrimitive.content.toLong())
                    val modified = FileTime.fromMillis(args[3].jsonPrimitive.content.toLong())
                    val view = Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    view.setTimes(modified, accessed, null)
                    JsonNull
                }
                "mkdtemp" -> {
                    val created = Files.createTempDirectory(path.parent, file.name)
                    JsonPrimitive("/" + root.relativize(created))
                }
                "copyFile", "rename" -> {
                    val target = resolve(args[2].jsonPrimitive.content).toPath()
                    require(target != root && target != path) { "EINVAL" }
                    if (operation == "rename") {
                        Files.move(path, target, StandardCopyOption.REPLACE_EXISTING)
                    } else {
                        require(file.isFile && file.length() <= limit) { "EFBIG" }
                        val flags = args[3].jsonPrimitive.int
                        require(flags and 4 == 0) { "ENOTSUP" }
                        if (flags and 1 != 0) Files.copy(path, target, LinkOption.NOFOLLOW_LINKS)
                        else Files.copy(path, target, LinkOption.NOFOLLOW_LINKS, StandardCopyOption.REPLACE_EXISTING)
                    }
                    JsonNull
                }
                "truncate" -> {
                    val length = args[2].jsonPrimitive.int
                    require(length in 0..limit && file.isFile) { "EINVAL" }
                    RandomAccessFile(file, "rw").use { it.setLength(length.toLong()) }
                    JsonNull
                }
                "rmdir", "rm" -> {
                    if (operation == "rmdir") {
                        check(file.isDirectory) { "ENOTDIR" }
                        Files.delete(path)
                    } else if (file.isDirectory) {
                        check(args[2].jsonPrimitive.boolean) { "ERR_FS_EISDIR" }
                        // 先检查整棵树再删除。Files.walk 默认不跟随符号链接。
                        val paths = Files.walk(path).use { stream ->
                            stream.iterator().asSequence().take(10_001).toList()
                        }
                        require(paths.size <= 10_000) { "E2BIG" }
                        require(paths.none(Files::isSymbolicLink)) { "EACCES" }
                        paths.asReversed().forEach(Files::delete)
                    } else {
                        Files.delete(path)
                    }
                    JsonNull
                }
                "mkdir" -> {
                    if (args[2].jsonPrimitive.content == "true") Files.createDirectories(path)
                    else Files.createDirectory(path)
                    JsonNull
                }
                "unlink" -> {
                    require(file.isFile) { "Not a regular file" }
                    Files.delete(path)
                    JsonNull
                }
                else -> error("Unsupported file operation")
            }
        } catch (error: IOException) {
            throw fileError(error)
        }
    }

    private fun fileError(error: IOException): IllegalStateException {
        val code = when (error) {
            is NoSuchFileException -> "ENOENT"
            is FileAlreadyExistsException -> "EEXIST"
            is DirectoryNotEmptyException -> "ENOTEMPTY"
            else -> "EIO"
        }
        return IllegalStateException(code, error)
    }

    private data class OpenFile(val channel: FileChannel, val append: Boolean)

    /** 文件编号仅对当前会话有效，宿主操作与普通路径操作共享同一把锁。 */
    inner class Handles : AutoCloseable {
        private val files = mutableMapOf<Int, OpenFile>()
        private var nextId = 3
        private var closed = false

        private fun open(name: String, flags: String): JsonPrimitive {
            val file = resolve(name)
            require(flags in setOf("r", "r+", "w", "w+", "wx", "wx+", "a", "a+", "ax", "ax+")) { "EINVAL" }
            if (flags != "r" && !writable) throw SecurityException("EACCES")
            require(!file.isDirectory) { "EISDIR" }
            require(!file.exists() || file.isFile) { "EINVAL" }
            val options = mutableSetOf<OpenOption>(LinkOption.NOFOLLOW_LINKS)
            if (flags.startsWith('r') || '+' in flags) options.add(StandardOpenOption.READ)
            if (flags != "r") options.add(StandardOpenOption.WRITE)
            if (!flags.startsWith('r')) {
                options.add(if ('x' in flags) StandardOpenOption.CREATE_NEW else StandardOpenOption.CREATE)
            }
            if (flags.startsWith('w')) options.add(StandardOpenOption.TRUNCATE_EXISTING)
            return synchronized(files) {
                check(!closed) { "EBADF" }
                check(files.size < 32) { "EMFILE" }
                val id = nextId++
                files[id] = OpenFile(FileChannel.open(file.toPath(), options), flags.startsWith('a'))
                JsonPrimitive(id)
            }
        }

        suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
            lock.withLock {
                try {
                    val method = args[0].jsonPrimitive.content
                    if (method == "open") return@withLock open(args[1].jsonPrimitive.content, args[2].jsonPrimitive.content)
                    val id = args[1].jsonPrimitive.int
                    val handle = synchronized(files) {
                        if (method == "close") files.remove(id) else files[id]
                    } ?: error("EBADF")
                    val channel = handle.channel
                    when (method) {
                        "close" -> channel.close()
                        "stat" -> return@withLock buildJsonObject {
                            put("size", channel.size())
                            put("directory", false)
                        }
                        "sync", "datasync" -> channel.force(method == "sync")
                        "truncate" -> {
                            val size = args[2].jsonPrimitive.int
                            require(size in 0..limit) { "EINVAL" }
                            if (size > channel.size()) channel.write(ByteBuffer.wrap(byteArrayOf(0)), size - 1L)
                            else channel.truncate(size.toLong())
                        }
                        "read" -> {
                            val length = args[2].jsonPrimitive.int
                            val position = args[3].jsonPrimitive.int
                            require(length in 0..limit && position >= -1 && channel.size() <= limit) { "EFBIG" }
                            val data = ByteBuffer.allocate(length)
                            if (position == -1) channel.read(data) else channel.read(data, position.toLong())
                            return@withLock JsonPrimitive(Base64.encodeToString(data.array(), 0, data.position(), Base64.NO_WRAP))
                        }
                        "write" -> {
                            val data = ByteBuffer.wrap(Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT))
                            val position = args[3].jsonPrimitive.int
                            require(position >= -1) { "EINVAL" }
                            if (handle.append) channel.position(channel.size())
                            val sequential = handle.append || position == -1
                            val start = if (sequential) channel.position() else position.toLong()
                            require(start + data.remaining() <= limit) { "EFBIG" }
                            val size = if (sequential) channel.write(data) else channel.write(data, start)
                            return@withLock JsonPrimitive(size)
                        }
                        else -> error("ENOTSUP")
                    }
                    JsonNull
                } catch (error: IOException) {
                    throw fileError(error)
                } catch (_: NonReadableChannelException) {
                    error("EBADF")
                } catch (_: NonWritableChannelException) {
                    error("EBADF")
                }
            }
        }

        override fun close() {
            val active = synchronized(files) {
                closed = true
                files.values.toList().also { files.clear() }
            }
            for (handle in active) {
                try {
                    handle.channel.close()
                } catch (_: IOException) {
                    // 继续释放同一会话中的其他句柄。
                }
            }
        }
    }
}
