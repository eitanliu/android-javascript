package android.jsruntime.compat

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.bridge.InspectorLoopbackClient
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.jsruntime.net.http.httpUpgradeModes
import android.jsruntime.net.http.runEventSourceLoopback
import android.jsruntime.net.http.runHttp2Limit
import android.jsruntime.net.http.runHttpLifecycle
import android.jsruntime.net.http.runHttpUpgradeLoopback
import android.jsruntime.net.http.runTlsFamily
import android.jsruntime.net.runDatagramReview
import android.jsruntime.net.runDnsReview
import android.jsruntime.net.tls.runTlsLoopback
import android.jsruntime.net.websocket.WebSocketAccess
import android.jsruntime.net.websocket.withWebSocketFixture
import android.jsruntime.process.ProcessAccess
import android.jsruntime.process.ProcessControlService
import android.jsruntime.process.ScriptCommand
import android.jsruntime.storage.FileAccess
import android.os.Build
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import androidx.javascriptengine.IsolateTerminatedException
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext

class NodeCompatibilityTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 普通仪器测试检查系统引擎可用。控制端传入批次时每例新建会话，逐条落盘以便定位异常退出。
    @Test
    fun executeSuite() = runBlocking(Dispatchers.IO) {
        val ticket = InstrumentationRegistry.getArguments().getString("nodeCompatibility")?.let(UUID::fromString)
        JavaScriptRuntime.connect(context).use { runtime ->
            if (ticket == null) {
                runtime.openSession().use { session ->
                    assertEquals("a/c", session.execute("require('node:path').posix.join('a','b','../c')"))
                }
                return@use
            }
            val input = File(context.cacheDir, "node-compat-$ticket")
            val output = File(context.cacheDir, "node-compat-$ticket.out")
            val metadata = buildJsonObject {
                put("platform", "android")
                put("arch", Build.SUPPORTED_ABIS.first())
                put("sdk", Build.VERSION.SDK_INT)
                put("runtimeVersion", JavaScriptRuntime.inspect(context).version)
            }
            output.bufferedWriter().use { writer ->
                fun emit(record: JsonObject) {
                    writer.write(record.toString())
                    writer.newLine()
                    writer.flush()
                }
                emit(metadata)
                input.bufferedReader().use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        val test = Json.parseToJsonElement(line).jsonObject
                        val id = test.getValue("id").jsonPrimitive.content
                        emit(buildJsonObject {
                            put("id", id)
                            put("started", true)
                        })
                        val started = SystemClock.elapsedRealtime()
                        val result = runCase(runtime, test)
                        emit(buildJsonObject {
                            put("id", id)
                            put("durationMs", SystemClock.elapsedRealtime() - started)
                            for ((key, value) in result) put(key, value)
                        })
                        // 引擎异常可能使整个连接失效。先交付当前失败，剩余用例由控制端使用独立连接执行。
                        when (result["status"]?.jsonPrimitive?.content) {
                            "timeout", "crash", "error" -> break
                        }
                    }
                }
            }
        }
    }

    // 拒绝端口只绑定不监听。两个地址由本例持有到脚本完成，避免空闲端口被其他服务占用。
    private suspend fun withTcpPair(accepting: Boolean, block: suspend (Int) -> String) = Socket().use { ipv6 ->
        ipv6.bind(InetSocketAddress("::1", 0))
        val port = ipv6.localPort
        val ipv4 = InetAddress.getByName("127.0.0.1")
        if (accepting) {
            ServerSocket(port, 1, ipv4).use { block(port) }
        } else {
            Socket().use { refused ->
                refused.bind(InetSocketAddress(ipv4, port))
                block(port)
            }
        }
    }

    private suspend fun runTcpFamily(runtime: JavaScriptRuntime, source: String) = withTcpPair(true) { fallback ->
        withTcpPair(false) { rejected ->
            val endpoints = buildSet {
                for (port in listOf(fallback, rejected)) {
                    for (host in listOf("localhost", "::1", "127.0.0.1")) {
                        add(SocketEndpoint(host, port, Transport.TCP))
                    }
                }
            }
            val options = SessionOptions(socketAccess = SocketAccess(endpoints = endpoints))
            runtime.openSession(options).use { session ->
                session.execute("const familyFixturePorts = [$fallback, $rejected]\n$source")
            }
        }
    }

    // 只执行 APK 内置的固定原值脚本。控制端不提供代码、目标身份、模块或环境变量。
    private suspend fun currentIdentity(runtime: JavaScriptRuntime): JsonObject {
        val access = ProcessAccess(identity = true, changeIdentity = true)
        val before = access.identitySnapshot()
        val uid = before.getValue("uid").jsonPrimitive.int
        val gid = before.getValue("gid").jsonPrimitive.int
        if (uid <= 0 || gid <= 0 || uid != before.getValue("euid").jsonPrimitive.int ||
            gid != before.getValue("egid").jsonPrimitive.int
        ) {
            return buildJsonObject {
                put("status", "skip")
                put("reason", "Expected matching non-root credentials")
            }
        }
        val source = context.assets.open("system-only/process-current-identity.js").bufferedReader().use { it.readText() }
        val result = try {
            runtime.openSession(SessionOptions(processAccess = access)).use { it.execute(source) }
        } finally {
            check(access.identitySnapshot() == before) { "Application credentials changed" }
        }
        check(result == "ok") { "Incomplete identity verification" }
        return buildJsonObject {
            put("status", "pass")
            put("returnType", "string")
            put("value", result)
            put("exitCode", 0)
            put("stdout", "")
            put("stderr", "")
        }
    }

    // 只向独立测试服务发送空事务。宿主与服务分别核对自己的原值，主测试进程不取得调度写权限。
    private suspend fun currentPriority(): JsonObject {
        val host = Process.myPid()
        val original = Process.getThreadPriority(host)
        val service = CompletableDeferred<IBinder>()
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                service.complete(binder)
            }

            override fun onServiceDisconnected(name: ComponentName) {
                service.completeExceptionally(IllegalStateException("Priority test service disconnected"))
            }
        }
        val intent = Intent(context, ProcessControlService::class.java)
        check(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        try {
            val binder = withTimeout(10000) { service.await() }
            check(binder.transact(ProcessControlService.CHECK_CURRENT_PRIORITY, data, reply, 0))
            val pid = reply.readInt()
            val before = reply.readInt()
            val after = reply.readInt()
            val result = reply.readString()
            check(pid > 0 && pid != host) { "Expected an independent test process" }
            check(before == after) { "Test process priority changed" }
            check(result == "ok") { "Priority verification failed: $result" }
            return buildJsonObject {
                put("status", "pass")
                put("returnType", "string")
                put("value", result)
                put("exitCode", 0)
                put("stdout", "")
                put("stderr", "")
            }
        } finally {
            reply.recycle()
            data.recycle()
            context.unbindService(connection)
            check(Process.getThreadPriority(host) == original) { "Instrumentation process priority changed" }
        }
    }

    private suspend fun runCase(runtime: JavaScriptRuntime, test: JsonObject): JsonObject {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "node-case").toFile()
        try {
            val fixtures = test["fixtures"]?.jsonArray.orEmpty()
            val mode = test.getValue("mode").jsonPrimitive.content
            if (mode == "app-current-priority") {
                check(test.keys == setOf("id", "mode") && test.getValue("id").jsonPrimitive.content == "behavior/process-current-priority")
                return currentPriority()
            }
            if (mode == "app-current-identity") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/process-current-identity" && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { currentIdentity(runtime) }
            }
            if (mode == "worker-files") {
                check(test.getValue("id").jsonPrimitive.content == "integration/worker-directory" && fixtures.isEmpty())
                val entry = context.assets.open("system-only/worker-directory.cjs").bufferedReader().use { it.readText() }
                val approved = AtomicBoolean()
                val options = SessionOptions(
                    fileAccess = FileAccess(directory, writable = true),
                    workerFileAccess = { worker ->
                        if (worker.evaluate && worker.threadId > 0 && worker.entry == entry &&
                            worker.name == "file-peer" && worker.arguments == listOf("sample.bin") &&
                            approved.compareAndSet(false, true)
                        ) FileAccess(directory, writable = true) else null
                    },
                )
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    runtime.openSession(options).use { it.execute(test.getValue("source").jsonPrimitive.content) }
                }
                val record = Json.parseToJsonElement(value).jsonObject
                if (record.getValue("status").jsonPrimitive.content == "pass") {
                    check(approved.get() && directory.resolve("sample.bin").readText() == "父子")
                }
                return record
            }
            for (entry in fixtures) {
                val file = directory.resolve(entry.jsonObject.getValue("path").jsonPrimitive.content).canonicalFile
                check(file.startsWith(directory.canonicalFile))
                file.parentFile?.mkdirs()
                file.writeBytes(Base64.decode(entry.jsonObject.getValue("base64").jsonPrimitive.content, Base64.DEFAULT))
            }
            if (mode == "web-storage") {
                check(test.getValue("id").jsonPrimitive.content == "integration/web-storage-persistent" && fixtures.isEmpty())
                check(test.getValue("experimentalWebStorage").jsonPrimitive.boolean)
                val stages = test.getValue("stages").jsonArray
                check(stages.size == 4)
                val storage = SessionOptions(
                    experimentalWebStorage = true,
                    localStorageFile = directory.resolve("local-storage.db"),
                )
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    var result = JsonObject(emptyMap())
                    for ((index, stage) in stages.withIndex()) {
                        val record = runtime.openSession(storage).use { session -> session.execute(stage.jsonPrimitive.content) }
                        result = Json.parseToJsonElement(record).jsonObject
                        if (result.getValue("status").jsonPrimitive.content != "pass") return@withTimeout result
                        check(result.getValue("returnType").jsonPrimitive.content == "string" &&
                            result.getValue("value").jsonPrimitive.content == "ok" &&
                            result.getValue("stdout").jsonPrimitive.content.isEmpty() &&
                            result.getValue("stderr").jsonPrimitive.content.isEmpty() &&
                            result.getValue("exitCode").jsonPrimitive.int == 0
                        ) { "Unexpected Web Storage result in stage $index" }
                    }
                    result
                }
            }
            if (mode == "certificate-exchange") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/crypto-rsa-exchange" && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    val exchange = CertificateExchange(context)
                    val value = runtime.openSession(exchange.options).use { session ->
                        session.execute(test.getValue("source").jsonPrimitive.content)
                    }
                    val result = Json.parseToJsonElement(value).jsonObject
                    if (result.getValue("status").jsonPrimitive.content != "pass") return@withTimeout result
                    exchange.verify(result.getValue("value").jsonPrimitive.content)
                    JsonObject(result + ("value" to JsonPrimitive("ok")))
                }
            }
            if (mode == "inspector-loopback") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/inspector-loopback")
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    InspectorLoopbackClient().use { client ->
                        val options = SessionOptions(
                            inspectorLoopbackPort = 0,
                            functions = mapOf("resumeInspector" to client::resume),
                        )
                        runtime.openSession(options).use { session ->
                            session.execute(test.getValue("source").jsonPrimitive.content)
                        }
                    }
                }
                return Json.parseToJsonElement(value).jsonObject
            }
            if (mode == "tls-loopback") {
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runTlsLoopback(runtime, test) }
            }
            if (mode == "http2-limit-loopback") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/returned-secure-limit" && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runHttp2Limit(runtime, test) }
            }
            if (mode == "secure-limit-loopback") {
                check(test.getValue("id").jsonPrimitive.content in setOf(
                    "behavior/http-receivers-https", "behavior/http-receivers-tls",
                ) && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runHttp2Limit(runtime, test) }
            }
            if (mode == "tls-family-loopback") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/http-receivers-tls-attempts" && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runTlsFamily(runtime, test) }
            }
            if (mode == "dns-review-loopback") {
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runDnsReview(runtime, test, directory) }
            }
            if (mode == "dns-local-service") {
                check(test.getValue("id").jsonPrimitive.content == "integration/dns-local-service")
                // 只授权系统 hosts 明确列出的回环地址，脚本没有文件、套接字连接或通用解析权限。
                val hosts = File("/system/etc/hosts")
                val localhost = Regex("""^\s*127\.0\.0\.1\s+localhost(?:\s|$)""")
                val mapped = hosts.canRead() && hosts.useLines { lines -> lines.any(localhost::containsMatchIn) }
                val access = if (mapped) SocketAccess(lookups = setOf("127.0.0.1")) else null
                val source = test.getValue("source").jsonPrimitive.content
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                        session.execute("const serviceFixtureMapped = $mapped\n$source")
                    }
                }
                return Json.parseToJsonElement(value).jsonObject
            }
            if (mode == "tcp-family-loopback") {
                check(test.getValue("id").jsonPrimitive.content == "behavior/returned-tcp-family" && fixtures.isEmpty())
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    runTcpFamily(runtime, test.getValue("source").jsonPrimitive.content)
                }
                return Json.parseToJsonElement(value).jsonObject
            }
            if (mode == "dgram-review-loopback") {
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runDatagramReview(runtime, test) }
            }
            if (mode == "http-lifecycle-loopback") {
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runHttpLifecycle(runtime, test) }
            }
            if (mode == "event-source-loopback") {
                check(test.getValue("id").jsonPrimitive.content == "integration/event-source-loopback" && fixtures.isEmpty())
                return withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) { runEventSourceLoopback(runtime, test) }
            }
            if (mode == "http-upgrade-loopback") {
                val id = test.getValue("id").jsonPrimitive.content
                val scenario = httpUpgradeModes.single { id == "integration/http-switch-$it" }
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    runHttpUpgradeLoopback(runtime, scenario, test.getValue("source").jsonPrimitive.content)
                }
                return Json.parseToJsonElement(value).jsonObject
            }
            if (mode == "websocket-loopback") {
                check(test.getValue("id").jsonPrimitive.content in setOf(
                    "behavior/websocket-loopback", "behavior/global-websocket-loopback",
                ))
                val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                    withWebSocketFixture { origin ->
                        val options = SessionOptions(webSocketAccess = WebSocketAccess(setOf(origin)))
                        runtime.openSession(options).use { session ->
                            val source = test.getValue("source").jsonPrimitive.content
                            session.execute("const webSocketFixtureOrigin = '$origin'\n$source")
                        }
                    }
                }
                return Json.parseToJsonElement(value).jsonObject
            }
            val modules = if (test.getValue("npm").jsonPrimitive.boolean) {
                NodeProject.load(context.assets, "npm-fixture/project")
            } else emptyMap()
            // 仅允许脚本命令用例启动各自的 CommonJS 样本，不授权系统命令和运行期磁盘访问。
            val scripts = if (mode == "fork") {
                val name = when (test.getValue("id").jsonPrimitive.content) {
                    "integration/fork-child" -> "child"
                    "integration/fork-tail" -> "tail"
                    "integration/fork-advanced" -> "advanced"
                    "integration/fork-cluster" -> "cluster"
                    else -> error("Unknown fork case")
                }
                val file = "$name.cjs"
                check(fixtures.single().jsonObject.getValue("path").jsonPrimitive.content == file)
                val project = mapOf(file to directory.resolve(file).readText())
                val arguments = if (name == "advanced") listOf("./$file") else listOf("./$file", "ping")
                val environment = mapOf("FORK_TEST" to name)
                val serialization = if (name == "advanced") "advanced" else "json"
                val clusterId = if (name == "cluster") 1 else null
                runtime.scriptProcesses { request ->
                    if (request.file == "/android-javascript" && request.arguments == arguments &&
                        request.cwd == "/" && request.environment == environment && !request.detached &&
                        request.stdio == listOf("pipe", "pipe", "pipe", "ipc") && request.ipc &&
                        request.serialization == serialization && request.clusterId == clusterId
                    ) {
                        ScriptCommand(arguments = arguments, modules = project, environment = environment, ipc = true)
                    } else null
                }
            } else if (mode == "script-command") {
                val project = NodeProject.load(directory)
                val id = test.getValue("id").jsonPrimitive.content
                val permitted = when (id) {
                    "behavior/process-script-no-warnings" -> listOf("--no-warnings", "process-warnings.cjs")
                    "behavior/process-commonjs-entry" -> listOf("process-main.cjs")
                    "behavior/process-child-spawn" -> listOf("process-probe.cjs", "spawn")
                    "behavior/process-promisified-exec" -> listOf("process-probe.cjs", "exec")
                    "behavior/process-promisified-exec-file" -> listOf("process-probe.cjs", "execFile")
                    else -> error("Unknown script command case")
                }
                runtime.scriptProcesses { request ->
                    // 匹配 exec 产生的唯一固定命令。只交给 ScriptCommand，不启动 shell 或透传环境。
                    val approved = if (id == "behavior/process-promisified-exec") {
                        request.file == "/system/bin/sh" &&
                            request.arguments == listOf("-c", "node process-probe.cjs exec") &&
                            request.environment == mapOf("PATH" to "/")
                    } else {
                        request.file == "/android-javascript" && request.arguments == permitted && request.environment.isEmpty()
                    }
                    if (approved && request.cwd == "/" && !request.detached &&
                        request.stdio == listOf("pipe", "pipe", "pipe")
                    ) ScriptCommand(permitted, project) else null
                }
            } else null
            val appUsage = mode == "app-usage" && test.getValue("id").jsonPrimitive.content == "behavior/review-platform-app-usage"
            val options = SessionOptions(
                modules = modules,
                memoryFileSystem = mode == "memory",
                pseudoTerminal = mode == "pty" && test.getValue("id").jsonPrimitive.content in
                    setOf(
                        "behavior/parity-tty-loopback", "behavior/parity-tty-cancel",
                        "behavior/review-tty-input", "behavior/review-tty-output",
                        "behavior/review-iter-terminal",
                        "behavior/returned-terminal",
                    ),
                useNodeReleaseMetadata = mode == "node-release-metadata",
                noProcessWarnings = mode == "no-warnings",
                experimentalStreamIter = test["experimentalStreamIter"]?.jsonPrimitive?.boolean == true,
                experimentalVmModules = test["experimentalVmModules"]?.jsonPrimitive?.boolean == true,
                experimentalTestModuleMocks = test["experimentalTestModuleMocks"]?.jsonPrimitive?.boolean == true,
                experimentalEventSource = test["experimentalEventSource"]?.jsonPrimitive?.boolean == true,
                experimentalWebStorage = test["experimentalWebStorage"]?.jsonPrimitive?.boolean == true,
                coverageDirectory = if (mode == "memory" &&
                    test.getValue("id").jsonPrimitive.content == "integration/parity-memory-v8-coverage"
                ) "coverage" else null,
                allowWorkerInspector = if (mode == "worker-inspector" &&
                    test.getValue("id").jsonPrimitive.content == "integration/parity-inspector-worker"
                ) {
                    { worker -> worker.evaluate }
                } else null,
                processAccess = ProcessAccess(
                    identity = appUsage,
                    resources = appUsage || mode == "app-process-cpu" || mode == "app-main-thread-cpu",
                ),
                childProcessAccess = scripts,
                fileAccess = when {
                    mode == "script-command" || mode == "fork" -> null
                    mode == "links" -> FileAccess(directory, writable = true, links = true)
                    mode == "files" || fixtures.isNotEmpty() -> FileAccess(directory, writable = true)
                    else -> null
                },
                socketAccess = when {
                    mode == "bound-socket" && test.getValue("id").jsonPrimitive.content == "integration/review-bound-socket" ->
                        SocketAccess(boundSockets = List(4) { ListenEndpoint(0) })
                    mode == "loopback" -> SocketAccess(
                        listeners = setOf(ListenEndpoint(0)),
                        datagramListeners = setOf(ListenEndpoint(0)),
                    )
                    mode == "https-listener-loopback" -> {
                        check(test.getValue("id").jsonPrimitive.content == "behavior/http-review-secure-listener")
                        SocketAccess(
                            listeners = setOf(ListenEndpoint(0, host = "127.0.0.1", tlsContext = SSLContext.getDefault())),
                        )
                    }
                    else -> null
                },
            )
            val value = withTimeout(test.getValue("timeoutMs").jsonPrimitive.long) {
                runtime.openSession(options).use { it.execute(test.getValue("source").jsonPrimitive.content) }
            }
            return Json.parseToJsonElement(value).jsonObject
        } catch (exit: JavaScriptExitException) {
            return buildJsonObject {
                put("status", if (test["expectedExit"]?.jsonPrimitive?.int == exit.exitCode) "pass" else "fail")
                put("exitCode", exit.exitCode)
                put("stdout", "")
                put("stderr", "")
            }
        } catch (failure: Exception) {
            val status = when (failure) {
                is TimeoutCancellationException -> "timeout"
                is CancellationException -> throw failure
                is IsolateTerminatedException -> "crash"
                else -> "error"
            }
            return buildJsonObject {
                put("status", status)
                put("stdout", "")
                put("stderr", "")
                put("exitCode", JsonNull)
                put("error", buildJsonObject {
                    put("name", failure.javaClass.simpleName)
                    put("message", failure.message.orEmpty())
                })
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
