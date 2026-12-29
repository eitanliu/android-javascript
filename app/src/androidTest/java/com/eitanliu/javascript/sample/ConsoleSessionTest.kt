package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.console.ConsoleKind
import com.eitanliu.javascript.sample.console.ConsoleSession
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.runExample
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ConsoleSessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 编辑器、真实 Shell 和 REPL 依次修改同一个工作文件。外部改写后下一行必须立刻看到新内容。
    @Test
    fun shareWorkingFiles() = runBlocking {
        val file = File.createTempFile("workspace-", ".txt", Workspace.directory(context))
        val name = file.name
        try {
            val code = """
                const fs = require('node:fs')
                fs.writeFileSync('$name', 'editor')
                fs.readFileSync('$name', 'utf8')
            """.trimIndent()
            assertEquals("editor", runExample(context, Example.Node, code))
            assertEquals("editor", file.readText())
            ConsoleSession(ConsoleKind.Shell).use { shell ->
                shell.submit("printf '%s' '-shell' >> '$name'")
                shell.submit("exit")
                assertEquals(0, withTimeout(8000) { shell.run(context) {} })
            }
            assertEquals("editor-shell", file.readText())
            ConsoleSession(ConsoleKind.Repl).use { repl ->
                val output = Channel<String>(Channel.UNLIMITED)
                val end = async { repl.run(context) { output.send(it) } }
                suspend fun command(line: String? = null) = withTimeout(15000) {
                    if (line != null) repl.submit(line)
                    val text = StringBuilder()
                    while (true) {
                        val part = output.receive()
                        if (part == "> ") break
                        text.append(part)
                    }
                    text.toString()
                }
                try {
                    command()
                    val bind = command("const fs = require('node:fs')")
                    assertTrue(bind, bind.contains("undefined"))
                    val read = command("fs.readFileSync('$name', 'utf8')")
                    assertTrue(read, read.contains("'editor-shell'"))
                    file.writeText("outside")
                    val result = command("await fs.promises.readFile('$name', 'utf8')")
                    assertTrue(result, result.contains("'outside'"))
                    command("fs.appendFileSync('$name', '-repl')")
                    assertEquals("outside-repl", file.readText())
                    repl.end()
                    assertEquals(0, withTimeout(10000) { end.await() })
                } finally {
                    end.cancel()
                }
            }
        } finally {
            file.delete()
        }
        Unit
    }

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
                session.submit("console.log('product', n * 7)")
                assertTrue(untilPrompt().endsWith("product 42\nundefined\n> "))
                session.submit("process.stdout.write('out '); process.stderr.write('err\\n')")
                assertTrue(untilPrompt().endsWith("out err\ntrue\n> "))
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
