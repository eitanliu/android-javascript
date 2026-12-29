package com.eitanliu.javascript.sample.pi

import android.jsruntime.storage.FileAccess
import android.util.AtomicFile
import com.eitanliu.javascript.sample.R
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.net.URI

/** 只维护 Roam 服务配置中的 android 提供商。会话数据卷和用户工作目录都不持有配置文件。 */
class PiModelsFile(val directory: File) {
    private val file = AtomicFile(directory.resolve("models.json"))
    private val format = Json {
        allowComments = true
        allowTrailingComma = true
        prettyPrint = true
    }

    // 先由应用按私有目录的默认方式创建，避免 AtomicFile 补建父目录时授予同组写入。
    private fun prepareDirectory() {
        check(directory.isDirectory || directory.mkdirs() || directory.isDirectory)
    }

    fun readOnly(): FileAccess {
        prepareDirectory()
        return FileAccess(directory)
    }

    /** 同步完成后返回恢复原文件的操作，供偏好提交失败时回滚。解析失败不覆盖已有文件。 */
    fun update(previous: PiConnection?, next: PiConnection?): () -> Unit {
        val original = if (file.baseFile.exists()) file.readFully().decodeToString() else null
        val document = original?.let { format.parseToJsonElement(it).jsonObject } ?: JsonObject(emptyMap())
        val providers = document["providers"]?.jsonObject.orEmpty().toMutableMap()
        if (next == null) {
            if (providers.remove("android") == null) return {}
        } else {
            val old = providers["android"]?.jsonObject ?: JsonObject(emptyMap())
            providers["android"] = provider(old, previous?.model, next)
        }
        val updated = JsonObject(document + ("providers" to JsonObject(providers)))
        if (updated == document) return {}
        prepareDirectory()
        file.writeText(format.encodeToString(JsonObject.serializer(), updated) + "\n")
        return {
            if (original == null) file.delete() else file.writeText(original)
        }
    }

    private fun provider(current: JsonObject, previous: String?, next: PiConnection): JsonObject {
        val models = current["models"]?.jsonArray.orEmpty()
        val selected = models.firstOrNull { it.jsonObject["id"]?.jsonPrimitive?.content == next.model }
        val model = buildJsonObject {
            put("id", next.model)
            put("name", next.model)
            put("input", JsonArray(listOf(JsonPrimitive("text"))))
            put("reasoning", false)
            selected?.jsonObject?.forEach { (key, value) ->
                // 当前模型继承连接设置，不能让旧的模型级地址和协议覆盖新连接。
                if (key != "baseUrl" && key != "api") put(key, value)
            }
        }
        val remaining = models.filterNot {
            val id = it.jsonObject["id"]?.jsonPrimitive?.content
            id == previous || id == next.model
        }
        val compat = current["compat"]?.jsonObject.orEmpty().toMutableMap()
        if (next.protocol == PiProtocol.Chat) compat["supportsStore"] = JsonPrimitive(false)
        else if (current["api"]?.jsonPrimitive?.content == PiProtocol.Chat.api) compat.remove("supportsStore")
        return buildJsonObject {
            current.forEach { (key, value) -> if (key != "apiKey" && key != "compat") put(key, value) }
            if ("name" !in current) put("name", "Pi AI")
            put("api", next.protocol.api)
            put("baseUrl", endpoint(next))
            put("models", JsonArray(listOf(model) + remaining))
            if (compat.isNotEmpty()) put("compat", JsonObject(compat))
            // 官方配置将 $NAME 解释为变量，将开头的 ! 解释为命令。界面输入始终是密钥本身。
            if (next.apiKey.isNotEmpty()) {
                val literal = next.apiKey.replace("$", "$$")
                put("apiKey", if (literal.startsWith('!')) "$" + literal else literal)
            }
        }
    }

    private fun endpoint(connection: PiConnection): String {
        val origin = connection.origin() ?: throw PiFailure(R.string.pi_invalid_url)
        val path = URI(connection.baseUrl).normalize().rawPath.trimEnd('/')
        val prefix = when (connection.protocol) {
            PiProtocol.Messages -> path.replace(Regex("/v1(?:/messages)?$"), "")
            else -> path.replace(Regex("/(?:chat/completions|responses)$"), "").ifEmpty { "/v1" }
        }
        return origin + prefix
    }
}
