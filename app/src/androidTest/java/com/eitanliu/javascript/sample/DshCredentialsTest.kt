package com.eitanliu.javascript.sample

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.NodeStorage
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.dsh.DshServer
import com.eitanliu.javascript.sample.dsh.DshVersions
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files

class DshCredentialsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "dsh-settings-").toFile()
    private val state = root.resolve("state.json")
    private val work = root.resolve("work").apply { mkdir() }
    private val credentials = root.resolve("config/.credentials.yaml")

    // 只清理本次测试创建的用户目录。
    @After
    fun cleanUp() {
        root.deleteRecursively()
    }

    private suspend fun legacySettings() {
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(fileMounts = mapOf("/home" to NodeStorage.openSnapshot(state)))
            runtime.openSession(options).use { session ->
                session.execute(
                    """
                    const fs = require('node:fs')
                    fs.mkdirSync('/home/.dsh', { recursive: true })
                    fs.writeFileSync('/home/.dsh/.credentials.yaml',
                      'version: 1\nrefs:\n  DEEPSEEK_API_KEY: old-test-value\n  OTHER_KEY: keep-test-value\n', { mode: 0o600 })
                    """.trimIndent(),
                )
            }
        }
    }

    // 旧快照的凭据迁出后，由官方服务更新、重读和清除，不能删掉其它引用或恢复旧值。
    @Test
    fun persistOfficialCredentials() = runBlocking {
        val installed = DshVersions(context).current()
        assumeTrue(installed != null || InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val release = installed ?: DshVersions(context, root).prepare()
        legacySettings()
        val key = "DEEPSEEK_API_KEY"
        val resolve = "await dsh.ctx.credentials.resolve('$key')"
        DshServer.start(context, release, state, work).use { server ->
            assertEquals("old-test-value", server.session.execute("($resolve).value"))
            server.session.execute("await dsh.ctx.credentials.set('$key', 'updated-test-value')")
            assertTrue(credentials.readText().contains("updated-test-value"))
            assertFalse(credentials.readText().contains("old-test-value"))
            server.session.execute("await dsh.close()")
        }
        assertEquals(0, Os.stat(credentials.path).st_mode and 63)
        assertFalse(Json.parseToJsonElement(state.readText()).jsonObject.keys.any { it.contains(".credentials.yaml") })
        assertTrue(work.list().orEmpty().isEmpty())
        credentials.writeText(credentials.readText().replace("updated-test-value", "edited-test-value"))
        DshServer.start(context, release, state, work).use { server ->
            assertEquals("edited-test-value", server.session.execute("($resolve).value"))
            assertEquals("file", server.session.execute("($resolve).source"))
            val changed = credentials.readText().replace("edited-test-value", "live-test-value")
            NodeStorage.Disk.write(credentials, changed.encodeToByteArray())
            withTimeout(10000) {
                while (server.session.execute("($resolve).value") != "live-test-value") delay(100)
            }
            server.session.execute("await dsh.ctx.credentials.unset('$key')")
            server.session.execute("await dsh.close()")
        }
        assertFalse(credentials.readText().contains(key))
        assertTrue(credentials.readText().contains("keep-test-value"))
        Unit
    }
}
