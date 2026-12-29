package android.jsruntime.session

import android.content.Context
import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.bridge.HostBridge
import android.jsruntime.worker.SessionWorkers
import androidx.concurrent.futures.await
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/** 持有单个 isolate 及其消息桥。求值串行执行，取消、退出和关闭会释放同一组资源。 */
class IsolateSession(
    private val isolate: JavaScriptIsolate,
    private val options: SessionOptions,
    app: Context,
    private val workers: SessionWorkers,
    contexts: SessionContexts,
    private val testFiles: SessionTestFiles?,
    private val onClose: (IsolateSession) -> Unit,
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
            if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_PROVIDE_CONSUME_ARRAY_BUFFER) &&
                sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_WASM_COMPILATION)
            ) {
                isolate.provideNamedData(name, RuntimeAssets.load(context.assets, resource))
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
            val system = sessionEnvironment(
                options = options,
                id = id,
                worker = workers.parent?.startup,
                testFileIsolation = testFiles != null,
                command = command,
                bridge = bridge,
                boundSockets = boundSockets,
                wasmCodecs = wasmCodecs,
            )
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
