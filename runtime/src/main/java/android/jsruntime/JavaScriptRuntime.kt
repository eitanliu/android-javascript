package android.jsruntime

import android.content.Context
import android.jsruntime.bridge.HostBridge
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.net.tls.boringSslCompatibilityVersion
import android.jsruntime.net.tls.systemRoots
import android.jsruntime.net.tls.trustedRoots
import android.jsruntime.net.websocket.WebSocketAccess
import android.jsruntime.platform.RuntimePlatform
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ChildProcessRequest
import android.jsruntime.process.ProcessAccess
import android.jsruntime.process.ScriptCommand
import android.jsruntime.process.ScriptProcessAccess
import android.jsruntime.session.SessionContexts
import android.jsruntime.session.SessionTestFiles
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeDirectory
import android.jsruntime.storage.NodeStorage
import android.jsruntime.worker.SessionWorkers
import android.os.Build
import android.os.Process
import android.system.OsConstants
import androidx.concurrent.futures.await
import androidx.javascriptengine.IsolateStartupParameters
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.util.concurrent.ExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import kotlin.coroutines.resumeWithException

private const val RUNTIME_ASSETS = "javascript/runtime"

typealias HostFunction = suspend (JsonArray) -> JsonElement

class SandboxConnectionException(cause: Throwable? = null) :
    IllegalStateException("Cannot connect to the system JavaScript sandbox", cause)

/** 脚本显式退出时保留有符号整数退出码。信号退出时 signal 为信号名称，exitCode 为 128 加信号编号。只销毁当前会话。 */
class JavaScriptExitException(val exitCode: Int, val signal: String? = null) :
    IllegalStateException("JavaScript session exited with code $exitCode")

/**
 * 根会话创建的直接 Worker。entry 在 evaluate 为 true 时是完整脚本，否则是解析后的入口路径。
 * threadId 仅在本次会话树内有效，name 可由脚本指定，不能用于证明来源。
 */
data class WorkerInspectorRequest(
    val threadId: Long,
    val entry: String,
    val evaluate: Boolean,
    val name: String,
)

/**
 * 普通 Worker 打开独立目录前的请求。evaluate 为 true 时 entry 是脚本文本，否则是解析后的入口。
 * name 和 arguments 来自脚本，不能单独用于确认身份。threadId 只在当前会话树中有效。
 */
data class WorkerFileRequest(
    val threadId: Long,
    val entry: String,
    val evaluate: Boolean,
    val name: String,
    val arguments: List<String>,
)

