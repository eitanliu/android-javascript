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
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption

/** 仅授权宿主独占的应用私有目录。写入和删除需要单独开启。 */
class FileAccess(directory: File, private val writable: Boolean = false) {
    private val root = directory.canonicalFile.toPath()
    private val lock = Mutex()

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
        val limit = 1024 * 1024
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
                    }
                }
                "realpath" -> JsonPrimitive("/" + root.relativize(path))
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
            val code = when (error) {
                is NoSuchFileException -> "ENOENT"
                is FileAlreadyExistsException -> "EEXIST"
                is DirectoryNotEmptyException -> "ENOTEMPTY"
                else -> "EIO"
            }
            throw IllegalStateException(code, error)
        }
    }
}
