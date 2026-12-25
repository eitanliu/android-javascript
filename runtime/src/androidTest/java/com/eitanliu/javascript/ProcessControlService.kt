package com.eitanliu.javascript

import android.app.Service
import android.content.Intent
import android.jsruntime.platform.RuntimePlatform
import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking

/** 仅随测试 APK 安装。在独立进程中运行固定测试用例，不接收外部脚本、PID 或身份参数。 */
class ProcessControlService : Service() {
    private val control = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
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
