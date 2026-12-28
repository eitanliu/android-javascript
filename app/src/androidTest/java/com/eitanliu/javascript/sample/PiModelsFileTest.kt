package com.eitanliu.javascript.sample

import android.content.Context
import androidx.core.content.edit
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.PiChatViewModel
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiFailure
import com.eitanliu.javascript.sample.pi.PiProtocol
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.PiStorage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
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

    private fun providers() = Json.parseToJsonElement(file.readText()).jsonObject.getValue("providers").jsonObject

    // 清除本次使用的测试偏好与文件。
    @After
    fun cleanUp() {
        root.deleteRecursively()
        context.deleteSharedPreferences(name)
    }

    // 从只有偏好的旧安装恢复，补写缺失文件。原地址保存在偏好，提供程序读取规范化的地址。
    @Test
    fun restorePreviousSettings() = runBlocking {
        val profile = PiConnection("https://example.com/gateway/v1/messages", "!key\$VALUE", "one", PiProtocol.Messages)
        context.getSharedPreferences(name, Context.MODE_PRIVATE).edit(commit = true) {
            putString("api", profile.protocol.api)
            putString("baseUrl", profile.baseUrl)
            putString("apiKey", profile.apiKey)
            putString("model", profile.model)
        }
        val model = PiChatViewModel()
        model.restore(settings)
        assertTrue(profile.sameAs(model.connection))
        val provider = providers().getValue("android").jsonObject
        assertEquals("https://example.com/gateway", provider.getValue("baseUrl").jsonPrimitive.content)
        assertEquals("\$!key\$\$VALUE", provider.getValue("apiKey").jsonPrimitive.content)
        assertEquals("one", provider.getValue("models").jsonArray.first().jsonObject.getValue("id").jsonPrimitive.content)
        assertTrue(file.delete())
        model.save(settings, profile)
        assertTrue(file.isFile)
        assertEquals(provider, providers().getValue("android"))
        context.deleteSharedPreferences(name)
        PiSettings(context, name, root).synchronize()
        assertTrue(providers().isEmpty())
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

    // 不能解析已有配置时保留现场，偏好中的原连接也不能被新设置替换。
    @Test
    fun rejectDamagedConfiguration() = runBlocking {
        val previous = PiConnection("https://example.com/v1", "old-key", "one")
        settings.save(previous)
        file.writeText("{broken")
        val failure = runCatching { settings.save(PiConnection(previous.baseUrl, "new-key", "two")) }.exceptionOrNull()
        assertEquals(R.string.pi_models_store_error, (failure as? PiFailure)?.messageId)
        assertTrue(settings.read().sameAs(previous))
        assertEquals("{broken", file.readText())
    }
}
