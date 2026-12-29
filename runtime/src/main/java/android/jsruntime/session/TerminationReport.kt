package android.jsruntime.session

import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import android.util.Base64
import androidx.javascriptengine.TerminationInfo
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.Instant

/** 引擎异常终止后不能再执行脚本。使用本会话最后一次交付的报告设置和运行信息，输出仍受文件授权约束。 */
class TerminationReport(private val options: SessionOptions) {
    private var snapshot: JsonObject? = null

    fun configure(value: JsonObject?) {
        snapshot = value
    }

    suspend fun write(info: TerminationInfo) {
        val state = snapshot ?: return
        snapshot = null
        val record = state.getValue("record").jsonObject
        val original = record.getValue("header").jsonObject
        val now = Instant.now()
        val name = state.getValue("filename").jsonPrimitive.content.ifEmpty {
            "report.${now.toEpochMilli()}.${original.getValue("processId")}.json"
        }
        val header = buildJsonObject {
            for ((key, value) in original) put(key, value)
            put("trigger", "FatalError")
            put("event", info.statusString)
            put("filename", name)
            put("dumpEventTime", now.toString())
            put("dumpEventTimeStamp", now.toEpochMilli().toString())
        }
        val result = JsonObject(record + ("header" to header))
        val encoder = if (state.getValue("compact").jsonPrimitive.boolean) Json else Json { prettyPrint = true }
        val text = encoder.encodeToString(JsonObject.serializer(), result) + "\n"
        if (name == "stdout" || name == "stderr") {
            options.onConsole(text)
            return
        }
        val files = options.fileAccess as? FileAccess ?: return
        val directory = state.getValue("directory").jsonPrimitive.content
        val location = if (directory.isEmpty()) name else "$directory/$name"
        val cwd = original.getValue("cwd").jsonPrimitive.content
        val destination = if (location.startsWith('/')) location else "$cwd/$location"
        val payload = Base64.encodeToString(text.toByteArray(), Base64.NO_WRAP)
        files.perform(JsonArray(listOf(JsonPrimitive("writeFile"), JsonPrimitive(destination), JsonPrimitive(payload))))
    }
}
