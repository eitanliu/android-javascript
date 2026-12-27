package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.os.Bundle
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.NodeStorage
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID
import kotlin.random.Random

class RoamLiveTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val args = InstrumentationRegistry.getArguments()

    private fun report(text: String) {
        instrumentation.sendStatus(0, Bundle().apply {
            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nRoam $text\n")
        })
    }

    // 磁盘模式由测试脚本分两次启动应用进程，内存模式在同一进程重开服务。仅显式启用时访问真实服务。
    @Test
    fun conversation() = runBlocking {
        assumeTrue(args.getString("live") == "true")
        val id = UUID.fromString(args.getString("case"))
        val phase = args.getString("phase")
        val directory = context.cacheDir.resolve("roam-live-$id")
        val preferences = "test_roam_$id"
        fun clean() {
            context.deleteSharedPreferences(preferences)
            directory.deleteRecursively()
        }
        if (phase == "clean") {
            clean()
            return@runBlocking
        }
        val memory = phase == "memory"
        val restart = phase == "resume"
        require(memory || restart || phase == "start")
        val home = directory.resolve("home")
        val state = directory.resolve("state")
        val challenge = directory.resolve("challenge.json")
        val note = home.resolve("proof.txt")
        val store = if (memory) NodeStorage(NodeStorage.Mode.Memory) else NodeStorage.Disk
        val prior = if (restart) Json.parseToJsonElement(challenge.readText()).jsonObject else null
        if (prior == null) check(directory.mkdir() && home.mkdir())
        var retain = false
        try {
            val profile = PiSettings(context, preferences, directory)
            if (!restart) {
                val supplied = withTimeout(60000) { checkNotNull(piImporter)(context) }
                profile.save(supplied)
            }
            val input = profile.read()
            assertEquals("deepseek-flash", input.model)
            val api = input.protocol.api
            require(api == "openai-responses" || api == "anthropic-messages")
            val proof = prior?.getValue("proof")?.jsonPrimitive?.content ?: Random.nextInt(10000000, 100000000).toString()
            if (prior != null) {
                assertEquals(api, prior.getValue("api").jsonPrimitive.content)
                assertTrue(prior.getValue("pid").jsonPrimitive.int != Process.myPid())
                assertFalse(note.exists())
            } else note.writeText(proof)
            val script = instrumentation.context.assets.open("roam-conversation.mjs").bufferedReader().use { it.readText() }
            suspend fun run(previous: JsonObject? = null) = withTimeout(200000) {
                val settings = buildJsonObject {
                    put("home", "/home")
                    put("model", input.model)
                    put("proof", proof)
                    if (previous != null) put("previous", previous.getValue("session"))
                }
                val workspace = FileAccess(home, writable = true, exposeRealPaths = true)
                RoamServer.start(context, profile, state, store, workspace) { line ->
                    if (line.startsWith("step ")) report(line)
                }.use { server ->
                    val ready = withTimeout(30000) {
                        server.session.execute(
                            """
                            const content = await require('node:fs/promises').readFile('/pi/models.json', 'utf8')
                            const { api, models, baseUrl } = JSON.parse(content).providers.android
                            await server.verifyConnection({ api, model: models[0].id, baseUrl })
                            """.trimIndent(),
                        )
                    }
                    assertEquals("true", ready)
                    val content = server.session.execute(
                        """
                        $script
                        await globalThis.verifyRoam(server, $settings, stage => console.log('step ' + stage))
                        """.trimIndent(),
                    )
                    val result = Json.parseToJsonElement(content).jsonObject
                    server.session.evaluate("server.close()")
                    if (memory) assertFalse(state.exists())
                    if (previous != null) {
                        assertEquals(previous.getValue("session"), result.getValue("session"))
                        assertEquals(previous.getValue("conversation"), result.getValue("conversation"))
                    }
                    verify(result, api, previous != null)
                    result
                }
            }
            val result = run(prior)
            if (prior == null) {
                check(note.delete())
                if (memory) {
                    run(result)
                } else {
                    val ticket = buildJsonObject {
                        put("api", api)
                        put("session", result.getValue("session"))
                        put("conversation", result.getValue("conversation"))
                        put("pid", Process.myPid())
                        put("proof", proof)
                    }
                    challenge.writeText(ticket.toString())
                    retain = true
                }
            }
        } finally {
            if (!retain) clean()
        }
    }

    private fun verify(result: JsonObject, api: String, resumed: Boolean) {
        val rounds = result.getValue("rounds").jsonArray
        val history = result.getValue("history").jsonPrimitive.int
        report("history=$history rounds=$rounds")
        val phases = if (resumed) listOf("resume") else listOf("stream", "tool")
        assertEquals(phases, rounds.map { it.jsonObject.getValue("phase").jsonPrimitive.content })
        for (round in rounds) {
            fun field(name: String) = round.jsonObject.getValue(name).jsonPrimitive
            assertEquals(api, field("api").content)
            assertEquals("deepseek-flash", field("model").content)
            assertEquals("stop", field("stop").content)
            assertTrue(field("match").boolean)
            val tools = if (field("phase").content == "tool") 1 else 0
            assertEquals(tools, field("calls").int)
            assertEquals(tools, field("results").int)
            assertEquals(tools, field("reads").int)
            if (field("phase").content == "stream") {
                assertTrue(field("partial").int > 0 && field("ordered").boolean)
            }
        }
    }
}
