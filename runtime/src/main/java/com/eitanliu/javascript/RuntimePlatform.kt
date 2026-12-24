package com.eitanliu.javascript

import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import java.net.InetAddress
import java.nio.file.Path

/** 当前应用的进程操作与文件描述符操作。描述符由调用方在当前调用期间持有。 */
@Keep
object RuntimePlatform {
    init {
        System.loadLibrary("android_jsruntime_platform")
    }

    private external fun nativeUsage(thread: Boolean): LongArray
    private external fun nativeGroups(): IntArray
    private external fun nativeUserName(): ByteArray?
    private external fun nativeSetPriority(priority: Int): Int
    private external fun nativeSetIdentity(group: Boolean, effective: Boolean, value: Int): Int
    private external fun nativeSetGroups(values: IntArray): Int
    private external fun nativeInitGroups(user: String, group: Int): Int
    private external fun nativePathFlags(): Int
    private external fun nativeType(fd: Int): Long
    private external fun nativeReset(fd: Int)
    private external fun nativeMembership(fd: Int, group: ByteArray, index: Int, source: ByteArray?, join: Boolean): Int
    private external fun nativeTimes(fd: Int, link: Boolean, accessed: Long, modified: Long): Int

    fun usage(thread: Boolean) = nativeUsage(thread).also { check(it.size == 16) }

    fun groups() = (nativeGroups().asList() + Os.getegid()).distinct()

    fun userName() = nativeUserName()?.decodeToString()

    /** 仅改变当前应用的主线程优先级，返回系统 errno，成功为 0。 */
    fun setPriority(priority: Int): Int {
        require(priority in -20..19)
        return nativeSetPriority(priority)
    }

    /** 仅对当前应用生效。受 Android 应用系统调用策略限制时返回 EPERM。 */
    fun setIdentity(group: Boolean, effective: Boolean, value: Int) = nativeSetIdentity(group, effective, value)

    fun setGroups(values: IntArray) = nativeSetGroups(values)

    fun initGroups(user: String, group: Int): Int {
        require('\u0000' !in user)
        return nativeInitGroups(user, group)
    }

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

    fun membership(file: ParcelFileDescriptor, group: InetAddress, index: Int, source: InetAddress?, join: Boolean) {
        require(file.fd >= 0 && group.isMulticastAddress && index >= 0)
        val error = nativeMembership(file.fd, group.address, index, source?.address, join)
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
