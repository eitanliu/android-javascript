package com.eitanliu.javascript.sample

import android.content.Context
import android.content.res.Resources
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NetworkAccess
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.SessionOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.URI

private val localModelHosts = setOf("localhost", "127.0.0.1", "10.0.2.2", "::1")

enum class PiProtocol(val api: String, val title: Int) {
    Chat("openai-completions", R.string.pi_chat_completions),
    Responses("openai-responses", R.string.pi_responses),
    Messages("anthropic-messages", R.string.pi_messages),
}

/** 三个 Pi 入口共用的连接。保留默认对象描述，避免常规日志打印密钥。 */
class PiConnection(
    val baseUrl: String = "",
    val apiKey: String = "",
    val model: String = "",
    val protocol: PiProtocol = PiProtocol.Chat,
) {
    fun origin(): String? {
        val url = runCatching { URI(baseUrl) }.getOrNull() ?: return null
        val scheme = url.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") return null
        if (url.host.isNullOrBlank() || url.port == 0 || url.port > 65535) return null
        if (url.rawUserInfo != null || url.rawQuery != null || url.rawFragment != null) return null
        return "$scheme://${url.rawAuthority}"
    }

    fun sameAs(other: PiConnection) =
        baseUrl == other.baseUrl && apiKey == other.apiKey && model == other.model && protocol == other.protocol

    fun network(): NetworkAccess {
        val origin = origin() ?: throw PiFailure(R.string.pi_invalid_url)
        val host = URI(origin).host.removeSurrounding("[", "]").lowercase().removeSuffix(".")
        if (origin.startsWith("http:") && host !in localModelHosts) throw PiFailure(R.string.pi_https_required)
        return NetworkAccess(setOf(origin), retryDefaultTlsSite = true)
    }

    fun fields() = buildJsonObject {
        put("api", protocol.api)
        put("baseUrl", baseUrl)
        put("apiKey", apiKey)
        put("model", model)
    }
}

class PiFailure(val messageId: Int, val status: Int? = null) : Exception()

fun Resources.piMessage(error: Exception) = when (error) {
    is SandboxConnectionException -> getString(R.string.unavailable)
    is PiFailure -> if (error.status != null) getString(error.messageId, error.status) else getString(error.messageId)
    else -> getString(R.string.pi_execution_error)
}

class PiReply(
    val history: JsonArray,
    val calls: Int,
    val deltas: Int,
    val tokens: Int,
    val stop: String,
    val codeCalls: Int,
    val nested: Int,
)

/** 只执行随应用打包的模块。每次请求单独授权来源，成功后返回历史，取消或失败时连同网络读取一起回收。 */
class PiClient(private val context: Context) {
    suspend fun models(connection: PiConnection) =
        request(connection, "models").getValue("models").jsonArray.map { it.jsonPrimitive.content }

    suspend fun send(
        connection: PiConnection,
        history: JsonArray,
        prompt: String,
        useTool: Boolean,
        durable: Boolean = false,
        records: PiRecords? = null,
        onEvent: (JsonObject) -> Unit,
    ): PiReply {
        val action = if (durable) "durable" else "chat"
        val response = request(connection, action, history, prompt, useTool, records, onEvent)
        return PiReply(
            history = response.getValue("messages").jsonArray,
            calls = response.getValue("calls").jsonPrimitive.int,
            deltas = response.getValue("deltas").jsonPrimitive.int,
            tokens = response.getValue("tokens").jsonPrimitive.int,
            stop = response.getValue("stop").jsonPrimitive.content,
            codeCalls = response["codeCalls"]?.jsonPrimitive?.int ?: 0,
            nested = response["nested"]?.jsonPrimitive?.int ?: 0,
        )
    }

    private suspend fun request(
        connection: PiConnection,
        action: String,
        history: JsonArray = JsonArray(emptyList()),
        prompt: String = "",
        useTool: Boolean = false,
        records: PiRecords? = null,
        onEvent: (JsonObject) -> Unit = {},
    ): JsonObject {
        val network = connection.network()
        val log = if (action == "durable") withContext(Dispatchers.IO) {
            val folder = (records ?: PiSettings(context).records(connection, true)).directory
            check(folder.isDirectory || folder.mkdirs())
            FileAccess(folder, writable = true)
        } else null
        val options = SessionOptions(
            modules = piModules(context),
            fileAccess = log,
            networkAccess = network,
            functions = mapOf(
                "input" to {
                    buildJsonObject {
                        put("action", action)
                        connection.fields().forEach { (name, value) -> put(name, value) }
                        if (log == null) put("history", history)
                        put("prompt", prompt)
                        put("useTool", useTool)
                        if (log != null) {
                            put("directory", "/conversation")
                            put("persistent", true)
                        }
                    }
                },
                "update" to { args ->
                    withContext(Dispatchers.Main.immediate) { onEvent(args.single().jsonObject) }
                    JsonNull
                },
            ),
        )
        val result = JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                session.execute(
                    """
                    import { run } from './chat.mjs'
                    await run(await host.input(), host.update)
                    """.trimIndent(),
                )
            }
        }
        val value = Json.parseToJsonElement(result).jsonObject
        val code = value["error"]?.jsonPrimitive?.content ?: return value
        if (code.startsWith("HTTP_")) throw PiFailure(R.string.pi_http_error, code.substringAfter('_').toInt())
        throw PiFailure(
            when (code) {
                "INVALID_ENDPOINT" -> R.string.pi_invalid_url
                "INVALID_MODELS" -> R.string.pi_invalid_models
                "UNKNOWN_TOOL", "INVALID_TOOL_ARGUMENTS", "INCOMPLETE_TOOL_CALL" -> R.string.pi_tool_error
                "STREAM_ERROR" -> R.string.pi_stream_error
                "DNS_ERROR" -> R.string.pi_dns_error
                "CONNECTION_ERROR" -> R.string.pi_connection_error
                "ORIGIN_DENIED" -> R.string.pi_origin_error
                "TIMEOUT" -> R.string.pi_timeout
                "TLS_ERROR" -> R.string.pi_tls_error
                else -> R.string.pi_network_error
            },
        )
    }
}
