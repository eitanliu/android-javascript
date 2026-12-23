package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

@RunWith(Parameterized::class)
class CompatibilityTest(private val script: String) {
    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun scripts(): List<String> {
            val assets = InstrumentationRegistry.getInstrumentation().targetContext.assets
            val files = assets.list("contracts").orEmpty().filter { it.endsWith(".js") }
            check(files.isNotEmpty()) { "Missing compatibility tests" }
            return files.sorted()
        }
    }

    // 每个模块组都在全新系统沙箱运行与本机脚本测试相同的断言。
    @Test
    fun executeContract() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = context.assets.open("contracts/$script").bufferedReader().use { it.readText() }
        JavaScriptRuntime.connect(context).use { runtime ->
            val options = SessionOptions(memoryFileSystem = script.startsWith("parity-memory"))
            runtime.openSession(options).use { session ->
                assertEquals(script, "ok", session.execute(source))
            }
        }
    }
}
