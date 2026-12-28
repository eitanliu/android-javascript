package android.jsruntime.process

import android.app.Service
import android.content.Intent
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.platform.RuntimePlatform
import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking

/** 仅随测试 APK 安装。在独立进程中运行固定测试用例，不接收外部脚本、PID 或身份参数。 */
class ProcessControlService : Service() {
    companion object {
        const val CHECK_CURRENT_PRIORITY = IBinder.FIRST_CALL_TRANSACTION + 1
    }

    // 该事务仅接受同一测试 APK 的另一进程发来的空请求，不进入原有的变更身份与调低优先级测试。
    private fun currentPriority(data: Parcel, reply: Parcel): Boolean {
        val pid = Process.myPid()
        val uid = Process.myUid()
        if (data.dataAvail() != 0 || !Process.isApplicationUid(uid) || Binder.getCallingUid() != uid ||
            Binder.getCallingPid() == pid || Binder.getCallingPid() <= 0
        ) return false
        val before = Process.getThreadPriority(pid)
        val result = runCatching {
            runBlocking(Dispatchers.IO) {
                val source = assets.open("system-only/process-current-priority.js").bufferedReader().use { it.readText() }
                val options = SessionOptions(
                    processAccess = ProcessAccess(changePriority = true),
                    timeoutMillis = 15000,
                )
                JavaScriptRuntime.connect(applicationContext).use { runtime ->
                    runtime.openSession(options).use { it.execute(source) }
                }
            }
        }
        reply.writeInt(pid)
        reply.writeInt(before)
        reply.writeInt(Process.getThreadPriority(pid))
        reply.writeString(result.getOrElse { it.toString() })
        return true
    }

    private val control = object : Binder() {
        @Synchronized
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code == CHECK_CURRENT_PRIORITY && reply != null) return currentPriority(data, reply)
            if (code != IBinder.FIRST_CALL_TRANSACTION || reply == null) return super.onTransact(code, data, reply, flags)
            val pid = Process.myPid()
            val start = Process.getThreadPriority(pid)
            val result = runCatching {
                runBlocking(Dispatchers.IO) {
                    val script = assets.open("audit/process-control.cjs").bufferedReader().use { it.readText() }
                    val access = ProcessAccess(identity = true, changeIdentity = true, changePriority = true)
                    val options = SessionOptions(
                        processAccess = access,
                        modules = mapOf("process-control.cjs" to script),
                        timeoutMillis = 15000,
                    )
                    JavaScriptRuntime.connect(applicationContext).use { runtime ->
                        runtime.openSession(options).use { session ->
                            session.evaluate("require('./process-control.cjs')")
                        }
                    }
                }
            }
            val after = Process.getThreadPriority(pid)
            reply.writeInt(pid)
            reply.writeInt(start)
            reply.writeInt(after)
            reply.writeString(result.getOrElse { it.toString() })
            if (after != start) RuntimePlatform.setPriority(start)
            return true
        }
    }

    override fun onBind(intent: Intent): IBinder = control
}
