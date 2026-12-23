package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class NodeApiTest {
    // 只在测试 APK 的私有目录保存接口名和类型，分别检查宿主模式与隔离内存卷。
    @Test
    fun snapshotPublicApis() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = context.assets.open("audit/snapshot.cjs").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (mode in listOf("host", "memory")) {
                val options = SessionOptions(
                    modules = mapOf("snapshot.cjs" to source),
                    memoryFileSystem = mode == "memory",
                )
                runtime.openSession(options).use { session ->
                    val result = session.execute("require('./snapshot.cjs')(require)")
                    val modules = Json.parseToJsonElement(result).jsonObject
                    assertEquals(29, modules.size)
                    File(context.filesDir, "node-api-$mode.json").writeText(result)
                }
            }
        }
    }
}