/**
 * 选项按会话生效。timeoutMillis 为 0 时不设置执行时限，heapBytes 为 0 时由系统引擎选择堆大小。
 * 显式设置堆大小需要提供程序支持。处理器在后台协程执行，关闭会话时取消。
 * useNodeReleaseMetadata 仅供依赖 Node.js 发行信息的脚本使用。开启时读取随运行库打包的目标版本与发行字段。
 * 默认保留 Android 运行库身份。开关不改变系统平台、引擎、权限或原生扩展支持，不会下载文件。
 * allowWorkerInspector 默认拒绝。宿主在后台逐个检查直接 Worker 的入口，返回 true 允许它在父会话中调试求值，
 * 可执行拥有父会话权限的代码。子线程不会直接继承这些权限。内部模块加载器、孙线程和脚本命令不参与授权。
 * 宿主回调抛错会使本次启动失败，线程退出或会话关闭时断开全部相关检查连接。
 * workerFileAccess 在后台为根会话的直接 Worker 单独选择根目录，默认不继承父目录。返回 null 时保持原有隔离，
 * 返回目录时使用其读写策略和独立的文件句柄，回调抛错会使该 Worker 启动失败。内部加载器与孙线程不参与授权。
 * 终止 Worker 或关闭会话时回收其句柄。已经写入目录的数据会保留，不会向脚本暴露父会话的文件描述符。
 * noProcessWarnings 对应 Node 的 --no-warnings，只关闭警告的默认输出，仍交付 warning 事件。
 * experimentalStreamIter 默认关闭。开启后提供 stream/iter、zlib/iter 和文件句柄的批量流接口，文件权限与当前会话相同。
 * experimentalVmModules 默认关闭。开启后可用显式链接器在当前会话求值内存模块，不授予文件或网络访问。
 * 不能跨独立上下文传递模块。跨上下文和单模块中断请求会被拒绝，取消整个会话仍按普通脚本处理。
 * experimentalTestModuleMocks 默认关闭。开启后测试可以为当前会话中的模块注册替身，测试结束时恢复加载状态。
 * 替身只接管后续加载，已有引用不变。关闭会话会释放替身及模块缓存，不增加宿主访问权限。
 * experimentalEventSource 默认关闭。事件流及重连使用本会话的 networkAccess，未授权时触发错误后关闭。
 * 关闭连接或会话会取消在途读取和重连。Worker 不继承网络授权。
 * experimentalWebStorage 默认关闭。sessionStorage 仅存于当前会话，关闭后丢弃，Worker 有独立存储。
 * localStorageFile 仅在 experimentalWebStorage 开启时可指定。未指定时读取 localStorage 抛出 ERR_INVALID_ARG_VALUE。
 * 指定后授权该专用文件与其 SQLite 伴随文件，不授予目录访问。文件未加密，不传递给 Worker 或子脚本。
 * 每次求值前读取已提交状态，正常交付结果前提交变更。读写错误使本次求值失败，取消或强制关闭不保证最后一次写入完成。
 * pseudoTerminal 仅在显式开启时为当前会话创建一对伪终端。node:tty 使用逻辑编号 65536（主端）和 65537（从端）。
 * 不接入宿主标准流，不启动命令，Worker 不继承授权。创建失败时打开会话失败，关闭会话取消读写并释放两端。
 * inspectorLoopbackPort 默认不授权。非空时只允许当前脚本的 Inspector 在 127.0.0.1 上监听该端口，0 由系统分配。
 * 能连接该端点的本机客户端可以在脚本中求值并使用会话权限。只应在受信任的调试环境中启用。
 * 开启监听不授予普通网络权限。端口随 Inspector 或会话关闭释放，监听失败由脚本调用接收。
 * coverageDirectory 为当前会话的卷内目录，默认不采集。启用时要求内存卷或可写的授权目录。
 * 仅为经加载器执行的项目脚本记录源码覆盖计数，不能读取原生引擎内部计数。Worker 不继承。
 * 目录写入在交付结果前完成，错误由本轮求值报告。取消或强制关闭不能保证生成最后一份文件。
 * useProcessFileOwner 仅在内存卷和 processAccess.identity 同时开启时可用。
 * 启用后以应用的有效用户和组创建和访问内存文件。文件仍只属于当前会话，关闭后释放，不授予磁盘访问权。
 * fileMount 在内存卷的指定绝对路径挂载 fileAccess 目录。挂载目录必须为空，宿主权限仍由 fileAccess 决定。
 * 路径异步读写直接访问磁盘，Worker 不继承挂载。打开失败、取消或关闭会话时释放句柄，已完成的写入保留。
 * fileMounts 可分别授权多个不重叠的宿主目录。每个目录保留自己的权限，文件编号在本会话内统一分配。
 * fileAccess 和 fileMounts 接受 NodeStorage 授权的目录。使用内存目录或挂载点时自动启用同步卷，
 * 在求值交付前向该存储实例提交变更。真实工作目录可单独挂载，脚本子进程需要重新授权。
 * synchronousDatabases 为已授权挂载中的指定 SQLite 文件保留同步打开所需的卷内视图，用于不能暂停的动态代码。
 * 首次打开必须在可等待的入口执行。SQL 提交写回磁盘，视图不用于外部文件编辑，关闭会话后释放。
 */
