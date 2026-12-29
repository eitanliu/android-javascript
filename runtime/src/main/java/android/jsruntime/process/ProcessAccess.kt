package android.jsruntime.process

import android.jsruntime.platform.RuntimePlatform
import android.os.Build
import android.os.Debug
import android.os.Process
import android.system.Os
import android.system.OsConstants
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File

/**
 * 四项权限独立且默认关闭，仅作用于当前应用。
 * identity 在会话初始化时读取用户和组。resources 查询应用进程的常驻内存、资源用量、应用主线程和应用 Java 堆。
 * changeIdentity 允许请求变更应用身份和组，changePriority 允许更改应用主线程的调度优先级。
 * 实际变更受系统权限和进程策略约束，可能影响同一宿主的其他会话。取消和关闭不会回滚已完成的系统调用。
 */
data class ProcessAccess(
    val identity: Boolean = false,
    val resources: Boolean = false,
    val changeIdentity: Boolean = false,
    val changePriority: Boolean = false,
) {
    fun identitySnapshot() = buildJsonObject {
        if (identity) {
            put("username", RuntimePlatform.userName())
            put("uid", Os.getuid())
            put("euid", Os.geteuid())
            put("gid", Os.getgid())
            put("egid", Os.getegid())
            put("groups", JsonArray(RuntimePlatform.groups().map { JsonPrimitive(it) }))
        }
    }

    private fun identifier(value: JsonElement, group: Boolean): Int {
        val argument = value.jsonPrimitive
        if (!argument.isString) {
            val id = argument.long
            require(id in 0L..0xffffffffL) { "ERR_OUT_OF_RANGE" }
            return id.toInt()
        }
        val name = argument.content
        require(name.isNotEmpty() && '\u0000' !in name && !name.all(Char::isDigit)) { "ERR_UNKNOWN_CREDENTIAL" }
        val id = if (group) Process.getGidForName(name) else Process.getUidForName(name)
        require(id != -1) { "ERR_UNKNOWN_CREDENTIAL" }
        return id
    }

    /** 系统调用固定作用于宿主自身，消息不携带可指定其他进程的 PID。 */
    suspend fun control(args: JsonArray) = withContext(Dispatchers.Main.immediate) {
        val method = args[0].jsonPrimitive.content
        val priority = method == "setPriority" || method == "getPriority"
        val permitted = if (priority) changePriority else changeIdentity
        if (!permitted) {
            throw SecurityException("Process change denied")
        }
        val errno = when (method) {
            "getPriority" -> 0
            "setPriority" -> RuntimePlatform.setPriority(args[1].jsonPrimitive.int)
            "setuid", "seteuid", "setgid", "setegid" -> {
                val group = method.endsWith("gid")
                RuntimePlatform.setIdentity(group, method.startsWith("sete"), identifier(args[1], group))
            }
            "setgroups" -> {
                val ids = args[1].jsonArray.map { identifier(it, group = true) }
                RuntimePlatform.setGroups(ids.toIntArray())
            }
            "initgroups" -> {
                val user = args[1].jsonPrimitive
                val name = if (user.isString) user.content else {
                    val uid = identifier(user, group = false)
                    if (uid == Os.getuid()) RuntimePlatform.userName() ?: user.content else user.content
                }
                RuntimePlatform.initGroups(name, identifier(args[2], group = true))
            }
            else -> error("Unsupported process operation")
        }
        buildJsonObject {
            if (errno != 0) {
                put("errno", errno)
                put("code", OsConstants.errnoName(errno) ?: "EIO")
                put("message", Os.strerror(errno))
            } else if (priority) {
                put("priority", Process.getThreadPriority(Process.myPid()))
            } else if (identity) {
                put("identity", identitySnapshot())
            }
        }
    }

    private suspend fun residentBytes() = withContext(Dispatchers.IO) {
        if (Build.VERSION.SDK_INT >= 35) {
            val kibibytes = Debug.getRss()
            if (kibibytes > 0) return@withContext kibibytes * 1024
        }
        // 仅查询宿主自身的驻留页，不能使用峰值或按比例分摊的内存代替当前常驻集。
        val pages = File("/proc/self/statm").bufferedReader().use { reader ->
            reader.readLine().substringAfter(' ').substringBefore(' ').toLong()
        }
        val size = Os.sysconf(OsConstants._SC_PAGESIZE)
        check(pages > 0 && size > 0) { "Resident set size unavailable" }
        pages * size
    }

    suspend fun query(name: String): JsonElement {
        if (!resources) throw SecurityException("Process resource access denied")
        if (name == "rss") return JsonPrimitive(residentBytes())
        if (name == "availableMemory" || name == "memoryUsage") {
            val heap = Runtime.getRuntime()
            val total = heap.totalMemory()
            val used = total - heap.freeMemory()
            if (name == "availableMemory") return JsonPrimitive((heap.maxMemory() - used).coerceAtLeast(0))
            val resident = residentBytes()
            return buildJsonObject {
                put("rss", resident)
                put("heapTotal", total)
                put("heapUsed", used)
            }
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
