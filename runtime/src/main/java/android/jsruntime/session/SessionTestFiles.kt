package android.jsruntime.session

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * 每次调用仅将指定的相对路径源码装入新内存卷，不继承父会话的模块、宿主函数或系统访问权限。
 * 正常执行返回文本与零退出码；显式退出只交付退出状态。其他异常原样传给调用方。
 * 请求取消或父会话关闭会取消正在创建的任务，并关闭执行中的子会话。
 */
class SessionTestFiles(
    options: SessionOptions,
    open: suspend (SessionOptions) -> JavaScriptSession,
) : AutoCloseable {
    private val template = SessionOptions(
        memoryFileSystem = true,
        heapBytes = options.heapBytes,
        timeoutMillis = options.timeoutMillis,
        useNodeReleaseMetadata = options.useNodeReleaseMetadata,
        noProcessWarnings = options.noProcessWarnings,
        experimentalStreamIter = options.experimentalStreamIter,
        experimentalVmModules = options.experimentalVmModules,
        experimentalTestModuleMocks = options.experimentalTestModuleMocks,
        experimentalEventSource = options.experimentalEventSource,
        experimentalWebStorage = options.experimentalWebStorage,
    )
    private val pending = mutableSetOf<Job>()
    private var create: (suspend (SessionOptions) -> JavaScriptSession)? = open

    suspend fun perform(args: JsonArray): JsonObject = coroutineScope {
        require(args.size == 2)
        val script = args[1].jsonPrimitive
        require(script.isString)
        val sources = args[0].jsonObject.mapValues { (path, value) ->
            require(path.split('/').none { it.isEmpty() || it == "." || it == ".." }) { "Expected a relative test path" }
            val source = value.jsonPrimitive
            require(source.isString) { "Expected test source text" }
            source.content
        }
        val task = coroutineContext.job
        val factory = synchronized(this@SessionTestFiles) {
            checkNotNull(create) { "Parent session closed" }.also { pending.add(task) }
        }
        try {
            ensureActive()
            factory(template.copy(modules = sources)).use { child ->
                ensureActive()
                try {
                    val value = child.execute(script.content)
                    buildJsonObject {
                        put("value", value)
                        put("code", 0)
                    }
                } catch (exit: JavaScriptExitException) {
                    buildJsonObject {
                        put("code", exit.exitCode)
                        exit.signal?.let { put("signal", it) }
                    }
                }
            }
        } finally {
            synchronized(this@SessionTestFiles) { pending.remove(task) }
        }
    }

    override fun close() {
        val active = synchronized(this) {
            create = null
            pending.toList().also { pending.clear() }
        }
        active.forEach { it.cancel() }
    }
}
