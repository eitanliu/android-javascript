package com.eitanliu.javascript

import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructStat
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
import java.nio.file.AccessDeniedException
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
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

    private fun checkMode(mode: Int) {
        check(writable && changeMode && mode and OsConstants.S_IRWXU == mode) { "EACCES" }
    }

    private fun chmod(path: Path, mode: Int) {
        checkMode(mode)
        require(!Files.isSymbolicLink(path)) { "ENOTSUP" }
        Files.setPosixFilePermissions(path, ownerPermissions(mode))
    }

    private fun owner(args: JsonArray): Pair<Int, Int> {
        check(writable && changeOwner) { "EACCES" }
        val uid = args[2].jsonPrimitive.long
        val gid = args[3].jsonPrimitive.long
        check(uid == -1L || uid == Os.geteuid().toLong()) { "EACCES" }
        check(gid == -1L || gid == Os.getegid().toLong()) { "EACCES" }
        return uid.toInt() to gid.toInt()
    }

    private fun chown(path: Path, args: JsonArray, link: Boolean = false) {
        val (uid, gid) = owner(args)
        if (link) Os.lchown(path.toString(), uid, gid)
        else Os.chown(path.toString(), uid, gid)
    }

    private fun attributes(path: Path) =
        Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)

    private fun times(path: Path, args: JsonArray) {
        check(writable) { "EACCES" }
        val accessed = FileTime.fromMillis(args[2].jsonPrimitive.content.toLong())
        val modified = FileTime.fromMillis(args[3].jsonPrimitive.content.toLong())
        if (Files.isSymbolicLink(path)) {
            check(links && args[0].jsonPrimitive.content == "lutimes") { "EACCES" }
            RuntimePlatform.descriptor(path).use { file ->
                RuntimePlatform.updateTimes(file, accessed.toMillis(), modified.toMillis(), link = true)
            }
        } else {
            attributes(path).setTimes(modified, accessed, null)
        }
    }

    private fun stat(stat: StructStat, birthtime: Long, identity: Boolean) = buildJsonObject {
        put("mode", stat.st_mode)
        put("size", stat.st_size)
        put("dev", stat.st_dev.toString())
        put("rdev", stat.st_rdev.toString())
        put("ino", stat.st_ino.toString())
        put("nlink", stat.st_nlink)
        put("blksize", stat.st_blksize)
        put("blocks", stat.st_blocks)
        if (identity && stat.st_uid == Os.geteuid()) {
            put("uid", stat.st_uid)
            // Android 缓存目录可使用独立的应用缓存组，不能用进程有效组替代文件组。
            put("gid", stat.st_gid)
        }
        put("birthtimeMs", birthtime)
        if (Build.VERSION.SDK_INT >= 27) {
            // 秒与纳秒分开传输，避免纳秒时间戳在 JSON 数字中丢失精度。
            put("atimeSec", stat.st_atim.tv_sec)
            put("atimeNsec", stat.st_atim.tv_nsec)
            put("mtimeSec", stat.st_mtim.tv_sec)
            put("mtimeNsec", stat.st_mtim.tv_nsec)
            put("ctimeSec", stat.st_ctim.tv_sec)
            put("ctimeNsec", stat.st_ctim.tv_nsec)
        } else {
            put("atimeMs", stat.st_atime * 1000)
            put("mtimeMs", stat.st_mtime * 1000)
            put("ctimeMs", stat.st_ctime * 1000)
        }
    }

    private fun statfs(path: Path) = buildJsonObject {
        val stats = RuntimePlatform.descriptor(path).use { file ->
            put("type", RuntimePlatform.filesystemType(file))
            Os.fstatvfs(file.fileDescriptor)
        }
        put("bsize", stats.f_bsize.toString())
        put("frsize", stats.f_frsize.toString())
        put("blocks", stats.f_blocks.toString())
        put("bfree", stats.f_bfree.toString())
        put("bavail", stats.f_bavail.toString())
        put("files", stats.f_files.toString())
        put("ffree", stats.f_ffree.toString())
    }

    suspend fun perform(args: JsonArray) = perform(args, identity = false)

    /** 仅在会话获得身份权限时返回宿主应用所有文件的归属。 */
    suspend fun perform(args: JsonArray, identity: Boolean): JsonElement = withContext(Dispatchers.IO) {
        // 同一授权对象下的文件检查和操作串行，避免并发追加绕过单文件大小限制。
        lock.withLock {
            performLocked(args, identity)
        }
    }

    private fun performLocked(args: JsonArray, identity: Boolean): JsonElement {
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
                                put("mode", Os.lstat(child.toString()).st_mode)
                            }
                        } else {
                            JsonPrimitive(name)
                        }
                    })
                }
                "stat", "lstat" -> stat(
                    Os.lstat(path.toString()),
                    attributes(path).readAttributes().creationTime().toMillis(),
                    identity,
                )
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
        val allowed = OsConstants.O_ACCMODE or OsConstants.O_SYNC or OsConstants.O_APPEND or OsConstants.O_CREAT or
            OsConstants.O_TRUNC or OsConstants.O_EXCL or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK
        require(flags and allowed == flags && flags and OsConstants.O_ACCMODE != OsConstants.O_ACCMODE) { "EINVAL" }
        val write = flags and OsConstants.O_ACCMODE != OsConstants.O_RDONLY
        val modifies = flags and (OsConstants.O_CREAT or OsConstants.O_TRUNC or OsConstants.O_APPEND) != 0
        if ((write || modifies) && !writable) throw SecurityException("EACCES")
        require(write || flags and OsConstants.O_TRUNC == 0) { "EINVAL" }
        return flags or OsConstants.O_NOFOLLOW
    }

    /** 会话编号只映射到本会话已打开的文件。改名或删除不会把操作转移到同名新文件。 */
    inner class Handles(private val identity: Boolean = false) : AutoCloseable {
        private val files = mutableMapOf<Int, OpenFile>()
        private var nextId = 3
        private var closed = false

        private fun open(name: String, value: JsonPrimitive, mode: JsonElement?): JsonPrimitive {
            val file = resolve(name)
            val flags = openFlags(value)
            require(!file.isDirectory) { "EISDIR" }
            require(!file.exists() || file.isFile) { "EINVAL" }
            val permissions = (mode?.jsonPrimitive?.int ?: (OsConstants.S_IRUSR or OsConstants.S_IWUSR)) and OsConstants.S_IRWXU
            return synchronized(files) {
                check(!closed) { "EBADF" }
                check(files.size < 32) { "EMFILE" }
                val descriptor = Os.open(file.path, flags, permissions)
                try {
                    require(OsConstants.S_ISREG(Os.fstat(descriptor).st_mode)) { "EINVAL" }
                    val birthtime = attributes(file.toPath()).readAttributes().creationTime().toMillis()
                    val id = nextId++
                    files[id] = OpenFile(ParcelFileDescriptor.dup(descriptor), flags and OsConstants.O_APPEND != 0, birthtime)
                    JsonPrimitive(id)
                } finally {
                    Os.close(descriptor)
                }
            }
        }

        suspend fun perform(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
            lock.withLock {
                try {
                    val method = args[0].jsonPrimitive.content
                    if (method == "open") {
                        return@withLock open(args[1].jsonPrimitive.content, args[2].jsonPrimitive, args.getOrNull(3))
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
                            checkMode(mode)
                            Os.fchmod(fd, mode)
                        }
                        "chown" -> {
                            val (uid, gid) = owner(args)
                            Os.fchown(fd, uid, gid)
                        }
                        "utimes" -> {
                            check(writable) { "EACCES" }
                            handle.duplicate().use { file ->
                                RuntimePlatform.updateTimes(file, args[2].jsonPrimitive.long, args[3].jsonPrimitive.long)
                            }
                        }
                        "stat" -> return@withLock stat(Os.fstat(fd), handle.birthtime, identity)
                        "sync" -> Os.fsync(fd)
                        "datasync" -> Os.fdatasync(fd)
                        "truncate" -> {
                            val size = args[2].jsonPrimitive.int
                            require(size in 0..limit) { "EINVAL" }
                            Os.ftruncate(fd, size.toLong())
                        }
                        "read" -> {
                            val length = args[2].jsonPrimitive.int
                            val position = args[3].jsonPrimitive.long
                            require(length in 0..limit && position >= -1 && Os.fstat(fd).st_size <= limit) { "EFBIG" }
                            val data = ByteArray(length)
                            val count = if (position == -1L) Os.read(fd, data, 0, length)
                            else Os.pread(fd, data, 0, length, position)
                            return@withLock JsonPrimitive(Base64.encodeToString(data, 0, count, Base64.NO_WRAP))
                        }
                        "write" -> {
                            val data = Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                            val position = args[3].jsonPrimitive.long
                            require(position in -1L..limit.toLong()) { "EFBIG" }
                            val start = when {
                                handle.append -> Os.fstat(fd).st_size
                                position == -1L -> Os.lseek(fd, 0, OsConstants.SEEK_CUR)
                                else -> position
                            }
                            require(start + data.size <= limit) { "EFBIG" }
                            val size = if (handle.append || position == -1L) Os.write(fd, data, 0, data.size)
                            else Os.pwrite(fd, data, 0, data.size, start)
                            return@withLock JsonPrimitive(size)
                        }
                        else -> error("ENOTSUP")
                    }
                    JsonNull
                } catch (error: IOException) {
                    throw fileError(error)
                } catch (failure: ErrnoException) {
                    error(OsConstants.errnoName(failure.errno) ?: "EIO")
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
                    handle.close()
                } catch (_: IOException) {
                    // 继续释放同一会话中的其他句柄。
                }
            }
        }
    }
}
