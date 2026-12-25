package com.eitanliu.javascript

import androidx.concurrent.futures.await
import androidx.javascriptengine.IsolateTerminatedException
import androidx.javascriptengine.JavaScriptIsolate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/**
 * 每个父会话独占一组按需创建的系统 isolate。子实例只运行字符串脚本，不安装运行库、命名端口、附件或宿主函数。
 * 同一编号按调用顺序求值。普通脚本异常保留上下文，超时或取消销毁正在执行的实例，关闭父会话时释放所有实例。
 */
class SessionContexts(create: () -> JavaScriptIsolate) : AutoCloseable {
    class Failure(val code: String, message: String) : IllegalStateException(message)

    private class Entry(val isolate: JavaScriptIsolate) {
        val mutex = Mutex()
        var initialized = false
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
        entry?.isolate?.close()
    }

    // 每次提交都与关闭操作互斥。等待结果时释放组锁，其他编号和主动关闭无须等脚本结束。
    private suspend fun evaluate(id: JsonPrimitive, entry: Entry, source: String): String {
        val pending = synchronized(this) {
            if (entries[id] !== entry) throw Failure("ERR_VM_CONTEXT_CLOSED", "Context closed")
            entry.isolate.evaluateJavaScriptAsync(source)
        }
        return pending.await()
    }

    suspend fun perform(args: JsonArray): JsonPrimitive {
        val id = args[1].jsonPrimitive
        require(id != JsonNull)
        when (args.first().jsonPrimitive.content) {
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
        val entry = acquire(id)
        return entry.mutex.withLock {
            try {
                if (!entry.initialized) {
                    // 不给子实例创建任何通道或命名数据，同时移除系统提供程序预装的 android 入口。
                    evaluate(
                        id,
                        entry,
                        """
                        (() => {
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
        active.forEach { it.isolate.close() }
    }
}