data class SessionOptions(
    val modules: Map<String, String> = emptyMap(),
    val functions: Map<String, HostFunction> = emptyMap(),
    val fileAccess: NodeDirectory? = null,
    val networkAccess: NetworkAccess? = null,
    val onConsole: (String) -> Unit = {},
    val timeoutMillis: Long = 0,
    val heapBytes: Long = 0,
    val socketAccess: SocketAccess? = null,
    val memoryFileSystem: Boolean = false,
    val webSocketAccess: WebSocketAccess? = null,
    val processAccess: ProcessAccess = ProcessAccess(),
    val useNodeReleaseMetadata: Boolean = false,
    val childProcessAccess: ChildProcessAccess? = null,
    val allowWorkerInspector: ((WorkerInspectorRequest) -> Boolean)? = null,
    val noProcessWarnings: Boolean = false,
    val pseudoTerminal: Boolean = false,
    val inspectorLoopbackPort: Int? = null,
    val coverageDirectory: String? = null,
    val useProcessFileOwner: Boolean = false,
    val fileMount: String? = null,
    val fileMounts: Map<String, NodeDirectory> = emptyMap(),
    val synchronousDatabases: Set<String> = emptySet(),
    val experimentalStreamIter: Boolean = false,
    val experimentalVmModules: Boolean = false,
    val experimentalTestModuleMocks: Boolean = false,
    val experimentalEventSource: Boolean = false,
    val experimentalWebStorage: Boolean = false,
    val localStorageFile: File? = null,
    val workerFileAccess: ((WorkerFileRequest) -> NodeDirectory?)? = null,
) {
    val usesMemoryFiles get() = memoryFileSystem || fileAccess is NodeStorage.MemoryDirectory ||
        fileMount != null || fileMounts.isNotEmpty()

    init {
        require(timeoutMillis >= 0 && heapBytes >= 0)
        require(localStorageFile == null || experimentalWebStorage) { "localStorageFile requires experimentalWebStorage" }
        require(inspectorLoopbackPort == null || inspectorLoopbackPort in 0..65535)
        if (coverageDirectory != null) {
            require(coverageDirectory.isNotEmpty()) { "Expected a coverage directory" }
            require(usesMemoryFiles || fileAccess?.writable == true) { "Coverage requires a writable volume" }
        }
        if (fileMount == null) {
            require(!usesMemoryFiles || fileAccess !is FileAccess) { "Mount the host directory at a separate path" }
        } else {
            require(fileAccess != null) { "A mount requires a directory" }
        }
        val points = fileMounts.keys.toList() + listOfNotNull(fileMount)
        for (database in synchronousDatabases) {
            require(points.any { database.startsWith("$it/") } &&
                database.drop(1).split('/').none { it.isEmpty() || it == "." || it == ".." }
            ) { "Expected a database in a mounted directory" }
        }
        for ((index, point) in points.withIndex()) {
            require(point.startsWith('/') && '\u0000' !in point &&
                point.drop(1).split('/').none { it.isEmpty() || it == "." || it == ".." }
            ) { "Invalid mount path" }
            require(points.take(index).none { it == point || it.startsWith("$point/") || point.startsWith("$it/") }) {
                "Overlapping mounts"
            }
        }
        require(!useProcessFileOwner || usesMemoryFiles && processAccess.identity) {
            "Process file ownership requires an in-memory volume and identity access"
        }
    }
}

data class EngineInfo(
    val packageName: String?,
    val version: String?,
    val sandboxSupported: Boolean,
)

interface JavaScriptSession : AutoCloseable {
    /** 返回字符串本身、对象的 JSON 或基本值文本。取消或超时会关闭本会话，脚本退出时抛出 JavaScriptExitException。 */
    suspend fun evaluate(source: String): String

    /** 支持 await，默认返回最后一个表达式，也可显式 return。退出和取消行为同 evaluate。 */
    suspend fun execute(body: String): String
}

