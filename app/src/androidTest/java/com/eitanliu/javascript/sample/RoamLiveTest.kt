package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.process.NodeCommands
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeStorage
import android.os.Bundle
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.piModules
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.piImporter
import com.eitanliu.javascript.sample.pi.roam.RoamServer
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.UUID
import kotlin.random.Random

class RoamLiveTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val args = InstrumentationRegistry.getArguments()
    private val suite = args.getString("suite") ?: "roam"
    private fun script(name: String) = instrumentation.context.assets.open(name).bufferedReader().use { it.readText() }

    private fun report(text: String) {
        instrumentation.sendStatus(0, Bundle().apply {
            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nRoam $text\n")
        })
    }

    // 两个 SDK 独立运行，从测试 APK 补充工具和 MCP，不安装或启动 Roam。
    private suspend fun workspaceModules(): NodeProject.Sources {
        val modules = piModules(context)
        val extras = NodeProject.load(instrumentation.context.assets, "pi-ai")
        for ((name, content) in extras) modules.putIfAbsent(name, content)
        return modules
    }

    // 断网且尚未使用 Roam 时，工具测试所需的 SDK 入口也能在系统引擎内加载。
    @Test
    fun loadWorkspaceTools() = runBlocking {
        val modules = workspaceModules()
        assertFalse(modules.keys.any { it.startsWith("node_modules/@earendil-works/pi-roam/") })
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = modules)).use { session ->
                val result = session.execute(
                    """
                    ${script("workspace-turns.mjs")}
                    ${script("sdk-workspace.mjs")}
                    typeof verifySdkWorkspace
                    """.trimIndent(),
                )
                assertEquals("function", result)
            }
        }
    }

    // 磁盘模式由测试脚本分两次启动应用进程，内存模式在同一进程重开服务。仅显式启用时访问真实服务。
    @Test
    fun conversation() = runBlocking {
        assumeTrue(args.getString("live") == "true")
        val id = UUID.fromString(args.getString("case"))
        val phase = args.getString("phase")
        val tools = args.getString("tools") == "true"
        require(suite == "roam" || tools && (suite == "ai" || suite == "durable"))
        val directory = context.cacheDir.resolve("roam-live-$id")
        val home = if (tools) Workspace.directory(context).resolve("roam-test-$id") else directory.resolve("home")
        val preferences = "test_roam_$id"
        fun clean() {
            context.deleteSharedPreferences(preferences)
            if (tools) home.deleteRecursively()
            directory.deleteRecursively()
        }
        if (phase == "clean") {
            clean()
            for (step in listOf("start", "memory", "resume")) {
                context.cacheDir.resolve("roam-result-$id-$step.json").delete()
            }
            return@runBlocking
        }
        val memory = phase == "memory"
        val restart = phase == "resume"
        require(memory || restart || phase == "start")
        val state = directory.resolve("state")
        val challenge = directory.resolve("challenge.json")
        val note = home.resolve("proof.txt")
        val store = if (memory) NodeStorage(NodeStorage.Mode.Memory) else NodeStorage.Disk
        val prior = if (restart) Json.parseToJsonElement(challenge.readText()).jsonObject else null
        if (prior == null) {
            context.cacheDir.resolve("pi-ai-import").delete()
            check(directory.mkdir() && home.mkdir())
        }
        val receipt = context.cacheDir.resolve("roam-result-$id-$phase.json")
        val summaries = mutableListOf<JsonObject>()
        var retain = false
        try {
            val profile = PiSettings(context, preferences, directory)
            if (!restart) {
                val supplied = withTimeout(60000) { checkNotNull(piImporter)(context) }
                profile.save(supplied)
                if (tools) prepareTools(profile, home)
            }
            val input = profile.read()
            assertEquals("deepseek-flash", input.model)
            val api = input.protocol.api
            require(api == "openai-responses" || api == "anthropic-messages")
            val proof = prior?.getValue("proof")?.jsonPrimitive?.content ?: Random.nextInt(10000000, 100000000).toString()
            if (prior != null) {
                assertEquals(api, prior.getValue("api").jsonPrimitive.content)
                assertEquals(suite, prior.getValue("suite").jsonPrimitive.content)
                assertTrue(prior.getValue("pid").jsonPrimitive.int != Process.myPid())
                assertFalse(note.exists())
            } else note.writeText(proof)
            suspend fun run(previous: JsonObject? = null, expected: String = proof) = withTimeout(200000) {
                fun record(result: JsonObject): JsonObject {
                    if (memory) assertFalse(state.exists())
                    verify(result, api, previous != null, tools)
                    summaries.add(buildJsonObject {
                        put("suite", suite)
                        put("history", result.getValue("history"))
                        put("rounds", result.getValue("rounds"))
                    })
                    return result
                }
                if (suite != "roam") {
                    val result = runSdk(input, state, store, home, expected, previous != null)
                    return@withTimeout record(result)
                }
                val settings = buildJsonObject {
                    put("home", "/home")
                    put("model", input.model)
                    put("proof", expected)
                    put("tools", tools)
                    if (!tools && previous == null) put("paragraph", script("stream-passage.txt").trim())
                    if (previous != null) put("previous", previous.getValue("session"))
                }
                RoamServer.start(context, profile, state, store, home) { line ->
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
                    if (tools && previous == null) startCounter(server)
                    val content = server.session.execute(
                        """
                        ${script("workspace-turns.mjs")}
                        ${script("roam-conversation.mjs")}
                        await globalThis.verifyRoam(server, $settings, stage => console.log('step ' + stage))
                        """.trimIndent(),
                    )
                    val result = Json.parseToJsonElement(content).jsonObject
                    if (tools && previous == null) checkCounter(server, proof)
                    server.session.evaluate("server.close()")
                    if (previous != null) {
                        assertEquals(previous.getValue("session"), result.getValue("session"))
                        assertEquals(previous.getValue("conversation"), result.getValue("conversation"))
                    }
                    record(result)
                }
            }
            val result = run(prior)
            if (prior == null) {
                if (tools) verifyWorkspace(home, proof)
                check(note.delete())
                val answer = if (tools) (proof.toInt() + 20).toString() else proof
                if (memory) {
                    run(result, answer)
                } else {
                    val ticket = buildJsonObject {
                        put("api", api)
                        put("suite", suite)
                        if (suite == "roam") {
                            put("session", result.getValue("session"))
                            put("conversation", result.getValue("conversation"))
                        }
                        put("pid", Process.myPid())
                        put("proof", answer)
                    }
                    challenge.writeText(ticket.toString())
                    retain = true
                }
            }
            // ADB 临时断开时可取回本轮已经验证的回执。文件只含统计，不含问题、回复或连接字段。
            receipt.writeText(JsonArray(summaries).toString())
        } catch (failure: Throwable) {
            receipt.writeText("[]")
            throw failure
        } finally {
            if (!retain) clean()
        }
    }

    private suspend fun runSdk(
        input: PiConnection,
        state: File,
        store: NodeStorage,
        home: File,
        proof: String,
        previous: Boolean,
    ): JsonObject {
        val modules = workspaceModules()
        val network = input.network()
        val commands = NodeCommands(home, "/home")
        val result = JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(
                modules = modules,
                functions = mapOf("input" to { input.fields() }),
                fileAccess = FileAccess(home, writable = true, exposeRealPaths = true),
                fileMount = "/home",
                fileMounts = mapOf("/state" to store.writableDirectory(state)),
                networkAccess = network,
                socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(port = 0))),
                childProcessAccess = runtime.scriptProcesses(commands, commands::script),
                onConsole = { if (it.startsWith("step ")) report(it) },
            )
            runtime.openSession(options).use { session ->
                if (!previous) {
                    val origin = session.execute(
                        """
                        ${script("http-mcp.mjs")}
                        globalThis.counter = await openTestMcp()
                        new URL(counter.url).origin
                        """.trimIndent(),
                    )
                    network.updateOrigins(setOf(origin))
                }
                val settings = buildJsonObject {
                    put("sdk", suite)
                    put("home", "/home")
                    put("directory", "/state")
                    put("previous", previous)
                    put("proof", proof)
                }
                val output = session.execute(
                    """
                    import { provider } from './chat.mjs'
                    ${script("workspace-turns.mjs")}
                    ${script("sdk-workspace.mjs")}
                    const options = { ...await host.input(), ...$settings, mcp: globalThis.counter?.url }
                    await verifySdkWorkspace(options, provider, stage => console.log('step ' + stage))
                    """.trimIndent(),
                )
                if (!previous) verifyCounter(session.execute("await counter.close(); counter.events"), proof)
                Json.parseToJsonElement(output).jsonObject
            }
        }
        val log = state.resolve(if (suite == "ai") "messages.json" else "main.jsonl")
        val bytes = checkNotNull(store.read(log))
        assertTrue(bytes.isNotEmpty())
        assertTrue(input.apiKey.isEmpty() || !bytes.decodeToString().contains(input.apiKey))
        return result
    }

    private fun prepareTools(profile: PiSettings, home: File) {
        val file = "workspace-mcp.mjs"
        instrumentation.context.assets.open(file).use { input ->
            home.resolve(file).outputStream().use { input.copyTo(it) }
        }
        if (suite != "roam") return
        val config = buildJsonObject {
            putJsonObject("mcpServers") {
                putJsonObject("workspace") {
                    put("command", "node")
                    put("args", buildJsonArray { add(file) })
                    put("cwd", "/home")
                }
            }
        }
        profile.models.directory.resolve("mcp.json").writeText(config.toString())
    }

    private suspend fun startCounter(server: RoamServer) {
        server.session.execute(
            """
            import { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1'
            import { makeThing, People, Things } from '@earendil-works/pi-roam/v1/server'
            import { McpServerKind } from '@earendil-works/pi-roam/v1/mcp'
            ${script("http-mcp.mjs")}
            globalThis.counter = await openTestMcp()
            globalThis.counterId = await server.host.root(async ctx => {
              const { person } = await (await ctx.get(People, {})).owner({}, ctx)
              const things = await ctx.get(Things, {})
              const { thing } = await makeThing(things, McpServerKind, {
                workspace: await things.pi({}, ctx), name: 'counter', by: { kind: 'person', person },
                input: { transport: { kind: 'http', url: counter.url } },
              }, ctx)
              return thing
            }, context)
            """.trimIndent(),
        )
    }

    private suspend fun checkCounter(server: RoamServer, proof: String) {
        val output = server.session.execute(
            """
            import { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1'
            import { Things } from '@earendil-works/pi-roam/v1/server'
            await server.host.root(async ctx => (await ctx.get(Things, {})).remove({ thing: counterId }, ctx), context)
            await counter.close()
            counter.events
            """.trimIndent(),
        )
        verifyCounter(output, proof)
    }

    private fun verifyCounter(output: String, proof: String) {
        val messages = Json.parseToJsonElement(output).jsonArray.map { it.jsonObject }
        val call = checkMcp(messages, "finish")
        assertEquals(proof.toInt() + 3, call.getValue("value").jsonPrimitive.int)
    }

    private fun checkMcp(messages: List<JsonObject>, name: String): JsonObject {
        val methods = messages.map { it.getValue("method").jsonPrimitive.content }
        assertTrue(methods.containsAll(listOf("initialize", "notifications/initialized", "tools/list", "tools/call")))
        assertEquals(1, methods.count { it == "tools/call" })
        val call = messages[methods.indexOf("tools/call")]
        assertEquals(name, call.getValue("name").jsonPrimitive.content)
        return call
    }

    private fun verifyWorkspace(home: File, proof: String) {
        val messages = home.resolve("stdio.jsonl").readLines().map { Json.parseToJsonElement(it).jsonObject }
        checkMcp(messages, "inspect")
        for (name in listOf("task.txt", "checked.txt")) {
            val file = home.resolve(name)
            assertEquals("ticket=$proof stage=ready", file.readText().trimEnd())
            check(file.delete())
        }
    }

    private fun verify(result: JsonObject, api: String, resumed: Boolean, workspace: Boolean) {
        val rounds = result.getValue("rounds").jsonArray
        val history = result.getValue("history").jsonPrimitive.int
        report("suite=$suite history=$history rounds=$rounds")
        if (resumed && workspace) assertEquals(if (suite == "ai") 24 else 25, history)
        val phases = when {
            resumed -> listOf("resume")
            workspace -> listOf("read", "write", "edit", "bash", "stdio", "http")
            else -> listOf("stream", "tool")
        }
        assertEquals(phases, rounds.map { it.jsonObject.getValue("phase").jsonPrimitive.content })
        for (round in rounds) {
            fun field(name: String) = round.jsonObject.getValue(name).jsonPrimitive
            assertEquals(api, field("api").content)
            assertEquals("deepseek-flash", field("model").content)
            assertEquals("stop", field("stop").content)
            assertTrue(field("match").boolean)
            val phase = field("phase").content
            val tools = if (phase == "stream" || phase == "resume") 0 else 1
            assertEquals(tools, field("calls").int)
            assertEquals(tools, field("results").int)
            assertEquals(if (phase == "tool" || phase == "read") 1 else 0, field("reads").int)
            if (workspace && !resumed) assertTrue(field("verified").boolean)
            if (field("phase").content == "stream") {
                assertTrue(field("partial").int > 0 && field("ordered").boolean)
            }
        }
    }
}
