package com.eitanliu.javascript.sample.pi.durable

import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.editor.ExampleRun
import com.eitanliu.javascript.sample.pi.piModules
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import java.util.UUID

suspend fun ExampleRun.durableOptions() = SessionOptions(
    modules = piModules(context),
    fileAccess = withContext(Dispatchers.IO) { files.writableDirectory(directory) },
)

/** 挂起凭据与实际日志一起保留。前一次中断时优先恢复原任务，不再提交相同计算。 */
suspend fun ExampleRun.resumeDurable(park: (String) -> String) = withContext(Dispatchers.IO) {
    val pending = directory.resolve("pending.json")
    val options = durableOptions()
    JavaScriptRuntime.connect(context).use { runtime ->
        val ticket = files.read(pending)?.let { Json.parseToJsonElement(it.decodeToString()) } ?: runtime.openSession(options).use { session ->
            val input = park(UUID.randomUUID().toString())
            val output = session.execute("import { park } from './recovery.mjs'; await $input")
            Json.parseToJsonElement(output).jsonObject.getValue("ticket").also {
                files.write(pending, it.toString().encodeToByteArray())
            }
        }
        val resumed = options.copy(functions = mapOf("ticket" to { ticket }))
        runtime.openSession(resumed).use { session -> session.execute(code) }.also { files.delete(pending) }
    }
}
