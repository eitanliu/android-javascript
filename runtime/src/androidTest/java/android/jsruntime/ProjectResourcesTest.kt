package android.jsruntime

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class ProjectResourcesTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 静态二进制资源按路径懒加载，源码和目录解析不触发读取，内存卷写入后读回新内容。
    @Test
    fun readProjectResources() = runBlocking {
        val reads = AtomicInteger()
        val modules = NodeProject.Sources(emptyMap())
        modules.resourceFiles["assets/page.bin"] = {
            reads.incrementAndGet()
            byteArrayOf(0, 1, -1)
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = modules, memoryFileSystem = true)).use { session ->
                assertEquals("/assets/page.bin", session.evaluate("require.resolve('./assets/page.bin')"))
                assertEquals(0, reads.get())
                val result = session.execute(
                    """
                    const fs = require('node:fs')
                    const file = '/assets/page.bin'
                    const pair = await Promise.all([fs.promises.readFile(file), fs.promises.readFile(file)])
                    fs.writeFileSync(file, 'changed')
                    ;[...pair.map(value => [...value]), fs.readFileSync(file, 'utf8')]
                    """.trimIndent(),
                )
                assertEquals("""[[0,1,255],[0,1,255],"changed"]""", result)
                assertEquals(1, reads.get())
            }
        }
    }

    // 独立 WASM 项目只登记路径。两种文件模式都按需读取，首次失败后可重试，导入同一实例只编译一次。
    @Test
    fun loadWasmWhenRequested() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "module").toFile()
        try {
            val folder = root.resolve("node_modules/sample")
            folder.mkdirs()
            folder.resolve("package.json").writeText("""{"exports":{"./answer":"./answer.wasm"}}""")
            val file = folder.resolve("answer.wasm")
            file.writeBytes("0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b".hexToByteArray())
            val modules = NodeProject.load(root) as NodeProject.Sources
            val name = "node_modules/sample/answer.wasm"
            val load = modules.wasmFiles.getValue(name)
            assertTrue(name !in modules)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val reads = AtomicInteger()
                    modules.wasmFiles[name] = {
                        if (reads.incrementAndGet() == 1) throw IOException("temporary failure")
                        load()
                    }
                    runtime.openSession(SessionOptions(modules = modules, memoryFileSystem = memory)).use { session ->
                        assertEquals("/$name", session.execute("require.resolve('sample/answer')"))
                        assertEquals(0, reads.get())
                        val failed = session.execute("await import('sample/answer').catch(error => error.message)")
                        assertTrue(failed.contains("temporary failure"))
                        val result = session.execute(
                            """
                            const fs = require('node:fs')
                            const input = fs.readFileSync(require.resolve('sample/answer'))
                            const first = await import('sample/answer')
                            const second = await import('sample/answer')
                            ;[Buffer.isBuffer(input), WebAssembly.validate(input), first === second, first.answer()]
                            """.trimIndent(),
                        )
                        assertEquals("[true,true,true,42]", result)
                        assertEquals(if (memory) 2 else 3, reads.get())
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 导入后把已登记目录替换为项目外链接，延迟读取不得跟随该链接。
    @Test
    fun rejectRedirectedWasm() = runBlocking {
        val base = Files.createTempDirectory(context.cacheDir.toPath(), "links").toFile()
        try {
            val project = base.resolve("project")
            val folder = project.resolve("pkg")
            folder.mkdirs()
            folder.resolve("module.wasm").writeText("inside")
            val modules = NodeProject.load(project)
            val other = base.resolve("outside")
            other.mkdirs()
            other.resolve("module.wasm").writeText("outside")
            folder.deleteRecursively()
            Files.createSymbolicLink(folder.toPath(), other.toPath())
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals(
                        "EACCES",
                        session.execute("await require('fs/promises').readFile('pkg/module.wasm', 'utf8').catch(error => error.code)"),
                    )
                }
            }
        } finally {
            base.deleteRecursively()
        }
    }
}
