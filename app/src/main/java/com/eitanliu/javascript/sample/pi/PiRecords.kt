package com.eitanliu.javascript.sample.pi

import android.jsruntime.storage.NodeStorage
import android.util.AtomicFile
import com.eitanliu.javascript.sample.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.security.MessageDigest

/** 每个连接分别保存两种会话。文件名只标识所属配置，存储中不复制连接参数。 */
class PiRecords(
    root: File,
    connection: PiConnection,
    durable: Boolean,
    private val storage: NodeStorage = NodeStorage.Disk,
) {
    companion object {
        fun profileDirectory(root: File, connection: PiConnection): File {
            val id = MessageDigest.getInstance("SHA-256")
                .digest(connection.fields().toString().encodeToByteArray()).toHexString()
            return root.resolve(id)
        }
    }

    val directory = profileDirectory(root, connection).resolve(if (durable) "durable" else "chat")
    private val display = directory.resolve("messages.json")
    private val roles = mapOf(
        "user" to R.string.pi_user,
        "assistant" to if (durable) R.string.pi_durable else R.string.pi_ai,
        "tool" to R.string.pi_tool_done,
        "status" to 0,
    )

    fun files() = storage.writableDirectory(directory)

    suspend fun save(history: JsonArray, lines: List<PiLine>, useTool: Boolean) = withContext(Dispatchers.IO) {
        val value = buildJsonObject {
            put("history", history)
            put("tool", useTool)
            put("lines", buildJsonArray {
                for (line in lines) add(buildJsonObject {
                    put("role", roles.entries.first { it.value == line.title }.key)
                    put("text", line.text)
                    put("failed", line.failed)
                })
            })
        }
        storage.write(display, value.toString().encodeToByteArray())
    }

    suspend fun load(): SavedConversation? = withContext(Dispatchers.IO) {
        val bytes = storage.read(display) ?: return@withContext null
        val value = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
        val lines = value.getValue("lines").jsonArray.map { item ->
            val line = item.jsonObject
            PiLine(
                roles.getValue(line.getValue("role").jsonPrimitive.content),
                line.getValue("text").jsonPrimitive.content,
                line.getValue("failed").jsonPrimitive.boolean,
            )
        }
        SavedConversation(value.getValue("history").jsonArray, lines, value.getValue("tool").jsonPrimitive.boolean)
    }

    /** 新对话切换整个目录，避免显示已清空而下次提交又接回旧的 Durable 日志。 */
    suspend fun startNew() = withContext(Dispatchers.IO) {
        val previous = File(directory.parentFile, directory.name + "-" + System.currentTimeMillis())
        storage.moveDirectory(directory, previous)
    }
}

class SavedConversation(val history: JsonArray, val lines: List<PiLine>, val useTool: Boolean)

fun AtomicFile.writeText(text: String) {
    val out = startWrite()
    try {
        out.write(text.encodeToByteArray())
        finishWrite(out)
    } catch (failure: Throwable) {
        failWrite(out)
        throw failure
    }
}
