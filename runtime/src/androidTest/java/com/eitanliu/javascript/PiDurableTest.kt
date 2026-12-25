package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class PiDurableTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val expected by lazy {
        context.assets.open("pi-fixtures/durable.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
    }

    // 普通工具不读取 QuickJS。对照原生 Node.js 的内置沙箱、分支状态、逆序回包、取消和异常恢复。
    @Test
    fun compareDurableWithNode() = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai") as NodeProject.Sources
        val name = "node_modules/quickjs-wasi/quickjs.wasm"
        val load = modules.wasmFiles.getValue(name)
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val reads = AtomicInteger()
                modules.wasmFiles[name] = {
                    reads.incrementAndGet()
                    load()
                }
                val options = SessionOptions(modules = modules, memoryFileSystem = memory, timeoutMillis = 30000)
                runtime.openSession(options).use { session ->
                    val plain = session.execute("import { durableDemo } from './durable.mjs'; await durableDemo()")
                    assertEquals(expected.getValue("plain"), Json.parseToJsonElement(plain))
                    assertEquals(0, reads.get())
                    val output = session.execute("import { durableFixtures } from './test/durable.mjs'; await durableFixtures()")
                    val actual = Json.parseToJsonElement(output).jsonObject
                    assertEquals(expected.keys, actual.keys)
                    for ((key, value) in expected) assertEquals("$key memory=$memory", value, actual[key])
                    assertEquals(1, reads.get())
                    val edited = session.execute(
                        """
                        import { codeModeDemo } from './codemode.mjs'
                        const result = await codeModeDemo('text(await tools.multiply({ a: 8, b: 9 }))')
                        result.answer
                        """.trimIndent(),
                    )
                    assertEquals("72", edited)
                    assertEquals(1, reads.get())
                }
            }
        }
    }
}
