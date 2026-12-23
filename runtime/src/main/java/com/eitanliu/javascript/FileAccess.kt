package com.eitanliu.javascript

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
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
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.channels.NonReadableChannelException
import java.nio.channels.NonWritableChannelException
import java.nio.file.AccessDeniedException
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.OpenOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.FileTime
import java.nio.file.attribute.PosixFilePermission
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom

/**
 * 仅授权宿主独占的应用私有目录。写入和删除需要开启 writable。
 * links 允许管理目录内的硬链接与安全相对链接，读写始终不跟随符号链接。
 * changeMode 允许修改所有者权限，不能授予组或其他用户权限。
 * changeOwner 只允许保留现有归属或恢复到应用自身的有效用户和组。
 */
class FileAccess(
    directory: File,
    private val writable: Boolean = false,
    private val links: Boolean = false,
    private val changeMode: Boolean = false,
    private val changeOwner: Boolean = false,
) {
    private val root = directory.canonicalFile.toPath()
    private val lock = Mutex()
    private val limit = 1024 * 1024
    private val opened = mutableSetOf<OpenFile>()
    private val random = SecureRandom()

    init {
        require(directory.isDirectory && root.parent != null)
    }

    fun watches() = FileWatches(lock) { name -> resolve(name).toPath() }

    private fun resolve(name: String, allowLastLink: Boolean = false): File {
        require(name.isNotEmpty() && '\u0000' !in name)
        var current = root
        val parts = name.split('/').filterNot { it.isEmpty() || it == "." }
        for ((index, part) in parts.withIndex()) {
            require(part != "..") { "Outside authorized directory" }
            current = current.resolve(part)
            if (!links || !allowLastLink || index < parts.lastIndex) {
                require(!Files.isSymbolicLink(current)) { "Symbolic links are not allowed" }
            }
        }
        return current.toFile()
    }

    private fun relativeTarget(target: String): Path {
        val path = Paths.get(target)
        require(target.isNotEmpty() && !path.isAbsolute && ".." !in target.split('/')) { "EACCES" }
        return path
    }

    private fun ownerPermissions(mode: Int) = buildSet {
        if (mode and OsConstants.S_IRUSR != 0) add(PosixFilePermission.OWNER_READ)
        if (mode and OsConstants.S_IWUSR != 0) add(PosixFilePermission.OWNER_WRITE)
        if (mode and OsConstants.S_IXUSR != 0) add(PosixFilePermission.OWNER_EXECUTE)
    }

    private fun creationMode(value: JsonElement?, directory: Boolean = false): FileAttribute<Set<PosixFilePermission>> {
        val default = if (directory) OsConstants.S_IRWXU else OsConstants.S_IRUSR or OsConstants.S_IWUSR
        return PosixFilePermissions.asFileAttribute(ownerPermissions(value?.jsonPrimitive?.int ?: default))
    }

    private fun chmod(path: Path, mode: Int) {
        check(writable && changeMode && mode and OsConstants.S_IRWXU == mode) { "EACCES" }
        require(!Files.isSymbolicLink(path)) { "ENOTSUP" }
        Files.setPosixFilePermissions(path, ownerPermissions(mode))
    }

    private fun chown(path: Path, args: JsonArray, link: Boolean = false) {
        check(writable && changeOwner) { "EACCES" }
        val uid = args[2].jsonPrimitive.long
        val gid = args[3].jsonPrimitive.long
        check(uid == -1L || uid == Os.geteuid().toLong()) { "EACCES" }
        check(gid == -1L || gid == Os.getegid().toLong()) { "EACCES" }
        try {
            if (link) Os.lchown(path.toString(), uid.toInt(), gid.toInt())
            else Os.chown(path.toString(), uid.toInt(), gid.toInt())
        } catch (failure: ErrnoException) {
            error(OsConstants.errnoName(failure.errno) ?: "EIO")
        }
    }

    private fun attributes(path: Path) =
        Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)

    private fun times(path: Path, args: JsonArray) {
        check(writable) { "EACCES" }
        require(!Files.isSymbolicLink(path)) { "ENOTSUP" }
        val accessed = FileTime.fromMillis(args[2].jsonPrimitive.content.toLong())
        val modified = FileTime.fromMillis(args[3].jsonPrimitive.content.toLong())
        attributes(path).setTimes(modified, accessed, null)
    }

    private fun stat(path: Path) = buildJsonObject {
        val attributes = attributes(path).readAttributes()
        val details = Os.lstat(path.toString())
        put("directory", attributes.isDirectory)
        put("link", attributes.isSymbolicLink)
        put("mode", details.st_mode)
        put("ino", details.st_ino)
        put("nlink", details.st_nlink)
        put("size", attributes.size())
        put("mtimeMs", attributes.lastModifiedTime().toMillis())
        put("ctimeMs", details.st_ctime * 1000)
        put("atimeMs", attributes.lastAccessTime().toMillis())
        put("birthtimeMs", attributes.creationTime().toMillis())
    }

    private fun statfs(path: Path) = buildJsonObject {
        val stats = Os.statvfs(path.toString())
        // statvfs 不提供文件系统类型。仅识别系统报告的类型，不能用挂载 ID 代替。
        val type = runCatching { Files.getFileStore(path).type() }.getOrNull()
        put("type", when (type) {
            "ext2", "ext3", "ext4" -> 0xef53
            "f2fs" -> 0xf2f52010L
            "tmpfs" -> 0x01021994
            "fuse" -> 0x65735546
            else -> 0L
        })
        put("bsize", stats.f_bsize.toString())
        put("frsize", stats.f_frsize.toString())
        put("blocks", stats.f_blocks.toString())
        put("bfree", stats.f_bfree.toString())
        put("bavail", stats.f_bavail.toString())
        put("files", stats.f_files.toString())
        put("ffree", stats.f_ffree.toString())
    }

    suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        // 同一授权对象下的文件检查和操作串行，避免并发追加绕过单文件大小限制。
        lock.withLock {
            performLocked(args)
        }
    }

    private fun performLocked(args: JsonArray): JsonElement {
        val operation = args[0].jsonPrimitive.content
        val requested = args[1].jsonPrimitive.content
        val file = resolve(
            requested,
            operation in setOf("lstat", "readlink", "lchmod", "lchown", "lutimes", "unlink"),
        )
        val path = file.toPath()
        val childTemp = operation == "mkdtemp" && requested.endsWith('/')
        if (operation == "mkdir" && path == root && args[2].jsonPrimitive.boolean) return JsonNull
        if (operation in setOf("link", "symlink", "readlink")) check(links) { "EACCES" }
        if (operation !in setOf("readFile", "readdir", "stat", "lstat", "statfs", "access", "realpath", "readlink")) {
            check(writable && (path != root || childTemp)) { "Read-only directory" }
        }
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS) &&
            operation !in setOf("writeFile", "appendFile", "mkdir", "mkdtemp", "symlink")
        ) {
            if (operation == "rm" && args[3].jsonPrimitive.boolean) return JsonNull
            error("ENOENT")
        }
        return try {
            when (operation) {
                "readFile" -> {
                    require(!file.isDirectory) { "EISDIR" }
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
                    val flags = setOf(StandardOpenOption.CREATE, StandardOpenOption.WRITE, mode, LinkOption.NOFOLLOW_LINKS)
                    FileChannel.open(path, flags, creationMode(args.getOrNull(3))).use { channel ->
                        val buffer = ByteBuffer.wrap(data)
                        while (buffer.hasRemaining()) channel.write(buffer)
                    }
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
                "stat", "lstat" -> stat(path)
                "statfs" -> statfs(path)
                "access" -> {
                    val mode = args[2].jsonPrimitive.int
                    require(mode in 0..7) { "EINVAL" }
                    if (mode and 4 != 0) check(file.canRead()) { "EACCES" }
                    if (mode and 2 != 0) check(writable && file.canWrite()) { "EACCES" }
                    if (mode and 1 != 0) check(file.canExecute()) { "EACCES" }
                    JsonNull
                }
                "link" -> {
                    val target = resolve(args[2].jsonPrimitive.content).toPath()
                    require(target != root && file.isFile && file.length() <= limit) { "EACCES" }
                    Files.createLink(target, path)
                    JsonNull
                }
                "symlink" -> {
                    Files.createSymbolicLink(path, relativeTarget(args[2].jsonPrimitive.content))
                    JsonNull
                }
                "readlink" -> {
                    require(Files.isSymbolicLink(path)) { "EINVAL" }
                    JsonPrimitive(relativeTarget(Files.readSymbolicLink(path).toString()).toString())
                }
                "chmod", "lchmod" -> {
                    chmod(path, args[2].jsonPrimitive.int)
                    JsonNull
                }
                "chown", "lchown" -> {
                    chown(path, args, link = operation == "lchown")
                    JsonNull
                }
                "realpath" -> JsonPrimitive("/" + root.relativize(path))
                "utimes", "lutimes" -> {
                    times(path, args)
                    JsonNull
                }
                "mkdtemp" -> {
                    val created = if (childTemp) createTemp(path, "") else createTemp(path.parent, file.name)
                    JsonPrimitive("/" + root.relativize(created))
                }
                "copyFile", "rename" -> {
                    val target = resolve(args[2].jsonPrimitive.content).toPath()
                    require(target != root && target != path) { "EINVAL" }
                    if (operation == "rename") {
                        Files.move(path, target, StandardCopyOption.REPLACE_EXISTING)
                        synchronized(opened) {
                            for (handle in opened) {
                                if (handle.path.startsWith(path)) handle.path = target.resolve(path.relativize(handle.path))
                            }
                        }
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
                    val mode = creationMode(args.getOrNull(3), directory = true)
                    if (args[2].jsonPrimitive.boolean) {
                        var first = path
                        while (first.parent != root && !Files.exists(first.parent, LinkOption.NOFOLLOW_LINKS)) first = first.parent
                        val existing = Files.exists(first, LinkOption.NOFOLLOW_LINKS)
                        Files.createDirectories(path, mode)
                        if (existing) JsonNull else JsonPrimitive("/" + root.relativize(first))
                    } else {
                        Files.createDirectory(path, mode)
                        JsonNull
                    }
                }
                "unlink" -> {
                    require(Files.isSymbolicLink(path) || file.isFile) { "Not a regular file" }
                    Files.delete(path)
                    JsonNull
                }
                else -> error("Unsupported file operation")
            }
        } catch (error: IOException) {
            throw fileError(error)
        } catch (error: ErrnoException) {
            error(OsConstants.errnoName(error.errno) ?: "EIO")
        }
    }

    private fun createTemp(parent: Path, prefix: String): Path {
        val characters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        repeat(32) {
            val suffix = buildString {
                repeat(6) { append(characters[random.nextInt(characters.length)]) }
            }
            try {
                return Files.createDirectory(parent.resolve(prefix + suffix), creationMode(null, directory = true))
            } catch (_: FileAlreadyExistsException) {
                // 仅在原子创建遇到重名时重试。
            }
        }
        error("EEXIST")
    }

    private fun fileError(error: IOException): IllegalStateException {
        val code = when (error) {
            is AccessDeniedException -> "EACCES"
            is NoSuchFileException -> "ENOENT"
            is FileAlreadyExistsException -> "EEXIST"
            is DirectoryNotEmptyException -> "ENOTEMPTY"
            else -> "EIO"
        }
        return IllegalStateException(code, error)
    }

    private class OpenFile(val channel: FileChannel, val append: Boolean, var path: Path, val key: Any?)

    // FileChannel 没有公开原始描述符。按路径更新元数据前核对文件身份，防止重建同名文件后改错对象。
    private fun currentPath(handle: OpenFile): Path {
        val path = resolve(root.relativize(handle.path).toString()).toPath()
        check(handle.key != null && Files.exists(path) && attributes(path).readAttributes().fileKey() == handle.key) { "ESTALE" }
        return path
    }

    private fun release(handle: OpenFile) {
        synchronized(opened) { opened.remove(handle) }
        handle.channel.close()
    }

    /** 文件编号仅对当前会话有效，宿主操作与普通路径操作共享同一把锁。 */
    inner class Handles : AutoCloseable {
        private val files = mutableMapOf<Int, OpenFile>()
        private var nextId = 3
        private var closed = false

        private fun open(name: String, flags: String, mode: JsonElement?): JsonPrimitive {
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
                val path = file.toPath()
                val channel = FileChannel.open(path, options, creationMode(mode))
                try {
                    val handle = OpenFile(channel, flags.startsWith('a'), path, attributes(path).readAttributes().fileKey())
                    files[id] = handle
                    synchronized(opened) { opened.add(handle) }
                } catch (failure: Exception) {
                    channel.close()
                    throw failure
                }
                JsonPrimitive(id)
            }
        }

        suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
            lock.withLock {
                try {
                    val method = args[0].jsonPrimitive.content
                    if (method == "open") {
                        return@withLock open(args[1].jsonPrimitive.content, args[2].jsonPrimitive.content, args.getOrNull(3))
                    }
                    val id = args[1].jsonPrimitive.int
                    val handle = synchronized(files) {
                        if (method == "close") files.remove(id) else files[id]
                    } ?: error("EBADF")
                    val channel = handle.channel
                    when (method) {
                        "close" -> release(handle)
                        "chmod" -> chmod(currentPath(handle), args[2].jsonPrimitive.int)
                        "chown" -> chown(currentPath(handle), args)
                        "utimes" -> times(currentPath(handle), args)
                        "stat" -> {
                            val path = runCatching { currentPath(handle) }.getOrNull()
                            if (path != null) return@withLock stat(path)
                            return@withLock buildJsonObject {
                                put("size", channel.size())
                                put("directory", false)
                            }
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
                    release(handle)
                } catch (_: IOException) {
                    // 继续释放同一会话中的其他句柄。
                }
            }
        }
    }
}
