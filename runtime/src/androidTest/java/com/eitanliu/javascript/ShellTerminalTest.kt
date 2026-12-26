package com.eitanliu.javascript

import android.jsruntime.platform.ShellTerminal
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class ShellTerminalTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 在真实 PTY 中检查身份、输入输出、工作目录、窗口尺寸、前台中断和 Shell 退出码。
    @Test
    fun interactiveShell() = runBlocking {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "shell").toFile()
        try {
            ShellTerminal(directory, 96, 30).use { shell ->
                val chunks = Channel<String>(Channel.UNLIMITED)
                val reading = async { shell.read { chunks.send(it) } }
                suspend fun until(marker: String) = withTimeout(10000) {
                    val text = StringBuilder()
                    while (!text.contains(marker)) text.append(chunks.receive())
                    text.toString()
                }
                shell.write("test -t 0 && test -t 1 && test -t 2 && tty; stty size; pwd; id -u; value=中文; echo ready-\$value\n")
                val first = until("ready-中文")
                assertTrue(first, first.contains("/dev/pts/"))
                assertTrue(first, first.contains("30 96"))
                assertTrue(first, first.contains(directory.canonicalPath))
                assertTrue(first, first.contains(Process.myUid().toString()))
                shell.write("echo running-\$value; sleep 60\n")
                until("running-中文")
                shell.write("\u0003")
                shell.write("echo next-\$value; exit 7\n")
                until("next-中文")
                assertEquals(7, withTimeout(10000) { reading.await() })
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
