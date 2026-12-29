package android.jsruntime.bridge

import android.content.Context
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SessionSockets
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.socketAddressText
import android.jsruntime.net.websocket.SessionWebSockets
import android.jsruntime.platform.SessionTerminal
import android.jsruntime.process.SessionChildren
import android.jsruntime.session.SessionContexts
import android.jsruntime.session.SessionTestFiles
import android.jsruntime.session.TerminationReport
import android.jsruntime.storage.SessionSqlite
import android.jsruntime.storage.WebStorageFile
import android.jsruntime.worker.SessionWorkers
import android.util.Base64
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.javascriptengine.Message
import androidx.javascriptengine.MessagePort
import androidx.javascriptengine.TerminationInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.security.SecureRandom

/** 收包与任务表只在同一串行调度器操作，宿主函数可并发执行。 */
class HostBridge(
    private val options: SessionOptions,
    app: Context? = null,
    private val onExit: (Int) -> Unit = {},
    private val workers: SessionWorkers? = null,
    private val contexts: SessionContexts? = null,
    private val testFiles: SessionTestFiles? = null,
) : AutoCloseable {
    private val dispatcher = Dispatchers.Default.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val jobs = mutableMapOf<Long, Job>()
    private val attempts = mutableMapOf<Long, CompletableDeferred<Boolean>>()
    private val binaryFiles = (options.modules as? NodeProject.Sources)?.let { modules ->
        require(modules.resourceFiles.keys.none { it in modules.wasmFiles }) { "Duplicate project resource" }
        modules.wasmFiles + modules.resourceFiles
    }.orEmpty()
    val resourcePaths: Set<String> get() = binaryFiles.keys
    private val random = SecureRandom()
    private val files = HostFiles(options)
    private val sqlite = SessionSqlite(files::sqliteDatabase, options.usesMemoryFiles, ::sendSqliteCallback)
    val diskMounts get() = files.diskMounts
    val memoryMounts get() = files.memoryMounts
    private val children = options.childProcessAccess?.let { SessionChildren(it, scope) }
    private var terminal: SessionTerminal? = null
    private val http = HostHttp(options.networkAccess)
    private val localStorage = options.localStorageFile?.let(::WebStorageFile)
    private val sockets = options.socketAccess?.let { SessionSockets(it, app, options.onConsole) }
    // 调试服务只获得指定回环端口，监听句柄和连接编号均不与普通套接字互通。
    private val inspectorSockets = options.inspectorLoopbackPort?.let { port ->
        val access = SocketAccess(listeners = setOf(ListenEndpoint(port)))
        SessionSockets(access, app, options.onConsole)
    }
    private val webSockets = options.webSocketAccess?.let(::SessionWebSockets)
    private val report = TerminationReport(options)
    private var port: MessagePort? = null
    private var lastId = 0L
    private var parts = mutableListOf<ByteArray>()
    var exitSignal: String? = null
        private set

    suspend fun reserveSockets() = sockets?.reserve() ?: JsonArray(emptyList())

    @Synchronized
    fun openTerminal(): JsonObject {
        check(options.pseudoTerminal && scope.isActive && terminal == null)
        val opened = SessionTerminal()
        terminal = opened
        return opened.describe()
    }

    fun terminated(info: TerminationInfo, complete: () -> Unit) {
        scope.launch {
            try {
                report.write(info)
            } catch (_: Exception) {
                // 报告目录不可写或日志接收方失败时仍交付引擎原始终止异常。
            } finally {
                complete()
            }
        }
    }

    @Synchronized
    fun attach(
        sandbox: JavaScriptSandbox,
        isolate: JavaScriptIsolate,
        provideCodec: suspend (String, String) -> Unit,
    ) {
        check(port == null)
        if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_MESSAGE_PORTS)) {
            port = isolate.createMessageChannel("runtime", dispatcher.asExecutor()) { message ->
                try {
                    if (message.type == Message.TYPE_ARRAY_BUFFER) {
                        parts.add(message.arrayBuffer)
                        return@createMessageChannel
                    }
                    val buffers = if (parts.isEmpty()) emptyList() else parts.also { parts = mutableListOf() }
                    receive(message.string, buffers, provideCodec) { path, key ->
                        if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER)) {
                            val load = checkNotNull(binaryFiles[path]) { "ENOENT" }
                            val bytes = withContext(Dispatchers.IO) { load() }
                            isolate.provideNamedData(key, bytes)
                        } else {
                            throw UnsupportedOperationException("Binary module transfer unsupported")
                        }
                    }
                } catch (_: Exception) {
                    isolate.close()
                    close()
                }
            }
        } else {
            throw UnsupportedOperationException("Message ports unsupported")
        }
    }

    private fun receive(
        data: String,
        buffers: List<ByteArray>,
        provideCodec: suspend (String, String) -> Unit,
        provideModule: suspend (String, String) -> Unit,
    ) {
        val request = Json.parseToJsonElement(data).jsonObject
        val id = request.getValue("id").jsonPrimitive.long
        val method = request.getValue("method").jsonPrimitive.content
        require((request["binary"]?.jsonPrimitive?.int ?: 0) == buffers.size)
        require(buffers.isEmpty() || method == "worker" || method == "localStorage")
        if (method == "confirmSocket") {
            attempts.remove(id)?.complete(request["skip"]?.jsonPrimitive?.boolean != true)
            return
        }
        if (method == "cancel") {
            jobs.remove(id)?.cancel()
            // 响应头可能已发出，脚本此时还没有拿到响应体编号。
            http.cancel(id)
            return
        }
        require(id > lastId)
        lastId = id
        val args = request.getValue("args").jsonArray
        if (method == "exit") {
            exitSignal = args.getOrNull(1)?.jsonPrimitive?.contentOrNull
            val trace = args.getOrNull(2)?.jsonPrimitive?.contentOrNull
            if (exitSignal == "SIGINT" && trace != null) {
                try {
                    options.onConsole(trace)
                } catch (_: Exception) {
                    // 日志接收方失败时仍保留脚本的终止信号和退出码。
                }
            }
            onExit(args.first().jsonPrimitive.int)
            return
        }
        jobs[id] = scope.launch {
            try {
                var output = emptyList<ByteArray>()
                val result = when (method) {
                    "delay" -> {
                        delay(args.first().jsonPrimitive.long.coerceIn(1, Int.MAX_VALUE.toLong()))
                        null
                    }
                    "codec", "runtimeData" -> {
                        val name = "$method-$id"
                        provideCodec(args.single().jsonPrimitive.content, name)
                        JsonPrimitive(name)
                    }
                    "wasm" -> {
                        val key = "wasm-$id"
                        provideModule(args.single().jsonPrimitive.content, key)
                        JsonPrimitive(key)
                    }
                    "random" -> {
                        val size = args.first().jsonPrimitive.int
                        require(size >= 0)
                        val bytes = ByteArray(size)
                        random.nextBytes(bytes)
                        JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
                    }
                    "fs", "file", "watch", "sqliteImage", "memory", "mount" -> files.perform(method, args)
                    "sqlite" -> sqlite.perform(id, args)
                    "sqliteAnswer" -> {
                        sqlite.answer(args)
                        null
                    }
                    "localStorage" -> localStorage?.perform(args, buffers) { output = listOf(it) }
                        ?: throw SecurityException("localStorage access denied")
                    "usage" -> options.processAccess.query(args.single().jsonPrimitive.content)
                    "processControl" -> options.processAccess.control(args)
                    "child" -> children?.perform(id, args) ?: throw SecurityException("Child process denied")
                    "terminal" -> terminal?.perform(args) ?: throw SecurityException("Terminal access denied")
                    "fatalReport" -> {
                        report.configure(args.single() as? JsonObject)
                        null
                    }
                    "worker" -> checkNotNull(workers).perform(scope, id, args, buffers) { packet ->
                        output = packet.buffers
                        packet.value
                    }
                    "context" -> checkNotNull(contexts).perform(args)
                    "testFile" -> testFiles?.perform(args) ?: throw SecurityException("Nested test file isolation denied")
                    "atomic" -> checkNotNull(workers).memory.atomic(args)
                    "socket" -> sockets?.perform(id, args) { socketAttempt(id, it) }
                        ?: throw SecurityException("Socket access denied")
                    "inspectorSocket" -> inspectorSockets?.perform(id, args) ?: throw SecurityException("Inspector access denied")
                    "websocket" -> webSockets?.perform(id, args) ?: throw SecurityException("WebSocket access denied")
                    "fetch", "fetchStream", "fetchWrite", "fetchRead", "fetchClose", "authorizeHttp" ->
                        http.perform(id, method, args) { requestSent(id) }
                    "call" -> {
                        val handler = options.functions[args.first().jsonPrimitive.content]
                            ?: error("Host function not registered")
                        withContext(Dispatchers.Default) {
                            handler(args[1].jsonArray)
                        }
                    }
                    else -> error("Unknown operation")
                }
                ensureActive()
                val response = buildJsonObject {
                    put("id", id)
                    if (result != null) put("result", result)
                    if (output.isNotEmpty()) put("binary", output.size)
                }
                // 同一串行调度器内连续发送，不能在二进制块与它们所属的回包之间挂起。
                for (bytes in output) port?.postMessage(Message.createArrayBufferMessage(bytes))
                port?.postMessage(Message.createStringMessage(response.toString()))
            } catch (error: Exception) {
                ensureActive()
                reply(id, error.message ?: "Host operation failed", hostErrorCode(method, args, error))
            } finally {
                jobs.remove(id)
            }
        }
    }

    // 回调通过原请求的进度通道返回。SQL 工作线程等待回复期间，消息调度器仍可接收回答和关闭请求。
    private fun sendSqliteCallback(event: JsonObject) {
        scope.launch {
            try {
                val message = buildJsonObject {
                    put("id", event.getValue("request"))
                    put("progress", event)
                }
                checkNotNull(port).postMessage(Message.createStringMessage(message.toString()))
            } catch (_: Exception) {
                sqlite.answer(JsonArray(listOf(event.getValue("sqliteCallback"), JsonNull)))
            }
        }
    }

    private fun requestSent(id: Long) {
        scope.launch {
            if (jobs.containsKey(id)) {
                val event = buildJsonObject {
                    put("id", id)
                    put("progress", "sent")
                }
                port?.postMessage(Message.createStringMessage(event.toString()))
            }
        }
    }

    // 监听器能在 connectionAttempt 内取消。等待脚本处理完本轮事件后才拨号，取消或会话关闭会一并中断等待。
    private suspend fun socketAttempt(id: Long, attempt: SessionSockets.ConnectionAttempt) = withContext(dispatcher) {
        ensureActive()
        val confirm = if (attempt.failure == null) CompletableDeferred<Boolean>() else null
        val event = buildJsonObject {
            put("id", id)
            put("progress", buildJsonObject {
                put("address", attempt.address.socketAddressText)
                put("family", attempt.family)
                put("multiple", attempt.multiple)
                if (attempt.timeout) put("timeout", true)
                if (confirm != null) put("confirm", true)
                attempt.failure?.let { put("code", socketError(it) ?: "ERR_NETWORK_IO") }
            })
        }
        if (confirm != null) attempts[id] = confirm
        try {
            checkNotNull(port).postMessage(Message.createStringMessage(event.toString()))
            if (confirm?.await() == false) attempt.skip()
        } finally {
            attempts.remove(id)
        }
    }

    private fun reply(id: Long, error: String, code: String? = null) {
        val response = buildJsonObject {
            put("id", id)
            put("error", error)
            if (code != null) put("code", code)
        }
        port?.postMessage(Message.createStringMessage(response.toString()))
    }

    @Synchronized
    override fun close() {
        scope.cancel()
        sqlite.close()
        testFiles?.close()
        contexts?.close()
        workers?.close()
        files.close()
        children?.close()
        terminal?.close()
        http.close()
        sockets?.close()
        inspectorSockets?.close()
        webSockets?.close()
        port?.close()
    }
}
