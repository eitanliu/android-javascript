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

    // 同步形式和异步形式向宿主提交同样的授权请求，拒绝时区分返回错误与抛出错误。
    @Test
    fun denySynchronousCommands() = runBlocking {
        val requests = mutableListOf<ChildProcessRequest>()
        val options = SessionOptions(
            childProcessAccess = ChildProcessAccess { request ->
                requests.add(request)
                null
            },
            timeoutMillis = 10000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    import { spawnSync, execFileSync } from 'node:child_process'
                    const assert = require('node:assert/strict')
                    const denied = spawnSync('cat', ['hidden'])
                    assert.equal(denied.error.code, 'EACCES')
                    assert.equal(denied.error.syscall, 'spawnSync cat')
                    assert.equal(denied.pid, 0)
                    assert.equal(denied.output, null)
                    assert.equal(denied.status, null)
                    assert.equal(denied.stdout, undefined)
                    assert.throws(() => execFileSync('cat', ['hidden']), { code: 'EACCES', pid: 0 })
                    assert.throws(() => Function('fn', 'fn("cat")')(execFileSync), { code: 'ERR_SYNC_CALL_UNSUPPORTED' })
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
        assertEquals(2, requests.size)
        assertEquals(requests.first(), requests.last())
        assertEquals(listOf("hidden"), requests.first().arguments)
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
