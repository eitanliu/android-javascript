package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.dsh.DshServer
import com.eitanliu.javascript.sample.dsh.DshVersions
import com.eitanliu.javascript.sample.pi.piImporter
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID
import kotlin.random.Random

class DshLiveTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val args = InstrumentationRegistry.getArguments()

    private fun asset(name: String) = instrumentation.context.assets.open(name).bufferedReader().use { it.readText() }

    // 仅按显式请求运行。私有管道接收项目配置，独立目录存放临时凭据、会话和工具文件。
    @Test
    fun conversation() = runBlocking {
        assumeTrue(args.getString("live") == "true")
        val id = UUID.fromString(args.getString("case"))
        val root = context.cacheDir.resolve("dsh-live-$id")
        check(root.mkdir())
        try {
            val input = withTimeout(60000) { checkNotNull(piImporter)(context) }
            val api = input.protocol.api
            require(api == "anthropic-messages" || api == "openai-responses")
            assertEquals(args.getString("api"), api)
            assertEquals("deepseek-flash", input.model)
            val version = checkNotNull(args.getString("version"))
            val release = DshVersions(context).local().firstOrNull { it.version == version }
                ?: DshVersions(context, root).activate(version)
            val proof = Random.nextInt(10000000, 100000000).toString()
            val work = root.resolve("work").apply { check(mkdir()) }
            work.resolve("proof.txt").writeText(proof)
            val state = root.resolve("state.json")
            val script = asset("dsh-conversation.mjs")
            val output = withTimeout(240000) {
                DshServer.start(
                    context, release, state, work,
                    functions = mapOf("input" to { input.fields() }),
                ).use { setup ->
                    setup.session.execute("$script\nawait saveDshConnection(dsh.ctx, await host.input())")
                    setup.session.execute("await dsh.close()")
                }
                check(root.resolve("config/.credentials.yaml").isFile)
                check(!state.readText().contains(".credentials.yaml"))
                DshServer.start(context, release, state, work).use { server ->
                    val result = server.session.execute(
                        """
                        $script
                        const paragraph = ${JsonPrimitive(asset("stream-passage.txt").trim())}
                        const summary = await verifyDshConversation(dsh.ctx, '$api', '/workspace', paragraph, '$proof')
                        ;({ version: dsh.version, ...summary })
                        """.trimIndent(),
                    )
                    server.session.execute("await dsh.close()")
                    result
                }
            }
            val summary = Json.parseToJsonElement(output).jsonObject
            assertEquals(api, summary.getValue("api").jsonPrimitive.content)
            assertEquals(version, summary.getValue("version").jsonPrimitive.content)
            assertEquals(input.model, summary.getValue("model").jsonPrimitive.content)
            assertEquals("file", summary.getValue("credential").jsonPrimitive.content)
            check(input.apiKey.isEmpty() || !output.contains(input.apiKey))
            instrumentation.sendStatus(0, Bundle().apply {
                putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nDSH $output\n")
            })
        } finally {
            check(root.deleteRecursively())
        }
    }
}