/** 进程中同时只能有一个系统沙箱连接。关闭时一并回收此连接创建的会话。 */
class JavaScriptRuntime private constructor(
    private val sandbox: JavaScriptSandbox,
    private val bootstrap: String,
    private val app: Context,
) : AutoCloseable {
    private val sessions = mutableSetOf<Session>()
    private var closed = false

    companion object {
        fun inspect(context: Context): EngineInfo {
            val provider = WebViewCompat.getCurrentWebViewPackage(context)
            return EngineInfo(provider?.packageName, provider?.versionName, JavaScriptSandbox.isSupported())
        }

        suspend fun connect(context: Context): JavaScriptRuntime {
            val app = context.applicationContext
            if (!JavaScriptSandbox.isSupported()) throw SandboxConnectionException()
            val source = withContext(Dispatchers.IO) {
                app.assets.open("$RUNTIME_ASSETS/bootstrap.js").bufferedReader().use { it.readText() }
            }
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
            Session(isolate, options.copy(functions = options.functions.toMap()), app, workers, contexts, testFiles) {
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

private class Session(
    private val isolate: JavaScriptIsolate,
    private val options: SessionOptions,
    app: Context,
    private val workers: SessionWorkers,
    contexts: SessionContexts,
    private val testFiles: SessionTestFiles?,
    private val onClose: (Session) -> Unit,
) : JavaScriptSession {
    companion object {
        private val ids = AtomicInteger()
    }

    private val id = ids.incrementAndGet()
    private val closed = AtomicBoolean()
    private val lock = Mutex()
    private class ExitStatus(val code: Int, val signal: String?)
    private val exit = AtomicReference<ExitStatus?>()
    private val stopped = CompletableDeferred<Unit>()
    private val bridge = HostBridge(options, app, ::recordExit, workers, contexts, testFiles)

    private fun recordExit(code: Int) {
        exit.compareAndSet(null, ExitStatus(code, bridge.exitSignal))
        close()
    }

    suspend fun initialize(
        sandbox: JavaScriptSandbox,
        source: String,
        context: Context,
        snapshot: ByteArray?,
        command: Boolean,
    ) {
        val wasmCodecs = sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER) &&
            sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_WASM_COMPILATION)
        bridge.attach(sandbox, isolate) { resource, name ->
            val file = when (resource) {
                "brotli", "zstd" -> "$resource.wasm"
                "sqlite3.js", "sqlite3.wasm", "amaro.js", "amaro.wasm" -> resource
                else -> error("Unknown runtime resource")
            }
            if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER) &&
                sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_WASM_COMPILATION)
            ) {
                val bytes = withContext(Dispatchers.IO) { context.assets.readWasm("$RUNTIME_ASSETS/$file") }
                isolate.provideNamedData(name, bytes)
            } else {
                throw UnsupportedOperationException("WASM resource unsupported")
            }
        }
        if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_CONSOLE_MESSAGING)) {
            isolate.setConsoleCallback(Dispatchers.Default.limitedParallelism(1).asExecutor()) { message ->
                if (!closed.get()) {
                    try {
                        options.onConsole(message.message)
                    } catch (_: Exception) {
                        // 日志接收方的异常不能中断引擎回调线程。
                    }
                }
            }
        }
        isolate.addOnTerminatedCallback(Dispatchers.Default.asExecutor()) { info ->
            bridge.terminated(info, ::close)
        }
        withContext(Dispatchers.Default) {
            val names = JsonArray(options.functions.keys.map { JsonPrimitive(it) })
            val boundSockets = bridge.reserveSockets()
            // 所有 Worker 复用不可变字节，避免重复转义整份 npm 项目并拼接到启动脚本。
            val projectData = when {
                snapshot == null -> "{}"
                sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER) -> {
                    isolate.provideNamedData("project-sources", snapshot)
                    "null"
                }
                else -> "JSON.parse(${JsonPrimitive(snapshot.decodeToString())})"
            }
            val system = buildJsonObject {
                val arch = when (Build.SUPPORTED_ABIS.firstOrNull()) {
                    "arm64-v8a" -> "arm64"
                    "armeabi-v7a" -> "arm"
                    "x86_64" -> "x64"
                    "x86" -> "ia32"
                    else -> "unknown"
                }
                put("arch", arch)
                put("sessionId", id)
                put("workerThreads", true)
                put("testFileIsolation", testFiles != null)
                workers.parent?.let { put("worker", it.startup) }
                put("identity", options.processAccess.identitySnapshot())
                put("resources", options.processAccess.resources)
                put("changeIdentity", options.processAccess.changeIdentity)
                put("changePriority", options.processAccess.changePriority)
                put("childProcesses", options.childProcessAccess != null)
                if (options.pseudoTerminal) put("pseudoTerminal", bridge.openTerminal())
                options.inspectorLoopbackPort?.let { port ->
                    put("inspectorLoopback", buildJsonObject { put("port", port) })
                }
                put("scriptCommand", command)
                put("nativeChildSignals", Build.VERSION.SDK_INT >= 34)
                put("useNodeReleaseMetadata", options.useNodeReleaseMetadata)
                put("noProcessWarnings", options.noProcessWarnings)
                if (options.experimentalStreamIter) put("experimentalStreamIter", true)
                if (options.experimentalVmModules) put("experimentalVmModules", true)
                if (options.experimentalTestModuleMocks) put("experimentalTestModuleMocks", true)
                if (options.experimentalEventSource) put("experimentalEventSource", true)
                if (options.experimentalWebStorage) put("experimentalWebStorage", true)
                if (options.localStorageFile != null) put("localStorageFile", true)
                options.coverageDirectory?.let { put("coverageDirectory", it) }
                put("release", Build.VERSION.RELEASE)
                put("parallelism", Runtime.getRuntime().availableProcessors())
                put("heapBytes", options.heapBytes)
                put("priority", Process.getThreadPriority(Process.myPid()))
                put("constants", platformConstants)
                put("dnsServers", JsonArray(options.socketAccess?.dnsServers?.keys.orEmpty().map { JsonPrimitive(it) }))
                put("boundSockets", boundSockets)
                val project = options.modules as? NodeProject.Sources
                put("moduleLinks", JsonObject(project?.links.orEmpty().mapValues { JsonPrimitive(it.value) }))
                put("nativeAddons", JsonArray(project?.nativeAddons.orEmpty().map { JsonPrimitive(it) }))
                put("wasmFiles", JsonArray(bridge.resourcePaths.map { JsonPrimitive(it) }))
                put("udp4", options.socketAccess?.datagramAddress(ipv4 = true))
                put("udp6", options.socketAccess?.datagramAddress(ipv4 = false))
                val ssl = options.socketAccess?.tlsContext ?: SSLContext.getDefault()
                boringSslCompatibilityVersion(ssl.provider, Build.VERSION.SDK_INT)?.let { put("tlsBoringSslVersion", it) }
                put("tlsAlpn", Build.VERSION.SDK_INT >= 29)
                put("tlsCiphers", JsonArray(ssl.supportedSSLParameters.cipherSuites.map { JsonPrimitive(it) }))
                put("tlsDefaultCiphers", JsonArray(ssl.defaultSSLParameters.cipherSuites.map { JsonPrimitive(it) }))
                put("tlsProtocols", JsonArray(ssl.defaultSSLParameters.protocols.map { JsonPrimitive(it) }))
                put("tlsSystemRoots", systemRoots)
                val manager = if (options.socketAccess != null) {
                    options.socketAccess.tlsTrustManager
                } else options.networkAccess?.tlsTrustManager
                if (manager != null) put("tlsTrustedRoots", trustedRoots(manager))
                put("tlsCustomContext", ssl !== SSLContext.getDefault())
                put("memoryFileSystem", options.usesMemoryFiles)
                if (options.fileAccess is FileAccess) options.fileMount?.let { put("fileMount", it) }
                put("fileMounts", JsonArray(bridge.diskMounts.map { JsonPrimitive(it) }))
                put("memoryMounts", JsonArray(bridge.memoryMounts.map { JsonPrimitive(it) }))
                put("synchronousDatabases", JsonArray(options.synchronousDatabases.map { JsonPrimitive(it) }))
                put("useProcessFileOwner", options.useProcessFileOwner)
                put("testFileAccess", options.fileAccess is FileAccess)
                (options.fileAccess as? FileAccess)?.exposedRoot?.let { put("fileRoot", it) }
                put("wasmCodecs", wasmCodecs)
            }
            // 大型证书列表和平台常量作为数据交付，避免和整个运行库一起编译成脚本字面量。
            val environment = if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER)) {
                isolate.provideNamedData("runtime-environment", system.toString().encodeToByteArray())
                "null"
            } else system.toString()
            check(run("$source\ninstallRuntime($projectData, $names, $environment)") == "ready") { "Bootstrap failed" }
        }
    }

    override suspend fun evaluate(source: String): String = run("evaluateScript(${JsonPrimitive(source)})")

    override suspend fun execute(body: String): String = run("evaluateScript(${JsonPrimitive(body)}, true)")

    private suspend fun run(code: String): String = lock.withLock {
        exit.get()?.let { throw JavaScriptExitException(it.code, it.signal) }
        check(!closed.get()) { "Session closed" }
        try {
            if (options.timeoutMillis == 0L) isolate.evaluateJavaScriptAsync(code).await()
            else withTimeout(options.timeoutMillis) { isolate.evaluateJavaScriptAsync(code).await() }
        } catch (cancelled: CancellationException) {
            close()
            throw cancelled
        } catch (failure: Exception) {
            exit.get()?.let { throw JavaScriptExitException(it.code, it.signal) }
            if (failure is IsolateTerminatedException) stopped.await()
            throw failure
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        stopped.complete(Unit)
        bridge.close()
        isolate.close()
        onClose(this)
    }
}

