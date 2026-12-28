package android.jsruntime.compat

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.process.ProcessControlService
import android.jsruntime.process.ScriptCommand
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

suspend fun CompatibilityCase.processCheck(): JsonObject {
    if (mode == "app-current-priority") {
        check(test.keys == setOf("id", "mode") && id == "behavior/process-current-priority")
        return currentPriority()
    }
    check(mode == "app-current-identity" && id == "behavior/process-current-identity" && fixtures.isEmpty())
    return withTimeout(timeoutMillis) { currentIdentity() }
}

// 只执行 APK 内置的固定原值脚本。控制端不提供代码、目标身份、模块或环境变量。
private suspend fun CompatibilityCase.currentIdentity(): JsonObject {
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
    val script = context.assets.open("system-only/process-current-identity.js").bufferedReader().use { it.readText() }
    val result = try {
        runtime.openSession(SessionOptions(processAccess = access)).use { it.execute(script) }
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
private suspend fun CompatibilityCase.currentPriority(): JsonObject {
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

// 仅允许脚本命令用例启动各自的 CommonJS 样本，不授权系统命令和运行期磁盘访问。
suspend fun CompatibilityCase.scriptProcesses(): ChildProcessAccess? {
    return if (mode == "fork") {
        val name = when (id) {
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
}
