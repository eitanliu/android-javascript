package com.eitanliu.javascript

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class ChildProcessTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 按请求逐次拒绝，错误先于关闭事件。子会话不能使用父会话的授权器。
    @Test
    fun denyCommandsAndIsolateWorkers() = runBlocking {
        val calls = AtomicInteger()
        val options = SessionOptions(
            childProcessAccess = ChildProcessAccess {
                calls.incrementAndGet()
                null
            },
            timeoutMillis = 10000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val denied = session.execute(
                    """
                    const { spawn } = require('child_process')
                    const result = []
                    const child = spawn('cat', ['not-authorized'])
                    child.on('error', error => result.push(error.code))
                    child.on('spawn', () => result.push('unexpected'))
                    await new Promise(resolve => child.once('close', code => {
                      result.push(code)
                      resolve()
                    }))
                    result
                    """.trimIndent(),
                )
                assertEquals("""["EACCES",-13]""", denied)
                val child = session.execute(
                    """
                    const { Worker } = require('node:worker_threads')
                    const worker = new Worker(`
                      const { parentPort } = require('node:worker_threads')
                      try {
                        require('child_process').spawn('cat')
                      } catch (error) {
                        parentPort.postMessage(error.code)
                      }
                    `, { eval: true })
                    await new Promise(resolve => worker.once('message', resolve))
                    """.trimIndent(),
                )
                assertEquals("ERR_ACCESS_DENIED", child)
            }
        }
        assertEquals(1, calls.get())
    }

    // 直接子进程自报系统 PID，关闭所属会话后由测试侧确认它已退出。
    @Test
    fun stopChildOnClose() = runBlocking {
        val options = SessionOptions(
            childProcessAccess = ChildProcessAccess { request ->
                if (request.file != "sleep" || request.arguments != listOf("30")) return@ChildProcessAccess null
                ProcessBuilder("/system/bin/sh", "-c", "echo \$\$; exec /system/bin/sleep 30").directory(context.cacheDir)
            },
            timeoutMillis = 10000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            val pid = runtime.openSession(options).use { session ->
                session.execute(
                    """
                    const child = require('node:child_process').spawn('sleep', ['30'])
                    await new Promise((resolve, reject) => {
                      child.once('error', reject)
                      child.stdout.once('data', bytes => resolve(bytes.toString().trim()))
                    })
                    """.trimIndent(),
                ).toInt()
            }
            withTimeout(5000) {
                while (true) {
                    try {
                        Os.kill(pid, 0)
                    } catch (error: ErrnoException) {
                        assertEquals(OsConstants.ESRCH, error.errno)
                        break
                    }
                    delay(20)
                }
            }
        }
    }
}
