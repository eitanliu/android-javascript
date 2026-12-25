package com.eitanliu.javascript

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put

/**
 * 每个 Worker 使用独立的系统 isolate。子任务从属于父会话的桥接协程，取消时关闭 isolate 并唤醒消息接收方。
 * 消息使用端口可传输的序列化值，不在进程之间共享对象、宿主函数或文件句柄。
 */
class SessionWorkers(
    val parent: Pipe?,
    open: suspend (Pipe) -> JavaScriptSession,
) : AutoCloseable {
    @Volatile
    private var openSession: (suspend (Pipe) -> JavaScriptSession)? = open
    val memory = parent?.memory ?: WorkerMemory()

    class Packet(val value: JsonObject, val buffers: List<ByteArray> = emptyList())

    class Pipe(val memory: WorkerMemory, options: JsonObject, buffers: List<ByteArray>) {
        val links = mutableSetOf<String>()
        val startup = JsonObject(options - "data")
        var initial: Packet? = Packet(memory.deliver(options.getValue("data").jsonObject, links), buffers)
        val input = Channel<Packet>(Channel.UNLIMITED)
        val output = Channel<Packet>(Channel.UNLIMITED)
        // 仅在子会话请求读取后交付输入块，独立于 parentPort 消息。关闭会唤醒挂起的写入。
        val stdin = Channel<Packet>(Channel.RENDEZVOUS)
        lateinit var job: Job

        fun emit(event: String, data: JsonElement = JsonNull, buffers: List<ByteArray> = emptyList()) {
            val value = buildJsonObject {
                put("event", event)
                put("data", data)
            }
            output.trySend(Packet(value, buffers))
        }
    }

    private val children = mutableMapOf<Long, Pipe>()

    // 启动函数持有完整的项目快照。取消会话协程后立即断开引用，不等待系统释放端口和回调。
    override fun close() {
        openSession = null
    }

    // 与 HostBridge 共用串行调度器。通道接收会挂起协程，不阻塞其他会话或 terminate 消息。
    suspend fun perform(
        scope: CoroutineScope,
        id: Long,
        args: JsonArray,
        buffers: List<ByteArray>,
        deliver: (Packet) -> JsonElement,
    ): JsonElement {
        when (args.first().jsonPrimitive.content) {
            "start" -> {
                val pipe = Pipe(memory, JsonObject(args[1].jsonObject + ("threadId" to JsonPrimitive(id))), buffers)
                children[id] = pipe
                var status = 1
                pipe.job = scope.launch {
                    try {
                        val open = openSession ?: throw CancellationException("Session closed")
                        open(pipe).use { worker ->
                            pipe.emit("online")
                            status = worker.evaluate("startWorker()").toInt()
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: JavaScriptExitException) {
                        status = error.exitCode
                    } catch (error: Exception) {
                        pipe.emit("error", JsonPrimitive(error.message ?: "Worker failed"))
                    }
                }
                pipe.job.invokeOnCompletion {
                    pipe.input.cancel()
                    pipe.stdin.cancel()
                    pipe.emit("exit", JsonPrimitive(status))
                    pipe.output.close()
                }
            }
            "read" -> {
                val key = args[1].jsonPrimitive.long
                val pipe = checkNotNull(children[key])
                val packet = pipe.output.receive()
                val message = packet.value
                if (message["event"] == JsonPrimitive("exit")) {
                    children.remove(key)
                    return JsonObject(message + ("memory" to memory.finish(pipe.links)))
                }
                return deliver(packet)
            }
            "post" -> children[args[1].jsonPrimitive.long]?.let { pipe ->
                val data = memory.deliver(args[2].jsonObject, pipe.links)
                pipe.input.trySend(Packet(data, buffers))
                return data["memory"] ?: JsonNull
            }
            "terminate" -> children[args[1].jsonPrimitive.long]?.job?.cancel()
            "startup" -> {
                val pipe = checkNotNull(parent)
                val initial = checkNotNull(pipe.initial)
                pipe.initial = null
                return deliver(initial)
            }
            "receive" -> return deliver(checkNotNull(parent).input.receive())
            "stdinWrite" -> children[args[1].jsonPrimitive.long]?.let { pipe ->
                if (buffers.isEmpty()) {
                    pipe.stdin.close()
                } else {
                    try {
                        pipe.stdin.send(Packet(buildJsonObject {}, buffers))
                    } catch (_: CancellationException) {
                        // 子端不再读入时释放写回调；父会话自身取消仍须传播。
                        currentCoroutineContext().ensureActive()
                    }
                }
            }
            "stdinRead" -> {
                val packet = checkNotNull(parent).stdin.receiveCatching().getOrNull() ?: return JsonNull
                return deliver(packet)
            }
            "stdinClose" -> checkNotNull(parent).stdin.cancel()
            "stdout", "stderr" -> checkNotNull(parent).emit(args.first().jsonPrimitive.content, buffers = buffers)
            "send", "flush" -> {
                val pipe = checkNotNull(parent)
                val data = memory.deliver(args[1].jsonObject, pipe.links)
                if (args.first().jsonPrimitive.content == "send") pipe.emit("message", data, buffers)
                return data["memory"] ?: JsonNull
            }
            "failure" -> checkNotNull(parent).emit("error", args[1], buffers)
            else -> error("Unknown worker operation")
        }
        return JsonNull
    }
}
