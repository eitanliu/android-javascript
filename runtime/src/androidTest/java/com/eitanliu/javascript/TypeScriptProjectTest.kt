package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.file.Files

class TypeScriptProjectTest {
    // 从 APK 和磁盘导入同一项目，检查显式扩展名、类型导入消除和跨模块缓存。
    @Test
    fun loadTypedProject() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val sources = NodeProject.load(context.assets, "typescript-project")
        assertEquals(setOf("main.mts", "math.ts", "value.cts"), sources.keys)
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "typed-project").toFile()
        try {
            for ((name, text) in sources) root.resolve(name).writeText(text)
            val project = NodeProject.load(root)
            assertEquals(sources, project)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val options = SessionOptions(modules = if (memory) project else sources, memoryFileSystem = memory)
                    runtime.openSession(options).use { session ->
                        assertEquals(
                            """["strip",21,42,42,true]""",
                            session.execute(
                                """
                                const mod = require('./math.ts')
                                const entry = await import('./main.mts')
                                ;[process.features.typescript, require('./value.cts'), mod.answer, entry.default,
                                  mod.twice === (await import('./math.ts')).twice]
                                """.trimIndent(),
                            ),
                        )
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }
}
