package android.jsruntime.process

import android.jsruntime.HostFunction
import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptSession
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.NodeDirectory
import android.system.OsConstants
import android.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

/**
 * 宿主核准的脚本参数不含可执行文件名。只装入传入的模块和环境，cwd 是项目内的逻辑路径。
 * 支持 -e、项目入口和 --import 预加载。--max-heap-size 按 MiB 配置系统引擎，需提供程序支持。
 * 子会话不继承真实目录、网络或再启动命令的授权。标准流的管道与忽略模式沿用原请求。
 * memoryFileSystem 为子会话创建独立内存卷，命令结束后释放。宿主可用 fileAccess 和 fileMount 或 fileMounts 另行授权目录。
 * networkAccess 单独指定子会话可请求的 HTTP 来源，请求随子会话结束释放。
 * projectDirectory 在启动时从实盘装入项目，取代 modules，导入失败以非零状态退出。
 * childProcessAccess 只授权本次脚本再启动命令，默认关闭。取消脚本会回收它启动的命令。
 * ipc 默认禁用。仅当宿主逐条批准含 ipc 的请求并显式设为 true，才开放本次父子会话间的消息通道。
 * 通道只承载编码后的字符串，不能移交系统句柄。断开时保留已入队消息，取消父会话时丢弃积压消息。
 */
data class ScriptCommand(
    val arguments: List<String>,
    val modules: Map<String, String> = emptyMap(),
    val environment: Map<String, String> = emptyMap(),
    val cwd: String = "/",
    val ipc: Boolean = false,
    val memoryFileSystem: Boolean = false,
    val fileAccess: NodeDirectory? = null,
    val fileMount: String? = null,
    val fileMounts: Map<String, NodeDirectory> = emptyMap(),
    val networkAccess: NetworkAccess? = null,
    val projectDirectory: File? = null,
    val childProcessAccess: ChildProcessAccess? = null,
)

/** 由 JavaScriptRuntime.scriptProcesses 绑定到当前运行库，系统命令仍需分别授权。 */
class ScriptProcessAccess(
    private val systemCommands: ChildProcessAccess?,
    val authorize: (ChildProcessRequest) -> ScriptCommand?,
    val open: suspend (SessionOptions) -> JavaScriptSession,
) : ChildProcessAccess {
    override fun prepare(request: ChildProcessRequest) = if (request.ipc) null else systemCommands?.prepare(request)

    override fun allowSystemPid(request: ChildProcessRequest) = !request.ipc && systemCommands?.allowSystemPid(request) == true
}

// 每次启动独占两个方向的队列，不与标准流或其他命令复用。字符串 "null" 是消息，只有 JSON null 表示断开。
private class ScriptIpc : AutoCloseable {
    private val toChild = Channel<JsonPrimitive>(Channel.UNLIMITED)
    private val toParent = Channel<JsonPrimitive>(Channel.UNLIMITED)

    val functions = mapOf<String, HostFunction>(
        "ipcSend" to { send(toParent, it.single().jsonPrimitive) },
        "ipcReceive" to { toChild.receiveCatching().getOrNull() ?: JsonNull },
    )

    @Synchronized
    private fun send(channel: Channel<JsonPrimitive>, frame: JsonPrimitive): JsonElement {
        if (frame == JsonNull) {
            disconnect()
        } else {
            require(frame.isString)
            if (!channel.trySend(frame).isSuccess) error("EPIPE")
        }
        return JsonNull
    }

    fun post(frame: JsonPrimitive) = send(toChild, frame)

    suspend fun receive() = toParent.receiveCatching().getOrNull() ?: JsonNull

    @Synchronized
    fun disconnect() {
        toChild.close()
        toParent.close()
    }

    @Synchronized
    override fun close() {
        toChild.cancel()
        toParent.cancel()
    }
}

