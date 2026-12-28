package android.jsruntime.worker

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptSession
import android.jsruntime.WorkerFileRequest
import android.jsruntime.WorkerInspectorRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * 每个 Worker 使用独立的系统 isolate。子任务从属于父会话的桥接协程，取消时关闭 isolate 并唤醒消息接收方。
 * 消息使用端口可传输的序列化值，不在进程之间共享对象、宿主函数或文件句柄。
 */
class SessionWorkers(
    val parent: Pipe?,
    allowWorkerInspector: ((WorkerInspectorRequest) -> Boolean)? = null,
    open: suspend (Pipe) -> JavaScriptSession,
) : AutoCloseable {
    @Volatile
    private var openSession: (suspend (Pipe) -> JavaScriptSession)? = open
    @Volatile
    private var inspectorPolicy = if (parent == null) allowWorkerInspector else null
    val memory = parent?.memory ?: WorkerMemory()
    private val routes = parent?.routes ?: Routes()
    private val threadId = parent?.threadId ?: 0L
    private val changes = Channel<Unit>(Channel.CONFLATED)
    @Volatile
    private var environment = parent?.environment?.also { it.subscribe(changes) }

    class Packet(val value: JsonObject, val buffers: List<ByteArray> = emptyList())

    // 只保存脚本传入的变量。一个未选择 SHARE_ENV 的子会话可以独立创建自己的共享组。
    class Environment(initial: JsonObject) {
        private val values = initial.toMutableMap()
        private val listeners = mutableSetOf<Channel<Unit>>()
        private var revision = 0L

        @Synchronized
        fun subscribe(listener: Channel<Unit>) {
            listeners.add(listener)
        }

        @Synchronized
        fun unsubscribe(listener: Channel<Unit>) {
            listeners.remove(listener)
        }

        @Synchronized
        fun change(name: String, value: JsonElement, sender: Channel<Unit>): JsonObject {
            if (value == JsonNull) values.remove(name) else values[name] = value
            revision++
            for (listener in listeners) if (listener !== sender) listener.trySend(Unit)
            return snapshot()
        }

        @Synchronized
        fun snapshot() = buildJsonObject {
            put("revision", revision)
            put("values", JsonObject(values.toMap()))
        }
    }

    private fun withEnvironment(value: JsonObject): JsonObject {
        val shared = environment ?: return value
        return JsonObject(value + ("environment" to shared.snapshot()))
    }

    private fun deliverWithEnvironment(packet: Packet, deliver: (Packet) -> JsonElement): JsonElement {
        if (environment == null) return deliver(packet)
        return deliver(Packet(withEnvironment(packet.value), packet.buffers))
    }

    // 每一棵会话树独立寻址。发送方等到接收方同步派发完成才得到结果，不占用 parentPort 队列。
    class Routes {
        private class Delivery(val from: Long, val to: Long) {
            val result = CompletableDeferred<String>()
        }

        private val queues = mutableMapOf(0L to Channel<Packet>(Channel.UNLIMITED))
        private val pending = mutableMapOf<Long, Delivery>()
        private var sequence = 0L
        private var owners = 0L

        @Synchronized
        fun register(id: Long): Long {
            check(id > 0 && id !in queues)
            queues[id] = Channel(Channel.UNLIMITED)
            return ++owners
        }

        @Synchronized
        fun remove(id: Long) {
            queues.remove(id)?.cancel()
            val interrupted = pending.filterValues { it.from == id || it.to == id }
            for ((key, delivery) in interrupted) {
                pending.remove(key)
                delivery.result.complete("FAILED")
            }
        }

        suspend fun receive(id: Long): Packet {
            val queue = synchronized(this) { checkNotNull(queues[id]) }
            return queue.receive()
        }

        fun acknowledge(id: Long, token: Long, status: String) {
            val delivery = synchronized(this) {
                if (pending[token]?.to == id) pending.remove(token) else null
            }
            delivery?.result?.complete(status)
        }

        suspend fun send(from: Long, args: JsonArray, buffers: List<ByteArray>): String {
            val timeout = args[3].jsonPrimitive.longOrNull
            val to = args[1].jsonPrimitive.longOrNull
            val missing = if (timeout == 0L) "TIMEOUT" else "FAILED"
            if (to == null) return missing
            val delivery = Delivery(from, to)
            val token = synchronized(this) {
                val queue = queues[to] ?: return missing
                if (from !in queues) return "FAILED"
                val key = ++sequence
                val value = buildJsonObject {
                    put("source", from)
                    put("token", key)
                    put("packet", args[2])
                }
                pending[key] = delivery
                if (!queue.trySend(Packet(value, buffers)).isSuccess) {
                    pending.remove(key)
                    return missing
                }
                key
            }
            return try {
                if (timeout == null) delivery.result.await()
                else withTimeoutOrNull(timeout) { delivery.result.await() } ?: "TIMEOUT"
            } finally {
                synchronized(this) { pending.remove(token) }
            }
        }
    }

    class Pipe(
        val memory: WorkerMemory,
        val routes: Routes,
        val environment: Environment?,
        options: JsonObject,
        buffers: List<ByteArray>,
        allowInspector: Boolean,
        val loader: Boolean = false,
    ) {
        val links = mutableSetOf<String>()
        val threadId = options.getValue("threadId").jsonPrimitive.long
        var initial: Packet? = Packet(memory.deliver(options.getValue("data").jsonObject, links), buffers)
        // 授权由父宿主决定，子端只能从所属管道接收回复，不能按脚本提供的目标编号访问其他线程。
        val inspector = if (allowInspector) Channel<JsonObject>(Channel.UNLIMITED) else null
        val startup = buildJsonObject {
            for ((key, value) in options) if (key != "data") put(key, value)
            put("routeOwner", routes.register(threadId))
            put("inspector", inspector != null)
        }
        val input = Channel<Packet>(Channel.UNLIMITED)
        val output = Channel<Packet>(Channel.UNLIMITED)
        @Volatile
        var startupLoop: JsonObject? = null
        // 仅在子会话请求读取后交付输入块，独立于 parentPort 消息。关闭会唤醒挂起的写入。
        val stdin = Channel<Packet>(Channel.RENDEZVOUS)
        lateinit var job: Job

        /** 请求字段只取自已提交的启动快照。是否为内部加载器由宿主收到的操作类型决定。 */
        fun fileRequest() = WorkerFileRequest(
            threadId = threadId,
            entry = startup.getValue("entry").jsonPrimitive.content,
            evaluate = startup.getValue("evaluate").jsonPrimitive.boolean,
            name = startup.getValue("name").jsonPrimitive.content,
            arguments = startup.getValue("argv").jsonArray.map { it.jsonPrimitive.content },
        )

        fun emit(
            event: String,
            data: JsonElement = JsonNull,
            buffers: List<ByteArray> = emptyList(),
            loop: JsonObject? = null,
        ) {
            val value = buildJsonObject {
                put("event", event)
                put("data", data)
                // 子会话计时和用户消息分开交付，既不参与结构化克隆，也不改变二进制附件编号。
                if (loop != null) put("loop", loop)
            }
            output.trySend(Packet(value, buffers))
        }
    }

    private val children = mutableMapOf<Long, Pipe>()

    // 启动函数持有完整的项目快照。取消会话协程后立即断开引用，不等待系统释放端口和回调。
    override fun close() {
        openSession = null
        inspectorPolicy = null
        environment?.unsubscribe(changes)
        changes.cancel()
        routes.remove(threadId)
        memory.locks.close(this)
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
            "lock" -> return memory.locks.perform(this, args)
            "envChange" -> return checkNotNull(environment).change(args[1].jsonPrimitive.content, args[2], changes)
            "route" -> {
                val status = routes.send(threadId, args, buffers)
                return withEnvironment(buildJsonObject { put("status", status) })
            }
            "routeAck" -> routes.acknowledge(threadId, args[1].jsonPrimitive.long, args[2].jsonPrimitive.content)
            "inspector" -> {
                val pipe = parent?.takeIf { it.inspector != null } ?: throw SecurityException("Worker inspection denied")
                pipe.emit("inspector", args[1].jsonObject)
            }
            "inspectorReply" -> {
                val pipe = children[args[1].jsonPrimitive.long] ?: return JsonNull
                val channel = pipe.inspector ?: throw SecurityException("Worker inspection denied")
                channel.trySend(args[2].jsonObject)
            }
            "start", "startLoader" -> {
                val options = args[1].jsonObject
                val policy = inspectorPolicy
                val allowInspector = args.first().jsonPrimitive.content == "start" && policy != null && policy(
                    WorkerInspectorRequest(
                        threadId = options.getValue("threadId").jsonPrimitive.long,
                        entry = options.getValue("entry").jsonPrimitive.content,
                        evaluate = options.getValue("evaluate").jsonPrimitive.boolean,
                        name = options.getValue("name").jsonPrimitive.content,
                    ),
                )
                val shared = if (options["shareEnv"] == JsonPrimitive(true)) {
                    environment ?: Environment(options.getValue("env").jsonObject).also {
                        it.subscribe(changes)
                        environment = it
                    }
                } else null
                val pipe = Pipe(
                    memory, routes, shared, options, buffers, allowInspector,
                    loader = args.first().jsonPrimitive.content == "startLoader",
                )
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
            "read" -> {
                val key = args[1].jsonPrimitive.long
                val pipe = checkNotNull(children[key])
                val packet = pipe.output.receive()
                val message = packet.value
                if (message["event"] == JsonPrimitive("exit")) {
                    children.remove(key)
                    return withEnvironment(JsonObject(message + ("memory" to memory.finish(pipe.links))))
                }
                return deliverWithEnvironment(packet, deliver)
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
                pipe.startupLoop = args.getOrNull(1) as? JsonObject
                return deliverWithEnvironment(initial, deliver)
            }
            "receive" -> {
                val packet = when (args.getOrNull(1)?.jsonPrimitive?.content) {
                    "inspector" -> {
                        val channel = parent?.inspector ?: throw SecurityException("Worker inspection denied")
                        return channel.receive()
                    }
                    "environment" -> {
                        changes.receive()
                        return checkNotNull(environment).snapshot()
                    }
                    "route" -> routes.receive(threadId)
                    else -> checkNotNull(parent).input.receive()
                }
                return deliverWithEnvironment(packet, deliver)
            }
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
            "stdout", "stderr" -> checkNotNull(parent).emit(
                args.first().jsonPrimitive.content,
                buffers = buffers,
                loop = args.getOrNull(1) as? JsonObject,
            )
            "send", "flush" -> {
                val pipe = checkNotNull(parent)
                val data = memory.deliver(args[1].jsonObject, pipe.links)
                if (args.first().jsonPrimitive.content == "send") {
                    pipe.emit("message", data, buffers, args.getOrNull(2) as? JsonObject)
                }
                return data["memory"] ?: JsonNull
            }
            "failure" -> checkNotNull(parent).emit("error", args[1], buffers, args.getOrNull(2) as? JsonObject)
            else -> error("Unknown worker operation")
        }
        return JsonNull
    }
}
