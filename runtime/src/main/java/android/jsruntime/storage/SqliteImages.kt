package android.jsruntime.storage

import android.util.Base64
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest

private val sqliteImages = Mutex()

private fun imageVersion(bytes: ByteArray) =
    Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes), Base64.NO_WRAP)

/** 先持有目录锁，再串行检查数据库版本并替换主文件。 */
suspend fun AuthorizedDirectory.sqliteImage(args: JsonArray): JsonElement = sqliteImages.withLock {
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
