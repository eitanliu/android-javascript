package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.content.Context
import android.os.Bundle
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.snapshots.Snapshot
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.runExample
import com.eitanliu.javascript.sample.pi.PiChatViewModel
import com.eitanliu.javascript.sample.pi.PiClient
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiFailure
import com.eitanliu.javascript.sample.pi.PiLine
import com.eitanliu.javascript.sample.pi.PiProtocol
import com.eitanliu.javascript.sample.pi.PiRecords
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.PiStorage
import com.eitanliu.javascript.sample.pi.keepPiDraft
import com.eitanliu.javascript.sample.pi.piImporter
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class PiExampleTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val directory = Files.createTempDirectory(context.cacheDir.toPath(), "pi-example-").toFile()
    private val preferences = "pi-sample-test"

    // 测试和日常示例分别使用自己的工作目录，脚本失败后也移除测试创建的文件。
    @After
    fun cleanUp() {
        directory.deleteRecursively()
        context.deleteSharedPreferences(preferences)
    }

    private suspend fun example(item: Example, code: String = item.code) = runExample(context, item, code, directory)

    // 三个入口共用当前存储，切换不复制历史、不移除密钥，重开进程只恢复磁盘记录。
    @Test
    fun switchStorage() = runBlocking {
        val settings = PiSettings(context, preferences, directory)
        val connection = PiConnection("https://example.com/v1", "temporary-key", "model", PiProtocol.Responses)
        val chat = PiChatViewModel()
        chat.restore(settings)
        assertEquals(PiStorage.Disk, chat.storage)
        chat.save(settings, connection)
        chat.state.lines.add(PiLine(R.string.pi_user, "disk"))
        chat.state.save()
        chat.select(settings, PiStorage.Memory)
        assertTrue(chat.state.lines.isEmpty())
        assertTrue(chat.connection.sameAs(connection))
        chat.state.lines.add(PiLine(R.string.pi_user, "memory"))
        chat.state.save()
        assertEquals("memory", chat.state.records?.load()?.lines?.single()?.text)
        val restarted = PiChatViewModel()
        restarted.restore(settings)
        assertTrue(restarted.connection.sameAs(connection))
        assertEquals(PiStorage.Memory, restarted.storage)
        assertTrue(restarted.state.lines.isEmpty())
        restarted.select(settings, PiStorage.Disk)
        assertEquals("disk", restarted.state.lines.single().text)
        restarted.select(settings, PiStorage.Memory)
        restarted.save(settings, null)
        assertEquals(PiStorage.Memory, settings.storage())
        assertTrue(settings.read().apiKey.isEmpty())
    }

    // 相同的应用脚本在临时卷连续运行，包含两次打开存储的日志恢复、SQLite 与默认 Worker。
    @Test
    fun runInMemory() = runBlocking {
        val settings = PiSettings(context, preferences, directory)
        val chat = PiChatViewModel()
        chat.restore(settings)
        chat.select(settings, PiStorage.Memory)
        suspend fun run(item: Example, source: String = item.code) = runExample(context, item, source, directory, chat.files)
        assertEquals("assistant · done\nEcho · Pi Durable", run(Example.PiDurable))
        assertEquals("42 + 1 = 43\n42 × 2 = 84", run(Example.PiRecovery))
        assertEquals("SQLite · done\n47 → 84", run(Example.PiSqlite))
        assertEquals("multiply · ok\n42", run(Example.CodeMode))
        assertEquals("42", run(Example.CodeMode, "text(load('product'))"))
        assertTrue(directory.list().orEmpty().isEmpty())
    }

    // 用户改动可在全新编辑器恢复。还原默认脚本时仅删除当前示例的草稿。
    @Test
    fun restoreEditedExamples() = runBlocking {
        withTimeout(10000) {
            for (item in Example.piExamples) {
                val code = item.code + "\n// 示例改动"
                val first = TextFieldState(code)
                val file = directory.resolve(item.name + ".js")
                val save = launch { keepPiDraft(directory, item, first, true) { error("write failed") } }
                while (!file.isFile || file.readText() != code) delay(10)
                save.cancelAndJoin()
                val second = TextFieldState(item.code)
                val restored = launch { keepPiDraft(directory, item, second, true) { error("restore failed") } }
                while (second.text.toString() != code) delay(10)
                second.resetCode(item.code)
                Snapshot.sendApplyNotifications()
                while (file.exists()) delay(10)
                restored.cancelAndJoin()
            }
        }
    }

    // 重建模型时读取实际 Android 偏好和磁盘记录。两种对话独立恢复，换连接不混用，清除后不再自动登录。
    @Test
    fun restoreConnectionAndHistory() = runBlocking {
        val settings = PiSettings(context, preferences, directory)
        val current = PiConnection("https://example.com/v1", "test-key", "example", PiProtocol.Responses)
        val first = PiChatViewModel()
        first.save(settings, current)
        first.state.lines.add(PiLine(R.string.pi_user, "first"))
        first.state.history = JsonArray(listOf(JsonPrimitive("history")))
        first.durable.lines.add(PiLine(R.string.pi_durable, "second"))
        first.durable.useTool = true
        first.state.save()
        first.durable.save()
        val restored = PiChatViewModel()
        restored.restore(PiSettings(context, preferences, directory))
        assertTrue(restored.connection.sameAs(current))
        assertEquals(first.state.lines.toList(), restored.state.lines.toList())
        assertEquals(first.state.history, restored.state.history)
        assertEquals(first.durable.lines.toList(), restored.durable.lines.toList())
        assertTrue(restored.durable.useTool)
        assertTrue(restored.durable.history.isEmpty())
        assertTrue(directory.resolve(preferences).walkTopDown().filter { it.isFile }.none { it.readText().contains(current.apiKey) })
        restored.save(settings, PiConnection(current.baseUrl, "another-key", current.model, current.protocol))
        assertTrue(restored.state.lines.isEmpty() && restored.durable.lines.isEmpty())
        restored.save(settings, current)
        assertEquals("second", restored.durable.lines.single().text)
        restored.state.records?.startNew()
        val fresh = PiChatViewModel()
        fresh.restore(settings)
        assertTrue(fresh.state.lines.isEmpty())
        assertEquals("second", fresh.durable.lines.single().text)
        fresh.save(settings, null)
        assertTrue(context.getSharedPreferences(preferences, Context.MODE_PRIVATE).all.isEmpty())
    }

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
            val options = InstrumentationRegistry.getArguments()
            val durable = options.getString("ordinary") != "true"
            val passage = if (options.getString("long") == "true") {
                val assets = InstrumentationRegistry.getInstrumentation().context.assets
                assets.open("stream-passage.txt").bufferedReader().use { it.readText().trim() }
            } else null
            withTimeout(180000) { verifyLive(connection, durable, passage) }
        }
    }

    private suspend fun verifyLive(connection: PiConnection, durable: Boolean, passage: String?) {
        val client = PiClient(context)
        val records = PiRecords(directory, connection, durable)
        var history = JsonArray(emptyList())
        val rounds = if (passage == null) listOf(false, true) else listOf(false)
        for (tools in rounds) {
            val prompt = when {
                passage != null -> "Do not use any tools. Copy this paragraph exactly, without quotation marks or comments: $passage"
                tools -> context.getString(if (durable) R.string.pi_code_prompt else R.string.pi_tool_prompt)
                durable -> "What is the capital of France? Reply with the city name only."
                else -> "请仅回复以下文字，不加其他内容：Pi AI 流式对话验证成功。"
            }
            val text = StringBuilder()
            var products = 0
            var partial = 0
            val reply = client.send(connection, history, prompt, tools, durable, records) { event ->
                fun field(key: String) = event.getValue(key).jsonPrimitive.content
                when (field("type")) {
                    "text" -> {
                        val chunk = field("text")
                        text.append(chunk)
                        if (passage != null && chunk.isNotEmpty()) {
                            assertTrue(passage.startsWith(text))
                            if (text.length < passage.length) partial++
                        }
                    }
                    "tool" -> if (field("name") == "multiply" && field("result") == "1702") products++
                }
            }
            if (durable) assertTrue(records.directory.resolve("conversation/main.jsonl").length() > 0)
            else assertTrue(reply.history.isNotEmpty())
            assertTrue(connection.apiKey.isEmpty() || !reply.history.toString().contains(connection.apiKey))
            history = reply.history
            val match = when {
                passage != null -> text.toString() == passage
                tools -> text.trim().toString() == "1702"
                durable -> text.trim().startsWith("Paris", ignoreCase = true)
                else -> text.trim().toString() == "Pi AI 流式对话验证成功。"
            }
            val mode = if (durable) "Durable" else "Pi AI"
            val summary = "$mode ${connection.protocol.api} tools=$tools stop=${reply.stop} match=$match " +
                "events=${reply.deltas} code=${reply.codeCalls} nested=${reply.nested} products=$products tokens=${reply.tokens}" +
                if (passage == null) "" else " partial=$partial"
            InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply {
                putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\n$summary\n")
            })
            assertTrue(match && reply.deltas > 0 && reply.stop == "stop")
            if (passage != null) assertTrue(partial > 0)
            assertEquals(if (tools) 1 else 0, products)
            assertEquals(products, reply.calls)
            assertEquals(if (durable) products else 0, reply.codeCalls)
            assertEquals(if (durable) products else 0, reply.nested)
        }
    }

    // 用磁盘目录运行展示脚本，验证对话日志、数据库和中断后可继续的恢复任务。
    @Test
    fun runPackagedPiExamples() = runBlocking {
        assertEquals(
            "assistant · done\nEcho · Pi Durable",
            example(Example.PiDurable),
        )
        assertTrue(directory.resolve("PiDurable/conversation/main.jsonl").length() > 0)
        val recovery = Example.PiRecovery
        assertEquals("42 + 1 = 43\n42 × 2 = 84", example(recovery))
        val changed = recovery.code.replace("amount = 1", "amount = 5")
        assertEquals("42 + 5 = 47\n42 × 2 = 84", example(recovery, changed))
        val error = runCatching { example(recovery, "throw Error('recovery error')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("recovery error"))
        val ticket = directory.resolve("PiRecovery/pending.json")
        assertTrue(ticket.isFile)
        assertEquals("42 + 1 = 43\n42 × 2 = 84", example(recovery))
        assertTrue(!ticket.exists())
        val sqlite = Example.PiSqlite
        assertEquals("SQLite · done\n47 → 84", example(sqlite))
        assertTrue(directory.resolve("PiSqlite/session.sqlite").length() > 0)
        assertTrue(example(Example.PiAi).contains("lookup_model → gpt-4o-mini"))
    }

    // 编辑器里的输入只在内置沙箱执行，失败后仍可运行下一份代码。
    @Test
    fun editCodeModeInSample() = runBlocking {
        val mode = Example.CodeMode
        assertEquals("multiply · ok\n42", example(mode))
        assertEquals("42", example(mode, "text(load('product'))"))
        val probe = "text([typeof host, typeof android, typeof require, typeof process, typeof fetch].join(','))"
        assertEquals("undefined,undefined,undefined,undefined,undefined", example(mode, probe))
        val error = runCatching { example(mode, "throw Error('sample failure')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("sample failure"))
        val edited = "text(await tools.multiply({ a: 37, b: 46 }))"
        assertEquals("multiply · ok\n1702", example(mode, edited))
        val concurrent = """
            const result = await Promise.all([
              tools.multiply({ a: 6, b: 7 }),
              tools.multiply({ a: 8, b: 9 })
            ])
            text(result.join(','))
        """.trimIndent()
        assertEquals("multiply · ok\nmultiply · ok\n42,72", example(mode, concurrent))
    }

    // 挂起记录已完成而展示脚本报错时，重开同一任务读取已提交的结果，不重新发送增量。
    @Test
    fun restoreSettledTasksAfterDisplayFailure() = runBlocking {
        for (item in listOf(Example.PiRecovery, Example.PiSqlite)) {
            val script = item.code + "\nthrow Error('display failure')"
            val failure = runCatching { example(item, script) }.exceptionOrNull()
            assertTrue(failure?.message.orEmpty().contains("display failure"))
            val ticket = directory.resolve(item.name).resolve("pending.json")
            assertTrue(ticket.isFile)
            val expected = if (item == Example.PiRecovery) "42 + 1 = 43\n42 × 2 = 84" else "SQLite · done\n47 → 84"
            assertEquals(expected, example(item, item.code.replace("const amount = ", "const amount = 10 + ")))
            assertTrue(!ticket.exists())
        }
    }
}
