package android.jsruntime.process

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.test.filters.SdkSuppress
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

    // 只允许列出的脚本入口。子脚本收到原始管道字节和指定的环境，不能再次启动命令或读取父模块。
    @Test
    fun authorizedScriptStreams() = runBlocking {
        val modules = mapOf(
            "preload.mjs" to "globalThis.prefix = process.env.LABEL",
            "echo.mjs" to """
                import { spawn } from 'node:child_process'
                import { createRequire } from 'node:module'
                import assert from 'node:assert/strict'
                const load = createRequire(import.meta.url)
                assert.equal(process.env.PRIVATE, undefined)
                assert.equal(process.constrainedMemory(), 128 * 1024 * 1024)
                assert.throws(() => load('./parent.cjs'), { code: 'MODULE_NOT_FOUND' })
                assert.throws(() => spawn('sh'), { code: 'ERR_ACCESS_DENIED' })
                for await (const part of process.stdin) process.stdout.write(part)
                console.error(prefix + ':' + process.argv[2])
            """.trimIndent(),
        )
        val permitted = listOf("--import", "./preload.mjs", "--max-heap-size=128", "echo.mjs", "ready")
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(
                modules = mapOf("parent.cjs" to "module.exports = 42"),
                childProcessAccess = runtime.scriptProcesses { request ->
                    if (request.file == "/android-javascript" && request.arguments == permitted &&
                        request.stdio == listOf("pipe", "pipe", "pipe") && !request.detached
                    ) ScriptCommand(permitted, modules, mapOf("LABEL" to "child")) else null
                },
                timeoutMillis = 20000,
            )
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const {spawnSync} = require('node:child_process')
                    const args = ['--import','./preload.mjs','--max-heap-size=128','echo.mjs','ready']
                    const run = argv => spawnSync(process.execPath, argv, {
                      env: { PRIVATE: 'parent' }, input: Buffer.alloc(150000, 0xff)
                    })
                    const results = [run]
                    const child = await results[0](args)
                    assert.equal(child.status, 0, child.stderr?.toString() || String(child.error))
                    assert.equal(child.stderr.toString(), 'child:ready\n')
                    assert.equal(child.stdout.equals(Buffer.alloc(150000, 0xff)), true)
                    const denied = await results[0]([...args, 'extra'])
                    assert.equal(denied.error.code, 'EACCES')
                    assert.equal(denied.pid, 0)
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }

    // 可引用的定时器必须交付最后一块输出，非引用计时器不保活。超时需真正终止忙循环。
    @Test
    fun scriptExitAndTimeout() = runBlocking {
        val scripts = setOf(
            "setTimeout(() => console.log(42), 20); setTimeout(() => {}, 60000).unref()",
            "while (true) {}",
            "process.exit(7)",
            "throw Error('script failure')",
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(
                childProcessAccess = runtime.scriptProcesses { request ->
                    val args = request.arguments
                    if (request.file == "/android-javascript" && args.size == 2 && args[0] == "-e" && args[1] in scripts) {
                        ScriptCommand(args)
                    } else null
                },
                timeoutMillis = 20000,
            )
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const {spawnSync} = require('child_process')
                    const assert = require('assert/strict')
                    const run = (script, timeout) => spawnSync(process.execPath, ['-e',script], { timeout, encoding:'utf8' })
                    const timer = run('setTimeout(() => console.log(42), 20); setTimeout(() => {}, 60000).unref()')
                    assert.equal(timer.stdout, '42\n', timer.stderr)
                    const timed = run('while (true) {}', 800)
                    assert.equal(timed.error.code, 'ETIMEDOUT')
                    assert.equal(timed.signal, 'SIGTERM')
                    assert.equal(run('process.exit(7)').status, 7)
                    const failed = run("throw Error('script failure')")
                    assert.equal(failed.status, 1)
                    assert.match(failed.stderr, /script failure/)
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }

    // 组长已退出时仍可结束占用管道的同组进程。close 后该逻辑编号必须失效。
    @Test
    @SdkSuppress(minSdkVersion = 34)
    fun signalGroupUntilPipesClose() = runBlocking {
        val options = SessionOptions(
            childProcessAccess = ChildProcessAccess { request ->
                if (request.file != "background" || !request.detached || request.arguments.isNotEmpty()) {
                    return@ChildProcessAccess null
                }
                ProcessBuilder("/system/bin/sh", "-c", "/system/bin/sleep 30 & exit 3").apply {
                    directory(context.cacheDir)
                    environment().clear()
                }
            },
            timeoutMillis = 5000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { once } = require('node:events')
                    const child = require('node:child_process').spawn('background', { detached: true })
                    const closed = once(child, 'close')
                    assert.deepEqual(await once(child, 'exit'), [3, null])
                    assert.equal(child.kill('SIGKILL'), false)
                    assert.equal(process.kill(-child.pid, 'SIGKILL'), true)
                    assert.deepEqual(await closed, [3, null])
                    assert.equal(child.killed, false)
                    assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' })
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
            }
        }
    }

    // 真实 PID 只有在授权它的会话内可用。其他会话、负 PID、默认模式和子进程退出后均不可用。
    @Test
    @SdkSuppress(minSdkVersion = 34)
    fun scopeChildSystemPid() = runBlocking {
        fun options(allow: Boolean) = SessionOptions(
            childProcessAccess = object : ChildProcessAccess {
                override fun prepare(request: ChildProcessRequest): ProcessBuilder? {
                    if (request.file != "sleep" || request.arguments != listOf("30") ||
                        request.environment.isNotEmpty() || request.detached ||
                        request.stdio != listOf("ignore", "pipe", "ignore")
                    ) return null
                    return ProcessBuilder("/system/bin/sh", "-c", "echo \$\$; exec /system/bin/sleep 30").apply {
                        directory(context.cacheDir)
                        environment().clear()
                    }
                }

                override fun allowSystemPid(request: ChildProcessRequest) = allow
            },
            timeoutMillis = 10000,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options(true)).use { other ->
                for (allowed in listOf(false, true)) {
                    runtime.openSession(options(allowed)).use { owner ->
                        val pid = owner.execute(
                            """
                            globalThis.child = require('child_process').spawn('sleep', ['30'], {
                              env: {}, stdio: ['ignore', 'pipe', 'ignore']
                            })
                            const [data] = await require('events').once(child.stdout, 'data')
                            Number(data.toString().trim())
                            """.trimIndent(),
                        ).toInt()
                        val check = "try { process.kill($pid, 0); return 'allowed' } catch (error) { return error.code }"
                        assertEquals("ESRCH", other.execute(check))
                        assertEquals(if (allowed) "allowed" else "ESRCH", owner.execute(check))
                        val exit = owner.execute(
                            """
                            const assert = require('assert/strict')
                            assert.throws(() => process.kill(-$pid, 0), { code: 'ESRCH' })
                            const closed = require('events').once(child, 'close')
                            if ($allowed) assert.equal(process.kill($pid, 'SIGKILL'), true)
                            else child.kill('SIGKILL')
                            await closed
                            """.trimIndent(),
                        )
                        assertEquals("""[null,"SIGKILL"]""", exit)
                        assertEquals("ESRCH", owner.execute(check))
                    }
                }
            }
        }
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
