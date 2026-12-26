package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PiExampleTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // DOM 示例能打开普通 HTTP 网页时，远程模型请求仍须在发送前拒绝明文连接。
    @Test
    fun requireHttpsForRemoteModels() = runBlocking {
        val connection = PiConnection("http://model.example.invalid/v1")
        val error = runCatching { PiClient(context).models(connection) }.exceptionOrNull()
        assertEquals(R.string.pi_https_required, (error as? PiFailure)?.messageId)
    }

    // 连接配置共用，历史彼此独立。显式启用实时测试后通过调试管道接收凭据，日志只输出对照指标。
    @Test
    fun checkDurableChat() = runBlocking {
        val chat = PiChatViewModel()
        chat.configure(PiConnection(model = "first"))
        chat.durable.history = JsonArray(listOf(JsonPrimitive("example")))
        assertTrue(chat.state.history.isEmpty())
        chat.configure(PiConnection(model = "second"))
        assertTrue(chat.durable.history.isEmpty())
        assertTrue(chat.durable.connection.sameAs(chat.state.connection))
        if (InstrumentationRegistry.getArguments().getString("live") == "true") {
            val read = checkNotNull(piImporter)
            val connection = withTimeout(60000) { read(context) }
            val durable = InstrumentationRegistry.getArguments().getString("ordinary") != "true"
            withTimeout(180000) { verifyLive(connection, durable) }
        }
    }

    private suspend fun verifyLive(connection: PiConnection, durable: Boolean) {
        val client = PiClient(context)
        var history = JsonArray(emptyList())
        for (tools in listOf(false, true)) {
            val prompt = when {
                tools -> context.getString(if (durable) R.string.pi_code_prompt else R.string.pi_tool_prompt)
                durable -> "What is the capital of France? Reply with the city name only."
                else -> "请仅回复以下文字，不加其他内容：Pi AI 流式对话验证成功。"
            }
            val text = StringBuilder()
            var products = 0
            val reply = client.send(connection, history, prompt, tools, durable = durable) { event ->
                fun field(key: String) = event.getValue(key).jsonPrimitive.content
                when (field("type")) {
                    "text" -> text.append(field("text"))
                    "tool" -> if (field("name") == "multiply" && field("result") == "1702") products++
                }
            }
            assertTrue(reply.history.isNotEmpty())
            assertTrue(connection.apiKey.isEmpty() || !reply.history.toString().contains(connection.apiKey))
            history = reply.history
            val match = when {
                tools -> text.trim().toString() == "1702"
                durable -> text.trim().startsWith("Paris", ignoreCase = true)
                else -> text.trim().toString() == "Pi AI 流式对话验证成功。"
            }
            val mode = if (durable) "Durable" else "Pi AI"
            val summary = "$mode ${connection.protocol.api} tools=$tools stop=${reply.stop} match=$match " +
                "events=${reply.deltas} code=${reply.codeCalls} nested=${reply.nested} products=$products tokens=${reply.tokens}"
            InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\n$summary\n")
            })
            assertTrue(match && reply.deltas > 0 && reply.stop == "stop")
            assertEquals(if (tools) 1 else 0, products)
            assertEquals(products, reply.calls)
            assertEquals(if (durable) products else 0, reply.codeCalls)
            assertEquals(if (durable) products else 0, reply.nested)
        }
    }

    // 执行应用内实际展示的脚本。切换示例后依然能运行原来的查询，且恢复任务不留下日志。
    @Test
    fun runPackagedPiExamples() = runBlocking {
        fun logs() = context.cacheDir.list().orEmpty().filter { it.startsWith("pi-durable-") }.toSet()
        val before = logs()
        assertEquals(
            "assistant · done\nEcho · Pi Durable",
            runExample(context, Example.PiDurable, Example.PiDurable.code),
        )
        val recovery = Example.PiRecovery
        assertEquals("42 + 1 = 43\n42 × 2 = 84", runExample(context, recovery, recovery.code))
        val changed = recovery.code.replace("amount = 1", "amount = 5")
        assertEquals("42 + 5 = 47\n42 × 2 = 84", runExample(context, recovery, changed))
        val error = runCatching { runExample(context, recovery, "throw Error('recovery error')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("recovery error"))
        val sqlite = Example.PiSqlite
        assertEquals("SQLite · done\n47 → 84", runExample(context, sqlite, sqlite.code))
        assertEquals(before, logs())
        assertTrue(runExample(context, Example.PiAi, Example.PiAi.code).contains("lookup_model → gpt-4o-mini"))
    }

    // 编辑器里的输入只在内置沙箱执行，失败后仍可运行下一份代码。
    @Test
    fun editCodeModeInSample() = runBlocking {
        val example = Example.CodeMode
        assertEquals("multiply · ok\n42", runExample(context, example, example.code))
        val probe = "text([typeof host, typeof android, typeof require, typeof process, typeof fetch].join(','))"
        assertEquals("undefined,undefined,undefined,undefined,undefined", runExample(context, example, probe))
        val error = runCatching { runExample(context, example, "throw Error('sample failure')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("sample failure"))
        val edited = "text(await tools.multiply({ a: 37, b: 46 }))"
        assertEquals("multiply · ok\n1702", runExample(context, example, edited))
        val concurrent = """
            const result = await Promise.all([
              tools.multiply({ a: 6, b: 7 }),
              tools.multiply({ a: 8, b: 9 })
            ])
            text(result.join(','))
        """.trimIndent()
        assertEquals("multiply · ok\nmultiply · ok\n42,72", runExample(context, example, concurrent))
    }
}
