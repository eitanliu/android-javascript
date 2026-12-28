package android.jsruntime.storage

import android.jsruntime.platform.RuntimePlatform
import android.os.Build
import android.system.Os
import android.system.OsConstants
import android.system.StructStat
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.PosixFilePermission
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant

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

fun creationMode(value: JsonElement?, directory: Boolean = false): FileAttribute<Set<PosixFilePermission>> {
    val default = if (directory) OsConstants.S_IRWXU else OsConstants.S_IRUSR or OsConstants.S_IWUSR
    return PosixFilePermissions.asFileAttribute(permissions(value?.jsonPrimitive?.int ?: default))
}

fun attributes(path: Path) =
    Files.getFileAttributeView(path, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)

fun timestamp(value: JsonElement): Instant {
    val parts = value.jsonArray
    return Instant.ofEpochSecond(parts[0].jsonPrimitive.long, parts[1].jsonPrimitive.long)
}

fun stat(stat: StructStat, birthtime: Long, identity: Boolean) = buildJsonObject {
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

fun statfs(path: Path) = buildJsonObject {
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