// 仅导出 Android 公共 API 的数字常量，不把反射对象或宿主进程暴露给脚本。
private val platformConstants by lazy {
    val names = Regex("^(E[A-Z0-9]+|SIG[A-Z0-9]+|O_[A-Z0-9_]+|S_I[A-Z0-9_]+|RTLD_[A-Z]+)$")
    buildJsonObject {
        put("O_DIRECTORY", RuntimePlatform.directoryFlag)
        // Android NDK dlfcn.h 在 32 位 ABI 上保留旧标志值。这里只公开数值，不提供加载入口。
        put("RTLD_LOCAL", 0)
        put("RTLD_LAZY", 1)
        put("RTLD_NOW", if (Process.is64Bit()) 2 else 0)
        put("RTLD_GLOBAL", if (Process.is64Bit()) 0x100 else 2)
        // bionic 的 signal.h 定义了这些别名，OsConstants 只公开主名称。
        put("SIGIOT", OsConstants.SIGABRT)
        put("SIGPOLL", OsConstants.SIGIO)
        put("SIGUNUSED", OsConstants.SIGSYS)
        for (field in OsConstants::class.java.fields) {
            if (field.type == Int::class.javaPrimitiveType && field.name.matches(names)) {
                put(field.name, field.getInt(null))
            }
        }
    }
}
