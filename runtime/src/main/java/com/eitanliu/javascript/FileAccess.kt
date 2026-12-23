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
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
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
        if (operation !in setOf("readFile", "readdir", "stat", "access")) {
            check(writable && path != root) { "Read-only directory" }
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
                "readdir" -> JsonArray(checkNotNull(file.list()) { "Not a directory" }.sorted().map { JsonPrimitive(it) })
                "stat", "access" -> {
                    check(file.exists()) { "ENOENT" }
                    buildJsonObject {
                        put("directory", file.isDirectory)
                        put("size", file.length())
                        put("mtimeMs", file.lastModified())
                    }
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
            throw IllegalStateException("File operation failed: $operation", error)
        }
    }
}
