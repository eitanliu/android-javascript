package android.jsruntime

import android.content.Context
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ChildProcessRequest
import android.jsruntime.process.ScriptCommand
import android.jsruntime.process.ScriptProcessAccess
import android.jsruntime.session.IsolateSession
import android.jsruntime.session.RuntimeAssets
import android.jsruntime.session.SessionContexts
import android.jsruntime.session.SessionTestFiles
import android.jsruntime.worker.SessionWorkers
import androidx.javascriptengine.IsolateStartupParameters
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import java.util.concurrent.ExecutionException
import kotlin.coroutines.resumeWithException

/** 宿主函数在后台协程接收脚本参数。抛错时脚本收到拒绝，关闭会话会取消还在执行的调用。 */
typealias HostFunction = suspend (JsonArray) -> JsonElement

class SandboxConnectionException(cause: Throwable? = null) :
    IllegalStateException("Cannot connect to the system JavaScript sandbox", cause)

data class EngineInfo(
    val packageName: String?,
    val version: String?,
    val sandboxSupported: Boolean,
)

/** 进程中同时只能有一个系统沙箱连接。关闭时一并回收此连接创建的会话。 */
class JavaScriptRuntime private constructor(
    private val sandbox: JavaScriptSandbox,
    private val bootstrap: String,
    private val app: Context,
) : AutoCloseable {
    private val sessions = mutableSetOf<IsolateSession>()
    private var closed = false

    companion object {
        fun inspect(context: Context): EngineInfo {
            val provider = WebViewCompat.getCurrentWebViewPackage(context)
            return EngineInfo(provider?.packageName, provider?.versionName, JavaScriptSandbox.isSupported())
        }

        suspend fun connect(context: Context): JavaScriptRuntime {
            val app = context.applicationContext
            if (!JavaScriptSandbox.isSupported()) throw SandboxConnectionException()
            val source = RuntimeAssets.bootstrap(app.assets)
            // 绑定完成前取消也要释放迟到的连接，否则进程无法重新绑定。
            val sandbox = suspendCancellableCoroutine<JavaScriptSandbox> { continuation ->
                val pending = JavaScriptSandbox.createConnectedInstanceAsync(app)
                pending.addListener({
                    try {
                        continuation.resume(pending.get()) { _, value, _ -> value.close() }
                    } catch (error: Exception) {
                        val cause = if (error is ExecutionException) error.cause ?: error else error
                        continuation.resumeWithException(SandboxConnectionException(cause))
                    }
                }, Dispatchers.Default.asExecutor())
            }
            try {
                check(sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROMISE_RETURN)) { "Promise return unsupported" }
                check(sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_ISOLATE_TERMINATION)) { "Isolate termination unsupported" }
                check(sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_EVALUATE_WITHOUT_TRANSACTION_LIMIT)) {
                    "System WebView cannot load the runtime bundle beyond the Binder transaction limit"
                }
                return JavaScriptRuntime(sandbox, source, app)
            } catch (error: Throwable) {
                sandbox.close()
                throw error
            }
        }
    }

    /**
     * 按命令授权在独立系统 isolate 运行 JavaScript。仅使用宿主返回的参数、环境和项目，不继承父会话权限。
     * 回调在 IO 线程执行。返回 null 才交给可选的系统命令授权器，两者均未批准时拒绝。
     * 子脚本与系统命令共用标准流和退出通知。关闭父会话、取消或终止命令时关闭子会话。
     */
    fun scriptProcesses(
        systemCommands: ChildProcessAccess? = null,
        authorize: (ChildProcessRequest) -> ScriptCommand?,
    ): ChildProcessAccess = ScriptProcessAccess(systemCommands, authorize) { createSession(it, true) }

    /** Worker 共享本次导入的源码快照和运行库设置，各自使用新会话。宿主函数、文件、进程或网络授权不会自动继承。 */
    suspend fun openSession(options: SessionOptions = SessionOptions()): JavaScriptSession = createSession(options, false)

    private suspend fun createSession(
        options: SessionOptions,
        command: Boolean,
        testFileIsolation: Boolean = true,
    ): JavaScriptSession {
        val modules = options.modules
        val snapshot = if (modules.isEmpty()) null else withContext(Dispatchers.Default) {
            Json.encodeToString(modules).encodeToByteArray()
        }
        val metadata = if (modules is NodeProject.Sources) {
            NodeProject.Sources(modules.links.toMap(), modules.nativeAddons.toSet()).apply {
                wasmFiles.putAll(modules.wasmFiles)
                resourceFiles.putAll(modules.resourceFiles)
            }
        } else emptyMap()
        val prepared = options.copy(
            modules = metadata,
            fileMounts = options.fileMounts.toMap(),
            synchronousDatabases = options.synchronousDatabases.toSet(),
        )
        return openSession(prepared, null, snapshot, command, testFileIsolation)
    }

    private suspend fun openSession(
        options: SessionOptions,
        parent: SessionWorkers.Pipe?,
        snapshot: ByteArray?,
        command: Boolean = false,
        testFileIsolation: Boolean = true,
    ): JavaScriptSession {
        val inspectorPolicy = if (parent == null && !command) options.allowWorkerInspector else null
        val filePolicy = if (parent == null && !command) options.workerFileAccess else null
        val workers = SessionWorkers(parent, inspectorPolicy) { pipe ->
            val directory = if (filePolicy != null && !pipe.loader) {
                runInterruptible(Dispatchers.IO) { filePolicy(pipe.fileRequest()) }
            } else null
            val child = SessionOptions(
                modules = options.modules,
                fileAccess = directory,
                onConsole = options.onConsole,
                timeoutMillis = options.timeoutMillis,
                heapBytes = options.heapBytes,
                memoryFileSystem = directory == null && options.usesMemoryFiles,
                useNodeReleaseMetadata = options.useNodeReleaseMetadata,
                noProcessWarnings = options.noProcessWarnings,
                experimentalStreamIter = options.experimentalStreamIter,
                experimentalVmModules = options.experimentalVmModules,
                experimentalTestModuleMocks = options.experimentalTestModuleMocks,
                experimentalEventSource = options.experimentalEventSource,
                experimentalWebStorage = options.experimentalWebStorage,
            )
            openSession(child, pipe, snapshot, testFileIsolation = testFileIsolation)
        }
        val testFiles = if (testFileIsolation) {
            SessionTestFiles(options) { child -> createSession(child, command = false, testFileIsolation = false) }
        } else null
        val heapBytes = options.heapBytes
        val session = synchronized(sessions) {
            check(!closed) { "Runtime closed" }
            val isolate = createIsolate(heapBytes)
            val contexts = SessionContexts(sandbox) { createIsolate(heapBytes) }
            IsolateSession(isolate, options.copy(functions = options.functions.toMap()), app, workers, contexts, testFiles) {
                synchronized(sessions) {
                    sessions.remove(it)
                }
            }.also { sessions.add(it) }
        }
        try {
            session.initialize(sandbox, bootstrap, app, snapshot, command)
            return session
        } catch (error: Throwable) {
            session.close()
            throw error
        }
    }

    private fun createIsolate(heapBytes: Long): JavaScriptIsolate {
        val settings = IsolateStartupParameters()
        if (heapBytes > 0) {
            if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_ISOLATE_MAX_HEAP_SIZE)) {
                settings.maxHeapSizeBytes = heapBytes
            } else error("Heap limit unsupported")
        }
        // AndroidX 对求值结果和消息端口共用同一参数，使用其可表示的完整范围。
        if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_EVALUATE_WITHOUT_TRANSACTION_LIMIT)) {
            settings.maxEvaluationReturnSizeBytes = Int.MAX_VALUE
        }
        return sandbox.createIsolate(settings)
    }

    override fun close() {
        val active = synchronized(sessions) {
            if (closed) return
            closed = true
            sessions.toList()
        }
        active.forEach { it.close() }
        sandbox.close()
    }
}