/** 每条命令使用新 isolate。管道在父子两侧传递原始字节，读取不会阻塞沙箱消息调度器。 */
class ScriptProcess(
    scope: CoroutineScope,
    command: ScriptCommand,
    stdio: List<String>,
    open: suspend (SessionOptions) -> JavaScriptSession,
    serialization: String = "json",
    clusterId: Int? = null,
) : AutoCloseable {
    private val input = Channel<JsonPrimitive>(Channel.BUFFERED)
    private val output = Channel<JsonPrimitive>(Channel.BUFFERED)
    private val errors = Channel<JsonPrimitive>(Channel.BUFFERED)
    private val status = CompletableDeferred<Int>()
    private val signal = AtomicInteger()
    private val ipc = if (command.ipc && stdio.getOrNull(3) == "ipc") ScriptIpc() else null
    private var exitCode: Int? = null

    // 堆参数必须在创建 isolate 前确定。跳过预加载模块名，不把脚本内容或用户参数当作启动选项。
    private fun heapBytes(args: List<String>): Long {
        var bytes = 0L
        var index = 0
        while (index < args.size) {
            val flag = args[index++]
            when {
                flag == "--" || flag == "-e" || flag == "--eval" || !flag.startsWith('-') -> break
                flag == "--import" -> index++
                flag.startsWith("--max-heap-size=") -> {
                    val size = flag.substringAfter('=').toLong()
                    bytes = Math.multiplyExact(size, 1024L * 1024)
                }
            }
        }
        return bytes
    }

    private val job = scope.launch(Dispatchers.IO) {
        exitCode = try {
            if (stdio[0] == "ignore") input.close()
            val args = command.arguments.toList()
            val spec = buildJsonObject {
                put("args", JsonArray(args.map(::JsonPrimitive)))
                put("env", JsonObject(command.environment.mapValues { JsonPrimitive(it.value) }))
                put("cwd", command.cwd)
                if (ipc != null) {
                    put("ipc", true)
                    put("serialization", serialization)
                    if (clusterId != null) put("clusterId", clusterId)
                }
            }
            val options = SessionOptions(
                modules = command.projectDirectory?.let { NodeProject.load(it) } ?: command.modules,
                memoryFileSystem = command.memoryFileSystem,
                fileAccess = command.fileAccess,
                fileMount = command.fileMount,
                fileMounts = command.fileMounts,
                networkAccess = command.networkAccess,
                childProcessAccess = command.childProcessAccess,
                heapBytes = heapBytes(args),
                functions = mapOf<String, HostFunction>(
                    "command" to { spec },
                    "stdin" to { input.receiveCatching().getOrNull() ?: JsonNull },
                    "stdout" to { data ->
                        if (stdio[1] == "pipe") output.send(data.single().jsonPrimitive)
                        JsonNull
                    },
                    "stderr" to { data ->
                        if (stdio[2] == "pipe") errors.send(data.single().jsonPrimitive)
                        JsonNull
                    },
                ) + ipc?.functions.orEmpty(),
            )
            open(options).use { it.evaluate("startCommand()").toInt() and 255 }
        } catch (exit: JavaScriptExitException) {
            if (exit.signal != null) 128 - exit.exitCode else exit.exitCode and 255
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (stdio[2] == "pipe") {
                val message = (failure.message ?: "Script failed") + "\n"
                errors.send(JsonPrimitive(Base64.encodeToString(message.encodeToByteArray(), Base64.NO_WRAP)))
            }
            1
        }
    }

    init {
        job.invokeOnCompletion {
            input.cancel()
            output.close()
            errors.close()
            ipc?.disconnect()
            val stopped = signal.get()
            status.complete(exitCode ?: if (stopped > 0) -stopped else -OsConstants.SIGKILL)
        }
    }

    suspend fun perform(operation: String, args: JsonArray): JsonElement {
        when (operation) {
            "wait" -> return JsonPrimitive(status.await())
            "ipcSend" -> return checkNotNull(ipc).post(args[2].jsonPrimitive)
            "ipcReceive" -> return checkNotNull(ipc).receive()
            "stdout" -> return output.receiveCatching().getOrNull() ?: JsonNull
            "stderr" -> return errors.receiveCatching().getOrNull() ?: JsonNull
            "stdin" -> {
                val data = args[2].jsonPrimitive
                if (data.contentOrNull == null) input.close()
                else try {
                    input.send(data)
                } catch (closed: ClosedSendChannelException) {
                    error("EPIPE")
                } catch (cancelled: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    error("EPIPE")
                }
            }
            "stop" -> {
                val number = args[2].jsonPrimitive.int
                require(number > 0)
                signal.compareAndSet(0, number)
                job.cancel()
            }
            "release" -> close()
            else -> error("Unknown script operation")
        }
        return JsonNull
    }

    override fun close() {
        ipc?.close()
        job.cancel()
    }
}
