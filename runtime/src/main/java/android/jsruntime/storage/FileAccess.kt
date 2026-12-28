package android.jsruntime.storage

import android.jsruntime.platform.RuntimePlatform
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
import kotlinx.serialization.json.jsonArray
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
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger

private val sqliteImages = Mutex()

private fun imageVersion(bytes: ByteArray) =
    Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes), Base64.NO_WRAP)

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
    private val links: Boolean = false,
    private val changeMode: Boolean = false,
    private val changeOwner: Boolean = false,
    exposeRealPaths: Boolean = false,
) : NodeDirectory {
    private val root = directory.canonicalFile.toPath()
    val exposedRoot = if (exposeRealPaths) root.toString() else null
    private val lock = Mutex()
    private val random = SecureRandom()

    init {
        require(directory.isDirectory && root.parent != null)
    }

    fun watches() = FileWatches(lock) { name -> resolve(name).toPath() }

    /**
     * SQLite WASM 在授权目录读入主文件，在交付脚本结果前提交完整的一致性快照。
     * 同进程提交串行比较原文件内容。外部写入冲突或活动日志不能用过期快照覆盖。
     */
    suspend fun sqliteImage(args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        lock.withLock {
            sqliteImages.withLock {
                val path = resolve(args[1].jsonPrimitive.content).toPath()
                val reading = args.first().jsonPrimitive.content == "open"
                val readOnly = reading && args[2].jsonPrimitive.boolean
                check(path != root && (readOnly || writable)) { "EACCES" }
                if (reading && !readOnly && Files.notExists(path)) Files.createFile(path)
                check(Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) { "SQLITE_CANTOPEN" }
                val bytes = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS).use { it.readBytes() }
                val version = imageVersion(bytes)
                val wal = path.resolveSibling("${path.fileName}-wal")
                val journal = path.resolveSibling("${path.fileName}-journal")
                val hasWal = Files.isRegularFile(wal, LinkOption.NOFOLLOW_LINKS) && Files.size(wal) > 0
                check(!hasWal || readOnly) { "SQLITE_BUSY" }
                check(!Files.isRegularFile(journal, LinkOption.NOFOLLOW_LINKS) || Files.size(journal) == 0L) { "SQLITE_BUSY" }
                if (reading) {
                    buildJsonObject {
                        put("version", version)
                        put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        if (hasWal) {
                            val frames = Files.newInputStream(wal, LinkOption.NOFOLLOW_LINKS).use { it.readBytes() }
                            put("wal", Base64.encodeToString(frames, Base64.NO_WRAP))
                        }
                    }
                } else {
                    check(args.first().jsonPrimitive.content == "save")
                    check(version == args[2].jsonPrimitive.content) { "SQLITE_BUSY_SNAPSHOT" }
                    val image = Base64.decode(args[3].jsonPrimitive.content, Base64.DEFAULT)
                    val mode = PosixFilePermissions.asFileAttribute(Files.getPosixFilePermissions(path))
                    val pending = Files.createTempFile(path.parent, ".sqlite-", ".tmp", mode)
                    try {
                        FileChannel.open(pending, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS).use { channel ->
                            val buffer = ByteBuffer.wrap(image)
                            while (buffer.hasRemaining()) channel.write(buffer)
                            channel.force(true)
                        }
                        Files.move(pending, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
                        JsonPrimitive(imageVersion(image))
                    } finally {
                        Files.deleteIfExists(pending)
                    }
                }
            }
        }
    }

    private fun resolve(name: String, allowLastLink: Boolean = false): File {
        require(name.isNotEmpty() && '\u0000' !in name)
        return resolveFrom(root, name, allowLastLink, mutableSetOf()).toFile()
    }

    private fun resolveFrom(base: Path, name: String, keepLast: Boolean, active: MutableSet<Path>): Path {
        var current = base
        val parts = name.split('/').filterNot { it.isEmpty() || it == "." }
        for ((index, part) in parts.withIndex()) {
            if (part == "..") {
                require(current != root) { "Outside authorized directory" }
                current = current.parent
                continue
            }
            current = current.resolve(part)
            // Files.exists 会把 ENOTDIR 和 ENOENT 都折叠为 false。前者必须停止查找，不能回退到近似文件名。
            val mode = try {
                Os.lstat(current.toString()).st_mode
            } catch (error: ErrnoException) {
                if (error.errno == OsConstants.ENOENT) continue
                throw IllegalStateException(OsConstants.errnoName(error.errno) ?: "EIO", error)
            }
            if (!OsConstants.S_ISLNK(mode)) {
                check(index == parts.lastIndex || OsConstants.S_ISDIR(mode)) { "ENOTDIR" }
                continue
            }
            check(links) { "EACCES" }
            if (keepLast && index == parts.lastIndex) continue
            val link = current
            check(active.add(link)) { "ELOOP" }
            val target = readTarget(link)
            val start = if (target.isAbsolute) root else link.parent
            current = resolveFrom(start, target.toString(), false, active)
            active.remove(link)
        }
        return current
    }

    private fun targetPath(link: Path, target: String): Path {
        require(target.isNotEmpty() && '\u0000' !in target) { "EINVAL" }
        val path = Paths.get(target)
        val base = if (path.isAbsolute) root else link.parent
        val physical = base.resolve(target.trimStart('/'))
        require(physical.normalize().startsWith(root)) { "EACCES" }
        return if (path.isAbsolute) physical else path
    }

    private fun readTarget(link: Path): Path {
        val target = Files.readSymbolicLink(link)
        require(link.parent.resolve(target).normalize().startsWith(root)) { "EACCES" }
        if (!target.isAbsolute) return target
        require(target.startsWith(root)) { "EACCES" }
        return Paths.get("/").resolve(root.relativize(target))
    }

    private fun permissions(mode: Int) = buildSet {
        if (mode and OsConstants.S_IRUSR != 0) add(PosixFilePermission.OWNER_READ)
        if (mode and OsConstants.S_IWUSR != 0) add(PosixFilePermission.OWNER_WRITE)
        if (mode and OsConstants.S_IXUSR != 0) add(PosixFilePermission.OWNER_EXECUTE)
        if (mode and OsConstants.S_IRGRP != 0) add(PosixFilePermission.GROUP_READ)
        if (mode and OsConstants.S_IWGRP != 0) add(PosixFilePermission.GROUP_WRITE)
        if (mode and OsConstants.S_IXGRP != 0) add(PosixFilePermission.GROUP_EXECUTE)
        if (mode and OsConstants.S_IROTH != 0) add(PosixFilePermission.OTHERS_READ)
        if (mode and OsConstants.S_IWOTH != 0) add(PosixFilePermission.OTHERS_WRITE)
        if (mode and OsConstants.S_IXOTH != 0) add(PosixFilePermission.OTHERS_EXECUTE)
    }

    private fun creationMode(value: JsonElement?, directory: Boolean = false): FileAttribute<Set<PosixFilePermission>> {
        val default = if (directory) OsConstants.S_IRWXU else OsConstants.S_IRUSR or OsConstants.S_IWUSR
        return PosixFilePermissions.asFileAttribute(permissions(value?.jsonPrimitive?.int ?: default))
    }

    private fun checkMode() {
        check(writable && changeMode) { "EACCES" }
    }

    private fun chmod(path: Path, mode: Int) {
        checkMode()
        require(!Files.isSymbolicLink(path)) { "ENOTSUP" }
        Os.chmod(path.toString(), mode)
    }

    private fun owner(args: JsonArray): Pair<Int, Int> {
        check(writable && changeOwner) { "EACCES" }
        val uid = args[2].jsonPrimitive.long
        val gid = args[3].jsonPrimitive.long
        require(uid in -1L..0xffffffffL && gid in -1L..0xffffffffL) { "ERR_OUT_OF_RANGE" }
        return uid.toInt() to gid.toInt()
    }

    private fun chown(path: Path, args: JsonArray, link: Boolean = false) {
        val (uid, gid) = owner(args)
        if (link) Os.lchown(path.toString(), uid, gid)
        else Os.chown(path.toString(), uid, gid)
    }

    private fun attributes(path: Path) =
        Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)

    private fun timestamp(value: JsonElement): Instant {
        val parts = value.jsonArray
        return Instant.ofEpochSecond(parts[0].jsonPrimitive.long, parts[1].jsonPrimitive.long)
    }

    private fun times(path: Path, args: JsonArray) {
        check(writable) { "EACCES" }
        val accessed = timestamp(args[2])
        val modified = timestamp(args[3])
        val link = Files.isSymbolicLink(path)
        if (link) check(links && args[0].jsonPrimitive.content == "lutimes") { "EACCES" }
        val updated = RuntimePlatform.descriptor(path).use { file ->
            RuntimePlatform.updateTimes(file, accessed, modified, link)
        }
        if (!updated) {
            check(!link) { "ENOTSUP" }
            attributes(path).setTimes(FileTime.from(modified), FileTime.from(accessed), null)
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
        // 使用同一授权目录的路径操作和句柄操作按顺序完成。
        lock.withLock {
            performLocked(args, identity)
        }
    }

    private fun performLocked(args: JsonArray, identity: Boolean): JsonElement {
        val operation = args[0].jsonPrimitive.content
        val requested = args[1].jsonPrimitive.content
        val file = resolve(
            requested,
            operation in setOf("lstat", "readlink", "lchmod", "lchown", "lutimes", "unlink", "rm", "rmdir", "rename", "symlink", "link"),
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
                    require(file.isFile) { "EINVAL" }
                    val bytes = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS).use { it.readBytes() }
                    JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
                }
                "writeFile", "appendFile" -> {
                    val data = Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                    val append = operation == "appendFile"
                    require(!file.isDirectory) { "EISDIR" }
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
                    val target = resolve(args[2].jsonPrimitive.content, allowLastLink = true).toPath()
                    require(target != root && (Files.isSymbolicLink(path) || file.isFile)) { "EACCES" }
                    Files.createLink(target, path)
                    JsonNull
                }
                "symlink" -> {
                    Files.createSymbolicLink(path, targetPath(path, args[2].jsonPrimitive.content))
                    JsonNull
                }
                "readlink" -> {
                    require(Files.isSymbolicLink(path)) { "EINVAL" }
                    JsonPrimitive(readTarget(path).toString())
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
                    val target = resolve(args[2].jsonPrimitive.content, allowLastLink = operation == "rename").toPath()
                    require(target != root) { "EINVAL" }
                    if (operation == "rename") {
                        Files.move(path, target, StandardCopyOption.REPLACE_EXISTING)
                    } else {
                        require(file.isFile) { if (file.isDirectory) "EISDIR" else "EINVAL" }
                        val flags = args[3].jsonPrimitive.int
                        if (flags and 1 != 0 && Files.exists(target, LinkOption.NOFOLLOW_LINKS)) error("EEXIST")
                        if (path == target) return JsonNull
                        require(flags and 4 == 0) { "ENOTSUP" }
                        if (flags and 1 != 0) Files.copy(path, target, LinkOption.NOFOLLOW_LINKS)
                        else Files.copy(path, target, LinkOption.NOFOLLOW_LINKS, StandardCopyOption.REPLACE_EXISTING)
                    }
                    JsonNull
                }
                "truncate" -> {
                    val length = args[2].jsonPrimitive.long
                    require(!file.isDirectory) { "EISDIR" }
                    require(file.isFile) { "EINVAL" }
                    RandomAccessFile(file, "rw").use { it.setLength(length.coerceAtLeast(0)) }
                    JsonNull
                }
                "rmdir", "rm" -> {
                    if (operation == "rmdir") {
                        check(Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) { "ENOTDIR" }
                        Files.delete(path)
                    } else if (Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) {
                        check(args[2].jsonPrimitive.boolean) { "ERR_FS_EISDIR" }
                        // 先检查整棵树再删除。Files.walk 默认不跟随符号链接。
                        val paths = Files.walk(path).use { stream ->
                            stream.iterator().asSequence().toList()
                        }
                        if (!links) require(paths.none(Files::isSymbolicLink)) { "EACCES" }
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
                    require(!Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) { "EISDIR" }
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
        require(flags and OsConstants.O_ACCMODE != OsConstants.O_ACCMODE) { "EINVAL" }
        val write = flags and OsConstants.O_ACCMODE != OsConstants.O_RDONLY
        val modifies = flags and (OsConstants.O_CREAT or OsConstants.O_TRUNC or OsConstants.O_APPEND) != 0
        if ((write || modifies) && !writable) throw SecurityException("EACCES")
        require(write || flags and OsConstants.O_TRUNC == 0) { "EINVAL" }
        return flags or OsConstants.O_NOFOLLOW
    }

    /** 会话编号只映射到本会话已打开的文件。改名或删除不会把操作转移到同名新文件。 */
    inner class Handles(
        private val identity: Boolean = false,
        private val nextId: AtomicInteger = AtomicInteger(3),
    ) : AutoCloseable {
        private val files = mutableMapOf<Int, OpenFile>()
        private var closed = false

        private fun open(name: String, value: JsonPrimitive, mode: JsonElement?): JsonPrimitive {
            val flags = openFlags(value)
            val noFollow = !value.isString && value.int and OsConstants.O_NOFOLLOW != 0
            val file = resolve(name, noFollow || flags and OsConstants.O_EXCL != 0)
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
                            checkMode()
                            Os.fchmod(fd, mode)
                        }
                        "chown" -> {
                            val (uid, gid) = owner(args)
                            Os.fchown(fd, uid, gid)
                        }
                        "utimes" -> {
                            check(writable) { "EACCES" }
                            handle.duplicate().use { file ->
                                check(RuntimePlatform.updateTimes(file, timestamp(args[2]), timestamp(args[3]))) { "ENOTSUP" }
                            }
                        }
                        "stat" -> return@withLock stat(Os.fstat(fd), handle.birthtime, identity)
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
                            return@withLock JsonPrimitive(Base64.encodeToString(data, 0, count, Base64.NO_WRAP))
                        }
                        "write" -> {
                            val data = Base64.decode(args[2].jsonPrimitive.content, Base64.DEFAULT)
                            val position = args[3].jsonPrimitive.long
                            require(position >= -1) { "EINVAL" }
                            val size = if (handle.append || position == -1L) Os.write(fd, data, 0, data.size)
                            else Os.pwrite(fd, data, 0, data.size, position)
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
