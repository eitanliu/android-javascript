package com.eitanliu.javascript

import android.system.Os
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * 两项权限独立且默认关闭，仅提供应用自身的只读数据。
 * identity 在会话初始化时读取用户和组。resources 查询应用进程、应用主线程以及应用 Java 堆剩余空间。
 * 不提供其他 PID、V8 线程、凭据修改或系统调度操作。关闭会话时取消未完成的查询。
 */
data class ProcessAccess(
    val identity: Boolean = false,
    val resources: Boolean = false,
) {
    fun identitySnapshot() = buildJsonObject {
        if (identity) {
            put("uid", Os.getuid())
            put("euid", Os.geteuid())
            put("gid", Os.getgid())
            put("egid", Os.getegid())
            put("groups", JsonArray(RuntimePlatform.groups().map { JsonPrimitive(it) }))
        }
    }

    suspend fun query(name: String): JsonElement {
        if (!resources) throw SecurityException("Process resource access denied")
        if (name == "availableMemory") {
            val heap = Runtime.getRuntime()
            val used = heap.totalMemory() - heap.freeMemory()
            return JsonPrimitive((heap.maxMemory() - used).coerceAtLeast(0))
        }
        val usage = when (name) {
            "cpuUsage", "resourceUsage" -> RuntimePlatform.usage(thread = false)
            "threadCpuUsage" -> withContext(Dispatchers.Main.immediate) { RuntimePlatform.usage(thread = true) }
            else -> error("Unsupported process query")
        }
        return buildJsonObject {
            if (name != "resourceUsage") {
                put("user", usage[0])
                put("system", usage[1])
            } else {
                put("userCPUTime", usage[0])
                put("systemCPUTime", usage[1])
                put("maxRSS", usage[2])
                put("sharedMemorySize", usage[3])
                put("unsharedDataSize", usage[4])
                put("unsharedStackSize", usage[5])
                put("minorPageFault", usage[6])
                put("majorPageFault", usage[7])
                put("swappedOut", usage[8])
                put("fsRead", usage[9])
                put("fsWrite", usage[10])
                put("ipcSent", usage[11])
                put("ipcReceived", usage[12])
                put("signalsCount", usage[13])
                put("voluntaryContextSwitches", usage[14])
                put("involuntaryContextSwitches", usage[15])
            }
        }
    }
}
