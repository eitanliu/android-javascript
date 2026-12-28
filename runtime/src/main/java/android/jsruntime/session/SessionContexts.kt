package android.jsruntime.session

import androidx.concurrent.futures.await
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import androidx.javascriptengine.Message
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/**
 * 每个父会话独占一组按需创建的系统 isolate。子实例不安装运行库、附件或宿主函数。
 * 首次求值可指定私有词法标识来接收字符串端口。子端安装 onmessage 后方可发送，关闭时丢弃积压数据并唤醒等待者。
 * 同一编号按调用顺序求值。普通脚本异常保留上下文，超时或取消销毁正在执行的实例，关闭父会话时释放所有实例。
 */
class SessionContexts(private val sandbox: JavaScriptSandbox, create: () -> JavaScriptIsolate) : AutoCloseable {
    class Failure(val code: String, message: String) : IllegalStateException(message)

    private class DataPort(sandbox: JavaScriptSandbox, isolate: JavaScriptIsolate) : AutoCloseable {
        val inbox = Channel<String>(Channel.UNLIMITED)
        private val executor = Dispatchers.Default.limitedParallelism(1).asExecutor()
        val port = if (sandbox.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_MESSAGE_PORTS)) {
            isolate.createMessageChannel("context", executor) { message ->
                // 子端字符串只进入当前上下文的队列，不解码为宿主操作或二进制附件。
                if (message.type == Message.TYPE_STRING) inbox.trySend(message.string)
            }
        } else throw Failure("ERR_VM_CONTEXT_PORT_UNAVAILABLE", "Message ports unsupported")

        override fun close() {
            inbox.cancel()
            port.close()
        }
    }

    private class Entry(val isolate: JavaScriptIsolate) : AutoCloseable {
        val mutex = Mutex()
        var initialized = false
        var data: DataPort? = null

        override fun close() {
            try {
                data?.close()
            } finally {
                isolate.close()
            }
        }
    }

    private val entries = mutableMapOf<JsonPrimitive, Entry>()
    private var open: (() -> JavaScriptIsolate)? = create

    @Synchronized
    private fun acquire(id: JsonPrimitive): Entry {
        val create = checkNotNull(open) { "Session closed" }
        entries[id]?.let { return it }
        val entry = Entry(create())
        entries[id] = entry
        try {
            entry.isolate.addOnTerminatedCallback(Dispatchers.Default.asExecutor()) { release(id, entry) }
        } catch (failure: Throwable) {
            release(id, entry)
            throw failure
        }
        return entry
    }

    private fun release(id: JsonPrimitive, expected: Entry? = null) {
        val entry = synchronized(this) {
            if (expected != null && entries[id] !== expected) return
            entries.remove(id)
        }
        entry?.close()
    }

    private fun closed(): Nothing = throw Failure("ERR_VM_CONTEXT_CLOSED", "Context closed")

    @Synchronized
    private fun dataPort(id: JsonPrimitive): DataPort {
        val entry = entries[id] ?: closed()
        return entry.data ?: throw Failure("ERR_VM_CONTEXT_PORT_UNAVAILABLE", "Context has no message port")
    }

    // 发送与释放在同一临界区中提交。接收等待不占用脚本执行锁，子脚本可以等待父端回信。
    @Synchronized
    private fun send(id: JsonPrimitive, value: JsonPrimitive): JsonPrimitive {
        require(value.isString)
        dataPort(id).port.postMessage(Message.createStringMessage(value.content))
        return JsonNull
    }

    private suspend fun receive(id: JsonPrimitive): JsonPrimitive {
        val data = dataPort(id)
        val payload = data.inbox.receiveCatching().getOrNull() ?: closed()
        synchronized(this) {
            if (entries[id]?.data !== data) closed()
        }
        return JsonPrimitive(payload)
    }

    // 每次提交都与关闭操作互斥。等待结果时释放组锁，其他编号和主动关闭无须等脚本结束。
    private suspend fun evaluate(id: JsonPrimitive, entry: Entry, source: String): String {
        val pending = synchronized(this) {
            if (entries[id] !== entry) closed()
            entry.isolate.evaluateJavaScriptAsync(source)
        }
        return pending.await()
    }

    suspend fun perform(args: JsonArray): JsonPrimitive {
        val id = args[1].jsonPrimitive
        require(id != JsonNull)
        when (args.first().jsonPrimitive.content) {
            "send" -> return send(id, args[2].jsonPrimitive)
            "receive" -> return receive(id)
            "close" -> {
                release(id)
                return JsonNull
            }
            "evaluate" -> Unit
            else -> error("Unknown context operation")
        }
        val source = args[2].jsonPrimitive
        val timeout = args[3].jsonPrimitive.long
        require(source.isString && timeout >= 0)
        val binding = args.getOrNull(4)?.jsonPrimitive?.takeUnless { it == JsonNull }?.let {
            require(it.isString && it.content.matches(Regex("__vmPort[A-Za-z0-9_$]+")))
            it.content
        }
        val entry = acquire(id)
        return entry.mutex.withLock {
            if (entry.initialized && binding != null) {
                throw Failure("ERR_VM_CONTEXT_PORT_UNAVAILABLE", "Context already initialized")
            }
            try {
                if (!entry.initialized) {
                    val start = if (binding == null) {
                        "(() => {"
                    } else {
                        synchronized(this) {
                            if (entries[id] !== entry) closed()
                            entry.data = DataPort(sandbox, entry.isolate)
                        }
                        // 顶层 let 不成为 globalThis 属性。标识经过校验，消息内容只通过端口传递。
                        "let $binding; (async () => { $binding = await android.getNamedPort('context');"
                    }
                    evaluate(
                        id,
                        entry,
                        """
                        $start
                          Reflect.deleteProperty(globalThis, 'android')
                          if (globalThis.android) {
                            Reflect.defineProperty(globalThis, 'android', { value: undefined })
                          }
                          if (globalThis.android) {
                            for (const name of ['getNamedPort', 'consumeNamedDataAsArrayBuffer']) {
                              Reflect.defineProperty(globalThis.android, name, { value: undefined })
                            }
                          }
                          return ''
                        })()
                        """.trimIndent(),
                    )
                    entry.initialized = true
                }
                val result = if (timeout == 0L) {
                    evaluate(id, entry, source.content)
                } else {
                    withTimeoutOrNull(timeout) {
                        evaluate(id, entry, source.content)
                    } ?: throw Failure("ERR_SCRIPT_EXECUTION_TIMEOUT", "Script execution timed out after ${timeout}ms")
                }
                JsonPrimitive(result)
            } catch (failure: Exception) {
                if (!entry.initialized || failure is CancellationException || failure is Failure ||
                    failure is IsolateTerminatedException
                ) {
                    release(id, entry)
                }
                if (failure is IsolateTerminatedException) {
                    throw Failure("ERR_VM_CONTEXT_CLOSED", failure.message ?: "Context terminated")
                }
                throw failure
            }
        }
    }

    override fun close() {
        val active = synchronized(this) {
            open = null
            entries.values.toList().also { entries.clear() }
        }
        active.forEach { it.close() }
    }
}
