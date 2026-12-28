package com.eitanliu.javascript.sample

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NodeStorage
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiLine
import com.eitanliu.javascript.sample.pi.PiProtocol
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.roam.RoamServer
import com.eitanliu.javascript.sample.pi.update.PiRelease
import com.eitanliu.javascript.sample.pi.update.PiVersions
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class PiUpgradeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val arguments = InstrumentationRegistry.getArguments()

    // 在旧版挂起两种存储的任务，安装新版后直接打开同一目录，核对工具去重和会话连续性。
    @Test
    fun continueAfterUpgrade() = runBlocking {
        assumeTrue(arguments.getString("piUpgrade") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "upgrade-").toFile()
        fun versions() = PiVersions(context, root.resolve("versions"), "test_pi_upgrade")
        fun settings() = PiSettings(context, "test_pi_data", root.resolve("pi"))
        try {
            val before = versions().install("1.11.0")
            versions().select(before)
            val profile = PiConnection("https://example.invalid/v1", "sample-key", "sample-model", PiProtocol.Responses)
            settings().save(profile)
            val history = JsonArray(listOf(JsonPrimitive("kept")))
            settings().records(profile, false).save(history, listOf(PiLine(R.string.pi_user, "hello")), false)
            val home = root.resolve("work").apply { mkdir() }
            home.resolve("keep.txt").writeText("saved")
            val session = worker(versions().current(), settings(), home, root.resolve("server"))
            val tickets = listOf("jsonl", "sqlite").associateWith { kind ->
                durable(versions().current(), root.resolve(kind), kind)
            }
            Log.i("PiUpgradeTest", "1.11.0 ready")
            val after = versions().install("1.12.0")
            assertEquals(before, versions().current())
            versions().select(after)
            val actual = versions().current()
            assertEquals("1.12.0", actual.version)
            for ((kind, ticket) in tickets) {
                val reply = Json.parseToJsonElement(durable(actual, root.resolve(kind), kind, ticket)).jsonObject
                for ((key, value) in mapOf("answer" to "47", "next" to "84", "products" to "0",
                    "duplicateCalls" to "0", "sameSubmission" to "true")
                ) {
                    assertEquals(kind + "/" + key, value, reply.getValue(key).jsonPrimitive.content)
                }
            }
            assertEquals(session, worker(actual, settings(), home, root.resolve("server"), session))
            assertTrue(profile.sameAs(settings().read()))
            assertEquals(history, settings().records(profile, false).load()?.history)
            assertEquals("saved", home.resolve("keep.txt").readText())
            Log.i("PiUpgradeTest", "1.12.0 restored JSONL, SQLite, Worker, settings, chat and files")
        } finally {
            context.deleteSharedPreferences("test_pi_upgrade")
            context.deleteSharedPreferences("test_pi_data")
            root.deleteRecursively()
        }
        Unit
    }

    private suspend fun durable(release: PiRelease, root: File, kind: String, ticket: String? = null): String {
        val options = SessionOptions(
            modules = release.modules(context, "pi-ai"),
            fileAccess = NodeStorage.Disk.writableDirectory(root),
        )
        val path = if (kind == "sqlite") "/session.sqlite" else "/state"
        val action = if (ticket == null) "park('$path', options)" else "resume('$path', $ticket, 5, options)"
        return JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    import { park, resume } from './recovery.mjs'
                    const options = { storage: '$kind', requestId: 'test-upgrade' }
                    await $action
                    """.trimIndent(),
                )
                if (ticket == null) Json.parseToJsonElement(result).jsonObject.getValue("ticket").toString() else result
            }
        }
    }

    private suspend fun worker(release: PiRelease, settings: PiSettings, home: File, root: File, id: String? = null) =
        RoamServer.start(context, settings, root, workspace = home, release = release).use { server ->
            val result = server.session.execute(
                """
                const id = ${JsonPrimitive(id)}
                const { runner, session, release } = await (id ? server.openWorker(id) : server.startWorker('Upgrade'))
                try {
                  while (runner.state()[session]?.status === 'starting') await new Promise(r => setTimeout(r, 25))
                  if (runner.state()[session]?.status !== 'running') throw Error('Worker failed to start')
                } finally {
                  release()
                  await runner.stop(session)
                }
                session
                """.trimIndent(),
            )
            server.session.evaluate("server.close()")
            result
        }
}
