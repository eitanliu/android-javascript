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

/** 三个入口共用 models.json 中的 android 提供商。首个模型是界面选中的模型。 */
class PiModelsFile(val directory: File) {
    private val file = AtomicFile(directory.resolve("models.json"))
    private val template = Regex("""\$(\$|!|[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})""")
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

    private fun document() = if (file.baseFile.exists()) {
        format.parseToJsonElement(file.readFully().decodeToString()).jsonObject
    } else JsonObject(emptyMap())

    private fun JsonObject.string(key: String) = getValue(key).jsonPrimitive.also { require(it.isString) }.content

    /** 仅解码明文转义。连接设置不执行手写的命令，也不把环境变量引用当作密钥发送。 */
    private fun literalKey(value: String): String {
        require(!value.startsWith('!'))
        return template.replace(value) {
            val token = it.groupValues[1]
            require(token == "$" || token == "!")
            token
        }
    }

    fun read(): PiConnection? {
        val provider = document()["providers"]?.jsonObject?.get("android")?.jsonObject ?: return null
        val protocol = provider.string("api")
        val connection = PiConnection(
            baseUrl = provider.string("baseUrl"),
            apiKey = if ("apiKey" in provider) literalKey(provider.string("apiKey")) else "",
            model = provider.getValue("models").jsonArray.first().jsonObject.string("id"),
            protocol = PiProtocol.entries.single { it.api == protocol },
        )
        require(connection.model.isNotBlank() && connection.origin() != null)
        return connection
    }

    /** 只更新当前提供商，原子替换成功后再向调用方交付配置。 */
    fun update(connection: PiConnection?): PiConnection? {
        val document = document()
        val providers = document["providers"]?.jsonObject.orEmpty().toMutableMap()
        val next = connection?.normalized()
        if (next == null) {
            if (providers.remove("android") == null) return null
        } else {
            val old = providers["android"]?.jsonObject ?: JsonObject(emptyMap())
            providers["android"] = provider(old, next)
        }
        val updated = JsonObject(document + ("providers" to JsonObject(providers)))
        if (updated != document) {
            prepareDirectory()
            file.writeText(format.encodeToString(JsonObject.serializer(), updated) + "\n")
        }
        return next
    }

    private fun provider(current: JsonObject, next: PiConnection): JsonObject {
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
        val remaining = models.drop(1).filterNot { it.jsonObject["id"]?.jsonPrimitive?.content == next.model }
        val compat = current["compat"]?.jsonObject.orEmpty().toMutableMap()
        if (next.protocol == PiProtocol.Chat) compat["supportsStore"] = JsonPrimitive(false)
        else if (current["api"]?.jsonPrimitive?.content == PiProtocol.Chat.api) compat.remove("supportsStore")
        return buildJsonObject {
            current.forEach { (key, value) -> if (key != "apiKey" && key != "compat") put(key, value) }
            if ("name" !in current) put("name", "Pi AI")
            put("api", next.protocol.api)
            put("baseUrl", next.baseUrl)
            put("models", JsonArray(listOf(model) + remaining))
            if (compat.isNotEmpty()) put("compat", JsonObject(compat))
            // 官方配置将 $NAME 解释为变量，将开头的 ! 解释为命令。界面输入始终是密钥本身。
            if (next.apiKey.isNotEmpty()) {
                val literal = next.apiKey.replace("$", "$$")
                put("apiKey", if (literal.startsWith('!')) "$" + literal else literal)
            }
        }
    }
}

/** 地址按模型服务使用的前缀保存，使新建和重开的会话使用相同的连接标识。 */
fun PiConnection.normalized(): PiConnection {
    val origin = origin() ?: throw PiFailure(R.string.pi_invalid_url)
    val path = URI(baseUrl).normalize().rawPath.trimEnd('/')
    val prefix = when (protocol) {
        PiProtocol.Messages -> path.replace(Regex("/v1(?:/messages)?$"), "")
        else -> path.replace(Regex("/(?:chat/completions|responses)$"), "").ifEmpty { "/v1" }
    }
    return PiConnection(origin + prefix, apiKey, model, protocol)
}
