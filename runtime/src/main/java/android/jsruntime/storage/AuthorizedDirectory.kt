package android.jsruntime.storage

import android.jsruntime.platform.RuntimePlatform
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.attribute.FileTime
import java.security.SecureRandom

/** 路径和文件句柄共用同一授权根，链接解析始终以该根为界。 */
class AuthorizedDirectory(
    directory: File,
    val writable: Boolean,
    val links: Boolean,
    private val changeMode: Boolean,
    private val changeOwner: Boolean,
) {
    val root = directory.canonicalFile.toPath()
    private val random = SecureRandom()

    init {
        require(directory.isDirectory && root.parent != null)
    }

    fun resolve(name: String, allowLastLink: Boolean = false): File {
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

    fun targetPath(link: Path, target: String): Path {
        require(target.isNotEmpty() && '\u0000' !in target) { "EINVAL" }
        val path = Paths.get(target)
        val base = if (path.isAbsolute) root else link.parent
        val physical = base.resolve(target.trimStart('/'))
        require(physical.normalize().startsWith(root)) { "EACCES" }
        return if (path.isAbsolute) physical else path
    }

    fun readTarget(link: Path): Path {
        val target = Files.readSymbolicLink(link)
        require(link.parent.resolve(target).normalize().startsWith(root)) { "EACCES" }
        if (!target.isAbsolute) return target
        require(target.startsWith(root)) { "EACCES" }
        return Paths.get("/").resolve(root.relativize(target))
    }

    fun checkMode() {
        check(writable && changeMode) { "EACCES" }
    }

    fun chmod(path: Path, mode: Int) {
        checkMode()
        require(!Files.isSymbolicLink(path)) { "ENOTSUP" }
        Os.chmod(path.toString(), mode)
    }

    fun owner(args: JsonArray): Pair<Int, Int> {
        check(writable && changeOwner) { "EACCES" }
        val uid = args[2].jsonPrimitive.long
        val gid = args[3].jsonPrimitive.long
        require(uid in -1L..0xffffffffL && gid in -1L..0xffffffffL) { "ERR_OUT_OF_RANGE" }
        return uid.toInt() to gid.toInt()
    }

    fun chown(path: Path, args: JsonArray, link: Boolean = false) {
        val (uid, gid) = owner(args)
        if (link) Os.lchown(path.toString(), uid, gid)
        else Os.chown(path.toString(), uid, gid)
    }

    fun times(path: Path, args: JsonArray) {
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

    fun createTemp(parent: Path, prefix: String): Path {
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
}
