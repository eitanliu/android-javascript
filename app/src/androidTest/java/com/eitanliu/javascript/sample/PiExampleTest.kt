package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PiExampleTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 执行应用内实际展示的脚本。切换示例后依然能运行原来的查询，且恢复任务不留下日志。
    @Test
    fun runPackagedPiExamples() = runBlocking {
        fun logs() = context.cacheDir.list().orEmpty().filter { it.startsWith("pi-durable-") }.toSet()
        val before = logs()
        assertEquals(
            "assistant · done\nEcho · Pi Durable",
            runExample(context, Example.PiDurable, Example.PiDurable.code),
        )
        val recovery = Example.PiRecovery
        assertEquals("42 + 1 = 43\n42 × 2 = 84", runExample(context, recovery, recovery.code))
        val changed = recovery.code.replace("amount = 1", "amount = 5")
        assertEquals("42 + 5 = 47\n42 × 2 = 84", runExample(context, recovery, changed))
        val error = runCatching { runExample(context, recovery, "throw Error('recovery error')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("recovery error"))
        assertEquals(before, logs())
        assertTrue(runExample(context, Example.PiAi, Example.PiAi.code).contains("lookup_model → gpt-4o-mini"))
    }

    // 编辑器里的输入只在内置沙箱执行，失败后仍可运行下一份代码。
    @Test
    fun editCodeModeInSample() = runBlocking {
        val example = Example.CodeMode
        assertEquals("multiply · ok\n42", runExample(context, example, example.code))
        val probe = "text([typeof host, typeof android, typeof require, typeof process, typeof fetch].join(','))"
        assertEquals("undefined,undefined,undefined,undefined,undefined", runExample(context, example, probe))
        val error = runCatching { runExample(context, example, "throw Error('sample failure')") }.exceptionOrNull()
        assertTrue(error?.message.orEmpty().contains("sample failure"))
        val edited = "text(await tools.multiply({ a: 37, b: 46 }))"
        assertEquals("multiply · ok\n1702", runExample(context, example, edited))
    }
}
