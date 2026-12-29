package android.jsruntime.platform

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalAccessTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 同时读取两端后关闭原始描述符，仍处于轮询中的副本也应停止，不等待对端发数据。
    @Test
    fun closeBothTerminalReads() = runBlocking {
        val terminal = SessionTerminal()
        val pending = (0..1).map { side ->
            async(start = CoroutineStart.UNDISPATCHED) {
                runCatching {
                    terminal.perform(buildJsonArray {
                        add("read")
                        add(side)
                    })
                }
            }
        }
        terminal.close()
        terminal.close()
        withTimeout(5000) {
            for (read in pending) assertTrue(read.await().isFailure)
        }
    }

    // 逻辑终端只对授权会话可见。现有标准流不会被接管，创建的 Worker 不继承终端权限。
    @Test
    fun isolateTerminalPermission() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                assertEquals(
                    "denied",
                    session.execute(
                        """
                        const tty = require('node:tty')
                        const assert = require('node:assert/strict')
                        for (const fd of [0, 1, 2, 65536, 65537]) {
                          assert.equal(tty.isatty(fd), false)
                          assert.throws(() => new tty.ReadStream(fd), { code: 'ERR_TTY_INIT_FAILED' })
                          assert.throws(() => new tty.WriteStream(fd), { code: 'ERR_TTY_INIT_FAILED' })
                        }
                        'denied'
                        """.trimIndent(),
                    ),
                )
            }
            runtime.openSession(SessionOptions(pseudoTerminal = true, timeoutMillis = 10000)).use { session ->
                assertEquals(
                    "isolated",
                    session.execute(
                        """
                        const tty = require('node:tty')
                        const assert = require('node:assert/strict')
                        const { once } = require('node:events')
                        const { Worker } = require('node:worker_threads')
                        assert.deepEqual([0, 1, 2, 65536, 65537].map(tty.isatty), [false, false, false, true, true])
                        assert.equal(process.stdin.isTTY, undefined)
                        assert.equal(process.stdout.isTTY, undefined)
                        assert.equal(process.stderr.isTTY, undefined)
                        const worker = new Worker(`
                          const { parentPort } = require('node:worker_threads')
                          parentPort.postMessage([65536, 65537].map(require('node:tty').isatty))
                        `, { eval: true })
                        try {
                          assert.deepEqual(await once(worker, 'message'), [[false, false]])
                        } finally {
                          await worker.terminate()
                        }
                        'isolated'
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    // 相同的逻辑端口归属各自会话。关闭仍有未完成读操作的一方不影响另一方收发。
    @Test
    fun separatePendingTerminalReads() = runBlocking {
        val options = SessionOptions(pseudoTerminal = true, timeoutMillis = 10000)
        val prepare = """
            const tty = require('node:tty')
            globalThis.reader = new tty.ReadStream(65537).setRawMode('io')
            globalThis.writer = new tty.WriteStream(65536)
            globalThis.next = require('node:events').once(reader, 'data')
            'pending'
        """.trimIndent()
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { owner ->
                assertEquals("pending", owner.execute(prepare))
                runtime.openSession(options).use { other ->
                    assertEquals("pending", other.execute(prepare))
                    assertEquals("second", other.execute("writer.write('second'); (await next)[0].toString()"))
                    other.execute("reader.resume(); 'reading'")
                }
                assertEquals("first", owner.execute("writer.write('first'); (await next)[0].toString()"))
            }
        }
    }
}
