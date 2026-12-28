package android.jsruntime.storage

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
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
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption

/** 调用方持有授权目录锁。解析最终链接的方式取决于操作作用于链接本身还是其目标。 */
fun AuthorizedDirectory.perform(args: JsonArray, identity: Boolean): JsonElement {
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

fun fileError(error: IOException): IllegalStateException {
    val code = when (error) {
        is AccessDeniedException -> "EACCES"
        is NoSuchFileException -> "ENOENT"
        is FileAlreadyExistsException -> "EEXIST"
        is DirectoryNotEmptyException -> "ENOTEMPTY"
        else -> "EIO"
    }
    return IllegalStateException(code, error)
}
