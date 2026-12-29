package com.eitanliu.javascript.sample

import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.dsh.DshProgress
import com.eitanliu.javascript.sample.dsh.DshServer
import com.eitanliu.javascript.sample.dsh.DshStep
import com.eitanliu.javascript.sample.dsh.DshVersions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files

class DshTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val arguments = InstrumentationRegistry.getArguments()

    // APK 中只有安装输入，取消安装、非法版本和未完成的目录都不能被选中。
    @Test
    fun rejectIncompleteVersion() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "dsh-cancel-").toFile()
        try {
            val versions = DshVersions(context, root)
            val inputs = setOf("compile.mjs", "host.mjs", "package-lock.json", "android.patch.yml")
            assertEquals(inputs, context.assets.list("dsh-install")!!.toSet())
            root.resolve("versions/0.1.0/ready").apply { parentFile?.mkdirs() }.writeText("0.1.0")
            assertTrue(versions.local().isEmpty())
            val cancelled = runCatching { versions.activate("0.1.0") { throw CancellationException("cancel") } }
            assertTrue(cancelled.exceptionOrNull() is CancellationException)
            assertTrue(runCatching { versions.activate("../state") }.isFailure)
            assertEquals(null, versions.current())
            assertFalse(versions.state.exists())
            assertTrue(root.resolve("versions").list().orEmpty().none { it.startsWith("install-") })
        } finally {
            root.deleteRecursively()
        }
        Unit
    }

    // 真实安装和更新使用独立目录，重开时不得重新下载，切换版本后配置文件仍保留。
    @Test
    fun installAndReopen() = runBlocking {
        assumeTrue(arguments.getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "dsh-test-").toFile()
        val versions = DshVersions(context, root)
        val start = SystemClock.elapsedRealtime()
        var last: DshStep? = null
        fun progress(event: DshProgress) {
            if (event.step != last || event.completed % 50 == 0 || event.completed == event.total) {
                Log.i("DshTest", "${SystemClock.elapsedRealtime() - start} $event")
                last = event.step
            }
        }
        try {
            val from = arguments.getString("dshFrom")
            val first = if (from == null) versions.prepare(::progress) else versions.activate(from, ::progress)
            Log.i("DshTest", "Opened ${first.version}")
            assertEquals(first, DshVersions(context, root).prepare { error("Unexpected reinstall") })
            assertFalse(versions.state.exists())
            val work = root.resolve("work").apply { mkdir() }
            DshServer.start(context, first, versions.state, work).use { server ->
                assertTrue(server.ownerLink().startsWith("http://127.0.0.1:${server.port}/"))
                val assets = InstrumentationRegistry.getInstrumentation().context.assets
                val messages = assets.open("dsh-messages.mjs").bufferedReader().use { it.readText() }
                val stream = server.session.execute("$messages\nawait verifyDshMessages(dsh.ctx)")
                assertEquals("""[1,true,["Hello ","DSH"],true]""", stream)
                assertEquals("ready", server.session.execute(
                    """
                    const fs = require('node:fs/promises')
                    await fs.writeFile('/workspace/marker', 'ok')
                    await fs.writeFile('/home/.dsh/marker', 'ready')
                    await fs.readFile('/home/.dsh/marker', 'utf8')
                    """.trimIndent(),
                ))
                server.session.execute("await dsh.close()")
            }
            assertEquals("ok", work.resolve("marker").readText())
            val next = arguments.getString("dshUpdate")
            if (next != null) assertFalse("Choose a different update version", next == first.version)
            val selected = if (next != null) versions.activate(next, ::progress) else first
            assertEquals(selected, versions.current())
            if (next != null) assertEquals(next, selected.version)
            DshServer.start(context, selected, versions.state, work).use { server ->
                assertEquals("ready", server.session.execute("require('fs').readFileSync('/home/.dsh/marker','utf8')"))
                server.session.execute("await dsh.close()")
            }
            assertEquals(first, versions.activate(first.version) { error("Unexpected reinstall") })
            assertEquals(first, versions.current())
            Log.i("DshTest", "Checked ${selected.version}, restored ${first.version}")
        } finally {
            root.deleteRecursively()
        }
        Unit
    }
}
