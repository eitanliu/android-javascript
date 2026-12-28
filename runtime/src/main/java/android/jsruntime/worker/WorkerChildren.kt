package android.jsruntime.worker

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptSession
import android.jsruntime.WorkerInspectorRequest
import android.jsruntime.worker.SessionWorkers.Environment
import android.jsruntime.worker.SessionWorkers.Packet
import android.jsruntime.worker.SessionWorkers.Pipe
import android.jsruntime.worker.SessionWorkers.Routes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/** 管理当前会话直接创建的 Worker。调用由桥接协程串行发起，任务结束时关闭相应的输入和消息队列。 */
class WorkerChildren(
    private val memory: WorkerMemory,
    private val routes: Routes,
    allowWorkerInspector: ((WorkerInspectorRequest) -> Boolean)?,
    open: suspend (Pipe) -> JavaScriptSession,
) : AutoCloseable {
    @Volatile
    private var openSession: (suspend (Pipe) -> JavaScriptSession)? = open
    @Volatile
    private var inspectorPolicy = allowWorkerInspector
    private val children = mutableMapOf<Long, Pipe>()

    fun start(
        scope: CoroutineScope,
        id: Long,
        options: JsonObject,
        buffers: List<ByteArray>,
        loader: Boolean,
        share: (JsonObject) -> Environment,
    ) {
        val policy = inspectorPolicy
        val allowInspector = !loader && policy != null && policy(
            WorkerInspectorRequest(
                threadId = options.getValue("threadId").jsonPrimitive.long,
                entry = options.getValue("entry").jsonPrimitive.content,
                evaluate = options.getValue("evaluate").jsonPrimitive.boolean,
                name = options.getValue("name").jsonPrimitive.content,
            ),
        )
        val shared = if (options["shareEnv"] == JsonPrimitive(true)) share(options) else null
        val pipe = Pipe(memory, routes, shared, options, buffers, allowInspector, loader)
        children[id] = pipe
        var status = 1
        pipe.job = scope.launch {
            try {
                val open = openSession ?: throw CancellationException("Session closed")
                open(pipe).use { worker ->
                    pipe.emit("online", loop = pipe.startupLoop)
                    status = try {
                        worker.evaluate("startWorker()").toInt()
                    } catch (exit: JavaScriptExitException) {
                        exit.exitCode
                    }
                }
            } catch (error: Exception) {
                // 宿主策略抛出的异常属于启动失败。只有实际取消 Worker 任务时才省略错误通知。
                currentCoroutineContext().ensureActive()
                pipe.emit("error", JsonPrimitive(error.message ?: "Worker failed"))
            }
        }
        pipe.job.invokeOnCompletion {
            routes.remove(pipe.threadId)
            pipe.input.cancel()
            pipe.stdin.cancel()
            pipe.inspector?.cancel()
            pipe.emit("exit", JsonPrimitive(status))
            pipe.output.close()
        }
    }

    fun inspectorReply(args: JsonArray) {
        val pipe = children[args[1].jsonPrimitive.long] ?: return
        val channel = pipe.inspector ?: throw SecurityException("Worker inspection denied")
        channel.trySend(args[2].jsonObject)
    }

    suspend fun read(id: Long): Packet {
        val pipe = checkNotNull(children[id])
        val packet = pipe.output.receive()
        if (packet.value["event"] != JsonPrimitive("exit")) return packet
        children.remove(id)
        return Packet(JsonObject(packet.value + ("memory" to memory.finish(pipe.links))))
    }

    fun post(args: JsonArray, buffers: List<ByteArray>): JsonElement {
        val pipe = children[args[1].jsonPrimitive.long] ?: return JsonNull
        val data = memory.deliver(args[2].jsonObject, pipe.links)
        pipe.input.trySend(Packet(data, buffers))
        return data["memory"] ?: JsonNull
    }

    fun terminate(id: Long) {
        children[id]?.job?.cancel()
    }

    suspend fun write(id: Long, buffers: List<ByteArray>) {
        val pipe = children[id] ?: return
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

    // 启动函数持有完整的项目快照。取消会话协程后立即断开引用，不等待系统释放端口和回调。
    override fun close() {
        openSession = null
        inspectorPolicy = null
    }
}
