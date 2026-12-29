package com.eitanliu.javascript.sample.pi

import android.content.Context
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import java.io.ByteArrayOutputStream
import java.io.File

// 调试版通过私有管道接收标准输入。导入只填充表单，点击应用后由统一设置保存。
val piImporter: (suspend (Context) -> PiConnection)? = { context ->
    withContext(Dispatchers.IO) {
        val pipe = File(context.cacheDir, "pi-ai-import")
        if (pipe.exists()) pipe.delete()
        Os.mkfifo(pipe.path, OsConstants.S_IRUSR or OsConstants.S_IWUSR)
        try {
            val fd = Os.open(pipe.path, OsConstants.O_RDWR or OsConstants.O_NONBLOCK, 0)
            try {
                val line = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    ensureActive()
                    val n = try {
                        Os.read(fd, buffer, 0, buffer.size)
                    } catch (error: ErrnoException) {
                        if (error.errno != OsConstants.EAGAIN) throw error
                        delay(80)
                        continue
                    }
                    val end = (0 until n).firstOrNull { buffer[it] == '\n'.code.toByte() }
                    line.write(buffer, 0, end ?: n)
                    if (end != null) break
                }
                val fields = Json.decodeFromString<Map<String, String>>(line.toString("UTF-8"))
                PiConnection(
                    baseUrl = fields.getValue("baseUrl"),
                    apiKey = fields.getValue("apiKey"),
                    model = fields.getValue("model"),
                    protocol = PiProtocol.entries.single { it.api == fields.getValue("api") },
                ).also { require(it.origin() != null) }
            } finally {
                Os.close(fd)
            }
        } finally {
            pipe.delete()
        }
    }
}
