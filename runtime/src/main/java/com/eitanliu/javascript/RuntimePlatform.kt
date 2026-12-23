package com.eitanliu.javascript

import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import java.net.Inet4Address
import java.nio.ByteBuffer
import java.nio.file.Path

/** 只读进程统计及文件描述符操作。描述符由调用方在当前调用期间持有。 */
@Keep
object RuntimePlatform {
    init {
        System.loadLibrary("android_jsruntime_platform")
    }

    private external fun nativeUsage(thread: Boolean): LongArray
    private external fun nativeGroups(): IntArray
    private external fun nativePathFlags(): Int
    private external fun nativeType(fd: Int): Long
    private external fun nativeReset(fd: Int)
    private external fun nativeMembership(fd: Int, group: Int, specific: Boolean, join: Boolean): Int
    private external fun nativeTimes(fd: Int, link: Boolean, accessed: Long, modified: Long): Int

    fun usage(thread: Boolean) = nativeUsage(thread).also { check(it.size == 16) }

    fun groups() = (nativeGroups().asList() + Os.getegid()).distinct()

    fun descriptor(path: Path): ParcelFileDescriptor {
        val fd = Os.open(path.toString(), nativePathFlags(), 0)
        return try {
            ParcelFileDescriptor.dup(fd)
        } finally {
            Os.close(fd)
        }
    }

    fun filesystemType(file: ParcelFileDescriptor): Long {
        require(file.fd >= 0)
        return nativeType(file.fd)
    }

    fun resetSocket(file: ParcelFileDescriptor) {
        require(file.fd >= 0)
        nativeReset(file.fd)
    }

    fun membership(file: ParcelFileDescriptor, group: Inet4Address, specific: Boolean, join: Boolean) {
        require(file.fd >= 0 && group.isMulticastAddress)
        val error = nativeMembership(file.fd, ByteBuffer.wrap(group.address).int, specific, join)
        check(error == 0) { OsConstants.errnoName(error) ?: "EIO" }
    }

    fun updateTimes(file: ParcelFileDescriptor, accessed: Long, modified: Long, link: Boolean = false) {
        require(file.fd >= 0)
        val error = nativeTimes(file.fd, link, accessed, modified)
        if (link && (error == OsConstants.EINVAL || error == OsConstants.ENOSYS)) {
            error("ENOTSUP")
        }
        check(error == 0) { OsConstants.errnoName(error) ?: "EIO" }
    }
}
