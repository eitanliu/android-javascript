package com.eitanliu.javascript.sample

import android.content.Context
import androidx.core.content.edit
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.PiChatViewModel
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiFailure
import com.eitanliu.javascript.sample.pi.PiLine
import com.eitanliu.javascript.sample.pi.PiProtocol
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.PiStorage
import com.eitanliu.javascript.sample.pi.normalized
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class PiModelsFileTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "pi-models-").toFile()
    private val name = "test_pi_models"
    private val settings = PiSettings(context, name, root)
    private val file = root.resolve("config/models.json")
    private val preferences = context.getSharedPreferences(name, Context.MODE_PRIVATE)

    private fun providers() = Json.parseToJsonElement(file.readText()).jsonObject.getValue("providers").jsonObject

    // 清除本次使用的测试偏好与文件。
    @After
    fun cleanUp() {
        root.deleteRecursively()
        context.deleteSharedPreferences(name)
    }

    private fun legacy(profile: PiConnection) {
        preferences.edit(commit = true) {
            putString("api", profile.protocol.api)
            putString("baseUrl", profile.baseUrl)
            putString("apiKey", profile.apiKey)
            putString("model", profile.model)
        }
    }

    // 从只有偏好的旧安装恢复，补写官方文件并迁移规范化地址对应的两种会话。
    @Test
    fun restorePreviousSettings() = runBlocking {
        val profile = PiConnection("https://example.com/gateway/v1/messages", "!key\$VALUE", "one", PiProtocol.Messages)
        legacy(profile)
        for (durable in listOf(false, true)) {
            settings.records(profile, durable).save(JsonArray(emptyList()), listOf(PiLine(R.string.pi_user, "kept")), false)
        }
        val model = PiChatViewModel()
        model.restore(settings)
        assertTrue(profile.normalized().sameAs(model.connection))
        assertEquals("kept", model.state.lines.single().text)
        assertEquals("kept", model.durable.lines.single().text)
        assertTrue(preferences.all.isEmpty())
        val provider = providers().getValue("android").jsonObject
        assertEquals("https://example.com/gateway", provider.getValue("baseUrl").jsonPrimitive.content)
        assertEquals("\$!key\$\$VALUE", provider.getValue("apiKey").jsonPrimitive.content)
        assertEquals("one", provider.getValue("models").jsonArray.first().jsonObject.getValue("id").jsonPrimitive.content)
        assertTrue(file.delete())
        assertEquals("", settings.read().model)
        model.save(settings, profile)
        assertTrue(file.isFile)
        assertEquals(provider, providers().getValue("android"))
        context.deleteSharedPreferences(name)
        assertTrue(profile.normalized().sameAs(PiSettings(context, name, root).read()))
    }

    // 已有官方配置优先。重启读取直接编辑的文件，旧偏好不能把清除的密钥写回。
    @Test
    fun preferOfficialFile() = runBlocking {
        settings.select(PiStorage.Memory)
        val current = PiConnection("https://example.com/v1", "!key\$VALUE\$!\$\$", "current")
        settings.save(current)
        assertEquals(setOf("memory"), preferences.all.keys)
        legacy(PiConnection("https://old.example.com", "old-key", "old"))
        assertTrue(current.sameAs(settings.read()))
        assertEquals(setOf("memory"), preferences.all.keys)
        file.writeText(file.readText().replace("current", "edited"))
        val reopened = PiSettings(context, name, root).read()
        assertEquals("edited", reopened.model)
        assertEquals(current.apiKey, reopened.apiKey)
        assertFalse(file.readText().contains("old-key"))
    }

    // 旧偏好只在迁移成功后删除。文件修复后重试，不能把命令引用作为密钥发给模型。
    @Test
    fun retainLegacyUntilSaved() = runBlocking {
        val old = PiConnection("https://example.com/v1", "kept-key", "one")
        legacy(old)
        check(file.parentFile!!.mkdirs())
        file.writeText("{broken")
        assertTrue(runCatching { settings.read() }.exceptionOrNull() is PiFailure)
        assertEquals(old.apiKey, preferences.getString("apiKey", null))
        assertEquals("{broken", file.readText())
        check(file.delete())
        assertTrue(old.sameAs(settings.read()))
        assertTrue(preferences.all.isEmpty())
        val original = file.readText()
        for (reference in listOf("!command", "\$NAME", "\${NAME}")) {
            file.writeText(original.replace(old.apiKey, reference))
            assertTrue(runCatching { settings.read() }.exceptionOrNull() is PiFailure)
        }
    }

    // 切换协议和模型、改为免密或清除配置均立即更新文件，保留独立提供商及其它自定义字段。
    @Test
    fun updateOnlyManagedProvider() = runBlocking {
        settings.select(PiStorage.Memory)
        settings.save(PiConnection("https://example.com", "key-one", "one"))
        val first = providers().getValue("android").jsonObject
        assertEquals("https://example.com/v1", first.getValue("baseUrl").jsonPrimitive.content)
        assertEquals("key-one", first.getValue("apiKey").jsonPrimitive.content)
        assertTrue("compat" in first)
        file.writeText(
            """
            {
              // 另一个提供商属于用户。
              "providers": {
                "other": {"apiKey": "other-key"},
                "android": {
                  "api": "openai-completions",
                  "compat": {"supportsStore": false, "supportsDeveloperRole": true},
                  "headers": {"X-Client": "application"},
                  "models": [
                    {"id": "one"},
                    {"id": "two", "baseUrl": "https://old.example.com", "api": "anthropic-messages", "contextWindow": 12000},
                    {"id": "keep"}
                  ],
                },
              }
            }
            """.trimIndent(),
        )
        val next = PiConnection("https://example.com/gateway/v1/responses", "key-two", "two", PiProtocol.Responses)
        settings.save(next)
        val changed = providers().getValue("android").jsonObject
        assertEquals("https://example.com/gateway/v1", changed.getValue("baseUrl").jsonPrimitive.content)
        assertEquals("key-two", changed.getValue("apiKey").jsonPrimitive.content)
        assertEquals("openai-responses", changed.getValue("api").jsonPrimitive.content)
        val models = changed.getValue("models").jsonArray
        assertEquals(listOf("two", "keep"), models.map { it.jsonObject.getValue("id").jsonPrimitive.content })
        val selected = models.first().jsonObject
        assertFalse("baseUrl" in selected || "api" in selected)
        assertEquals("12000", selected.getValue("contextWindow").jsonPrimitive.content)
        assertTrue("headers" in changed)
        assertEquals(setOf("supportsDeveloperRole"), changed.getValue("compat").jsonObject.keys)
        settings.save(PiConnection(next.baseUrl, "", next.model, next.protocol))
        assertFalse("apiKey" in providers().getValue("android").jsonObject)
        settings.save(null)
        assertTrue(settings.read().apiKey.isEmpty())
        assertEquals(PiStorage.Memory, settings.storage())
        assertEquals(setOf("other"), providers().keys)
        assertEquals("other-key", providers().getValue("other").jsonObject.getValue("apiKey").jsonPrimitive.content)
    }

    // 文件损坏时保留原文和已打开的连接，重启显示读取失败，不从其它存储恢复密钥。
    @Test
    fun rejectDamagedConfiguration() = runBlocking {
        val previous = PiConnection("https://example.com/v1", "old-key", "one")
        val chat = PiChatViewModel()
        chat.save(settings, previous)
        file.writeText("{broken")
        val failure = runCatching { chat.save(settings, PiConnection(previous.baseUrl, "new-key", "two")) }.exceptionOrNull()
        assertEquals(R.string.pi_models_store_error, (failure as? PiFailure)?.messageId)
        assertTrue(chat.connection.sameAs(previous))
        var error: Int? = null
        val restored = PiChatViewModel()
        restored.restore(settings) { error = it.messageId }
        assertEquals(R.string.pi_models_store_error, error)
        assertEquals("", restored.connection.apiKey)
        assertEquals("{broken", file.readText())
    }
}
