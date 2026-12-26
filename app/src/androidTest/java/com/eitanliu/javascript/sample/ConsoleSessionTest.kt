package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ConsoleSessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 同一 REPL 保留声明与上一结果，支持多行、错误恢复、清空与退出。
    @Test
    fun evaluateLines() = runBlocking {
        ConsoleSession(ConsoleKind.Repl).use { session ->
            val output = Channel<String>(Channel.UNLIMITED)
            val end = async { session.run(context) { output.send(it) } }
            suspend fun untilPrompt() = withTimeout(12000) {
                val transcript = StringBuilder()
                while (true) {
                    val text = output.receive()
                    transcript.append(text)
                    if (text == "> " || text == "| ") break
                }
                transcript.toString()
            }
            try {
                assertEquals("> ", untilPrompt())
                session.submit("const n = 6")
                assertTrue(untilPrompt().contains("undefined"))
                session.submit("n * 7")
                assertTrue(untilPrompt().endsWith("42\n> "))
                session.submit("_ + 1")
                assertTrue(untilPrompt().endsWith("43\n> "))
                session.submit("({")
                assertTrue(untilPrompt().endsWith("| "))
                session.submit("n})")
                assertTrue(untilPrompt().contains("n: 6"))
                session.submit("throw new Error('bad')")
                assertTrue(untilPrompt().contains("Error: bad"))
                session.submit(".clear")
                untilPrompt()
                session.submit("typeof n")
                assertTrue(untilPrompt().contains("'undefined'"))
                session.end()
                assertEquals(0, withTimeout(10000) { end.await() })
            } finally {
                end.cancel()
            }
        }
    }

    // 退出终端页面后，等待输入的真实 Shell 和读取任务都应结束。
    @Test
    fun closeShell() = runBlocking {
        val output = Channel<String>(Channel.UNLIMITED)
        val shell = ConsoleSession(ConsoleKind.Shell)
        val end = async { shell.run(context) { output.send(it) } }
        try {
            shell.submit("tty")
            withTimeout(8000) {
                val text = StringBuilder()
                while (!text.contains("/dev/pts/")) text.append(output.receive())
            }
        } finally {
            shell.close()
        }
        withTimeout(5000) { end.await() }
        assertTrue(!shell.submit("pwd"))
    }
}
