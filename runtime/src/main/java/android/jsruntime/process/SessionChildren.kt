package android.jsruntime.process

import android.jsruntime.platform.NativeChild
import android.os.Build
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.io.IOException

/** 只接受本会话启动时分配的请求编号，不接受系统 PID。 */
class SessionChildren @JvmOverloads constructor(
    private val access: ChildProcessAccess,
    private val scope: CoroutineScope = CoroutineScope(Dispatchers.IO),
) : AutoCloseable {
    private val processes = mutableMapOf<Long, Process>()
    private val scripts = mutableMapOf<Long, ScriptProcess>()
    private var closed = false

    suspend fun perform(id: Long, args: JsonArray): JsonElement {
        val operation = args[0].jsonPrimitive.content
        if (operation == "ipcSend" || operation == "ipcReceive") {
            // 沿用父会话的串行调度，避免相邻消息切换到 IO 线程后与断开请求乱序。等待消息时不持锁。
            val key = args[1].jsonPrimitive.long
            val script = synchronized(this) { scripts[key] }
            if (script != null) return script.perform(operation, args)
            if (operation == "ipcSend" && args[2] != JsonNull) error("EPIPE")
            return JsonNull
        }
        return performProcess(id, args)
    }

    private suspend fun performProcess(id: Long, args: JsonArray): JsonElement = withContext(Dispatchers.IO) {
        val operation = args[0].jsonPrimitive.content
        if (operation == "start") {
            val spec = args[1].jsonObject
            val request = ChildProcessRequest(
                file = spec.getValue("file").jsonPrimitive.content,
                arguments = spec.getValue("args").jsonArray.map { it.jsonPrimitive.content },
                cwd = spec.getValue("cwd").jsonPrimitive.content,
                environment = spec.getValue("env").jsonObject.mapValues { it.value.jsonPrimitive.content },
                detached = spec.getValue("detached").jsonPrimitive.boolean,
                stdio = spec.getValue("stdio").jsonArray.map { it.jsonPrimitive.content },
                serialization = spec["serialization"]?.jsonPrimitive?.contentOrNull ?: "json",
                clusterId = spec["clusterId"]?.takeUnless { it == JsonNull }?.jsonPrimitive?.int,
                parentCwd = spec["parentCwd"]?.jsonPrimitive?.contentOrNull ?: "/",
            )
            val ipc = request.ipc
            require(request.stdio.size == if (ipc) 4 else 3)
            require(request.stdio.take(3).all { it == "pipe" || it == "ignore" })
            require(request.serialization == "json" || request.serialization == "advanced")
            require(request.clusterId == null || ipc && request.clusterId > 0)
            if (access is ScriptProcessAccess) {
                val command = access.authorize(request)
                if (command != null) {
                    if (ipc && !command.ipc) throw SecurityException("Script IPC denied")
                    ensureActive()
                    synchronized(this@SessionChildren) {
                        check(!closed) { "Session closed" }
                        scripts[id] = ScriptProcess(
                            scope, command, request.stdio, access.open, request.serialization, request.clusterId,
                        )
                    }
                    return@withContext JsonNull
                }
            }
            // IPC 不能降级为系统进程，也不向系统命令授权器传递此类请求。
            if (ipc) throw SecurityException("Script IPC denied")
            val builder = access.prepare(request) ?: throw SecurityException("Child process denied")
            val allowPid = Build.VERSION.SDK_INT >= 34 && access.allowSystemPid(request)
            ensureActive()
            val process = try {
                if (Build.VERSION.SDK_INT >= 34) NativeChild.launch(builder, request.stdio, request.detached)
                else launch(builder, request.stdio)
            } catch (error: ErrnoException) {
                throw IOException(OsConstants.errnoName(error.errno) ?: "EIO", error)
            } catch (error: IOException) {
                val code = when {
                    error.message?.contains("error=2,") == true -> "ENOENT"
                    error.message?.contains("error=13,") == true -> "EACCES"
                    error.message?.contains("error=20,") == true -> "ENOTDIR"
                    else -> "EIO"
                }
                throw IOException(code, error)
            }
            // 关闭可能发生在宿主准备命令或系统启动进程期间。
            val accepted = synchronized(this@SessionChildren) {
                if (!closed) processes[id] = process
                !closed
            }
            if (!accepted) dispose(process)
            return@withContext if (accepted && allowPid) {
                JsonPrimitive(NativeChild.systemPid(process))
            } else JsonNull
        }
        val key = args[1].jsonPrimitive.long
        val script = synchronized(this@SessionChildren) {
            if (operation == "release") scripts.remove(key) else scripts[key]
        }
        if (script != null) return@withContext script.perform(operation, args)
        val process = synchronized(this@SessionChildren) {
            if (operation == "release") processes.remove(key) else processes[key]
        } ?: return@withContext JsonNull
        when (operation) {
            "wait" -> JsonPrimitive(process.waitFor())
            "stdout", "stderr" -> {
                val stream = if (operation == "stdout") process.inputStream else process.errorStream
                val buffer = ByteArray(32 * 1024)
                val size = try {
                    stream.read(buffer)
                } catch (error: IOException) {
                    // Android 的 destroy 会关掉管道，退出后到达的读取与正常 EOF 等价。
                    if (process.isAlive) throw error
                    -1
                }
                if (size < 0) JsonNull else JsonPrimitive(Base64.encodeToString(buffer, 0, size, Base64.NO_WRAP))
            }
            "stdin" -> {
                val value = args[2].jsonPrimitive.contentOrNull
                if (value == null) process.outputStream.close()
                else {
                    process.outputStream.write(Base64.decode(value, Base64.DEFAULT))
                    process.outputStream.flush()
                }
                JsonNull
            }
            "stop" -> {
                val number = args[2].jsonPrimitive.int
                if (Build.VERSION.SDK_INT >= 34) NativeChild.signal(process, number, args[3].jsonPrimitive.boolean)
                else if (number == OsConstants.SIGKILL) process.destroyForcibly()
                else process.destroy()
                JsonNull
            }
            "release" -> {
                dispose(process, cancel = false)
                JsonNull
            }
            else -> error("Unknown child process operation")
        }
    }

    private fun launch(builder: ProcessBuilder, stdio: List<String>): Process {
        val discard = File("/dev/null")
        builder.redirectErrorStream(false)
        builder.redirectInput(if (stdio[0] == "pipe") ProcessBuilder.Redirect.PIPE else ProcessBuilder.Redirect.from(discard))
        builder.redirectOutput(if (stdio[1] == "pipe") ProcessBuilder.Redirect.PIPE else ProcessBuilder.Redirect.to(discard))
        builder.redirectError(if (stdio[2] == "pipe") ProcessBuilder.Redirect.PIPE else ProcessBuilder.Redirect.to(discard))
        return builder.start()
    }

    private fun dispose(process: Process, cancel: Boolean = true) {
        try {
            if (process.isAlive || cancel && Build.VERSION.SDK_INT >= 34) process.destroyForcibly()
        } finally {
            if (Build.VERSION.SDK_INT >= 34) NativeChild.release(process)
        }
        for (stream in listOf(process.outputStream, process.inputStream, process.errorStream)) {
            try {
                stream.close()
            } catch (_: IOException) {
                // 进程退出或被终止时管道可能已经关闭。
            }
        }
    }

    override fun close() {
        val active = synchronized(this) {
            closed = true
            scripts.values.forEach { it.close() }
            scripts.clear()
            processes.values.toList().also { processes.clear() }
        }
        for (process in active) Dispatchers.IO.asExecutor().execute { dispose(process) }
    }
}
