package android.jsruntime.compat

import android.content.Context
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.bridge.InspectorLoopbackClient
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.storage.FileAccess
import android.util.Base64
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext

/** 单个对照用例拥有独立的临时目录。特定权限只交给匹配的用例，批次执行器负责清理目录。 */
class CompatibilityCase(
    val context: Context,
    val runtime: JavaScriptRuntime,
    val test: JsonObject,
    val directory: File,
) {
    val fixtures = test["fixtures"]?.jsonArray.orEmpty()
    val mode = test.getValue("mode").jsonPrimitive.content
    val id = test.getValue("id").jsonPrimitive.content
    val timeoutMillis get() = test.getValue("timeoutMs").jsonPrimitive.long
    val source get() = test.getValue("source").jsonPrimitive.content

    suspend fun execute(): JsonObject {
        when (mode) {
            "app-current-priority", "app-current-identity" -> return processCheck()
            "worker-files" -> return workerDirectory()
        }
        for (entry in fixtures) {
            val file = directory.resolve(entry.jsonObject.getValue("path").jsonPrimitive.content).canonicalFile
            check(file.startsWith(directory.canonicalFile))
            file.parentFile?.mkdirs()
            file.writeBytes(Base64.decode(entry.jsonObject.getValue("base64").jsonPrimitive.content, Base64.DEFAULT))
        }
        when (mode) {
            "web-storage" -> return webStorage()
            "certificate-exchange" -> return certificateExchange()
            "inspector-loopback" -> return inspector()
        }
        networkFixture()?.let { return it }
        val options = sessionOptions()
        val value = withTimeout(timeoutMillis) {
            runtime.openSession(options).use { it.execute(source) }
        }
        return Json.parseToJsonElement(value).jsonObject
    }

    private suspend fun sessionOptions(): SessionOptions {
        val modules = if (test.getValue("npm").jsonPrimitive.boolean) {
            NodeProject.load(context.assets, "npm-fixture/project")
        } else emptyMap()
        val scripts = scriptProcesses()
        val appUsage = mode == "app-usage" && id == "behavior/review-platform-app-usage"
        return SessionOptions(
            modules = modules,
            memoryFileSystem = mode == "memory",
            pseudoTerminal = mode == "pty" && id in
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
                id == "integration/parity-memory-v8-coverage"
            ) "coverage" else null,
            allowWorkerInspector = if (mode == "worker-inspector" &&
                id == "integration/parity-inspector-worker"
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
                mode == "bound-socket" && id == "integration/review-bound-socket" ->
                    SocketAccess(boundSockets = List(4) { ListenEndpoint(0) })
                mode == "loopback" -> SocketAccess(
                    listeners = setOf(ListenEndpoint(0)),
                    datagramListeners = setOf(ListenEndpoint(0)),
                )
                mode == "https-listener-loopback" -> {
                    check(id == "behavior/http-review-secure-listener")
                    SocketAccess(
                        listeners = setOf(ListenEndpoint(0, host = "127.0.0.1", tlsContext = SSLContext.getDefault())),
                    )
                }
                else -> null
            },
        )
    }

    private suspend fun workerDirectory(): JsonObject {
        check(id == "integration/worker-directory" && fixtures.isEmpty())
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
        val value = withTimeout(timeoutMillis) {
            runtime.openSession(options).use { it.execute(source) }
        }
        val record = Json.parseToJsonElement(value).jsonObject
        if (record.getValue("status").jsonPrimitive.content == "pass") {
            check(approved.get() && directory.resolve("sample.bin").readText() == "父子")
        }
        return record
    }

    private suspend fun webStorage(): JsonObject {
        check(id == "integration/web-storage-persistent" && fixtures.isEmpty())
        check(test.getValue("experimentalWebStorage").jsonPrimitive.boolean)
        val stages = test.getValue("stages").jsonArray
        check(stages.size == 4)
        val storage = SessionOptions(
            experimentalWebStorage = true,
            localStorageFile = directory.resolve("local-storage.db"),
        )
        return withTimeout(timeoutMillis) {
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

    private suspend fun certificateExchange(): JsonObject {
        check(id == "behavior/crypto-rsa-exchange" && fixtures.isEmpty())
        return withTimeout(timeoutMillis) {
            val exchange = CertificateExchange(context)
            val value = runtime.openSession(exchange.options).use { session ->
                session.execute(source)
            }
            val result = Json.parseToJsonElement(value).jsonObject
            if (result.getValue("status").jsonPrimitive.content != "pass") return@withTimeout result
            exchange.verify(result.getValue("value").jsonPrimitive.content)
            JsonObject(result + ("value" to JsonPrimitive("ok")))
        }
    }

    private suspend fun inspector(): JsonObject {
        check(id == "behavior/inspector-loopback")
        val value = withTimeout(timeoutMillis) {
            InspectorLoopbackClient().use { client ->
                val options = SessionOptions(
                    inspectorLoopbackPort = 0,
                    functions = mapOf("resumeInspector" to client::resume),
                )
                runtime.openSession(options).use { session ->
                    session.execute(source)
                }
            }
        }
        return Json.parseToJsonElement(value).jsonObject
    }
}
