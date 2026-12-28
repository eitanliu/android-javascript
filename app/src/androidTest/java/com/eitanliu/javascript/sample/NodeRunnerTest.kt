package com.eitanliu.javascript.sample

import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.node.Esbuild
import com.eitanliu.javascript.sample.node.NodePackage
import com.eitanliu.javascript.sample.node.NodeRunner
import com.eitanliu.javascript.sample.node.NpmResult
import com.eitanliu.javascript.sample.node.ProjectInstaller
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files

class NodeRunnerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "node-run-").toFile()
    private val runner = NodeRunner(context)

    // 只清理本用例的项目。
    @After
    fun cleanup() {
        root.deleteRecursively()
    }

    // 在授权的手机目录中实测带子目录的入口，检查编译器和运行时能否读取同一份文件。
    @Test
    fun runPhoneProject() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("shared") == "true")
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        check(Workspace.canBrowse(context))
        val dir = Files.createTempDirectory(Workspace.roots(context).first().toPath(), "node-shared-").toFile()
        try {
            dir.resolve("src").mkdir()
            dir.resolve("package.json").writeText("""{"main":"src/main.ts","dependencies":{"ms":"2.1.3"}}""")
            dir.resolve("src/main.ts").writeText(
                """
                import ms from 'ms'
                import { readFile, writeFile } from 'node:fs/promises'
                import { prefix } from './helper.ts'
                const value: number = ms(await readFile('period.txt', 'utf8'))
                await writeFile('result.txt', prefix + value)
                export default value
                """.trimIndent(),
            )
            dir.resolve("src/helper.ts").writeText("export const prefix = 'time='")
            dir.resolve("period.txt").writeText("1m")
            assertEquals(NpmResult(1, 0), ProjectInstaller(context).install(dir))
            val entry = NodePackage.read(dir).entry
            assertEquals("60000", runner.run(dir, entry, compile = true))
            assertEquals("time=60000", dir.resolve("result.txt").readText())
            val options = buildJsonObject {
                putJsonArray("entryPoints") { add("src/main.ts") }
                put("outfile", "dist/main.mjs")
                put("bundle", true)
                put("format", "esm")
                put("platform", "node")
            }
            assertEquals(listOf("dist/main.mjs"), Esbuild.prepare(context).build(dir, options))
            assertTrue(dir.resolve("dist/main.mjs").isFile)
            assertEquals("60000", runner.run(dir, "dist/main.mjs"))
            dir.resolve("period.txt").writeText("2m")
            val fallback = object : ContextWrapper(context) {
                override fun getApplicationContext(): Context = this
                override fun getApplicationInfo() = ApplicationInfo(super.getApplicationInfo()).apply {
                    nativeLibraryDir = root.path
                }
            }
            withTimeout(30000) {
                assertEquals("120000", NodeRunner(fallback).run(dir, entry, compile = true))
            }
            assertEquals("time=120000", dir.resolve("result.txt").readText())
        } finally {
            dir.deleteRecursively()
        }
        Unit
    }

    // 编辑器的原有示例和隐式返回值在直接执行与编译后执行时一致。
    @Test
    fun editorResults() = runBlocking {
        withTimeout(60000) {
            val demo = Example.Node.code
            val direct = runner.run(root, code = demo)
            assertTrue(direct.contains("42"))
            assertEquals(direct, runner.run(root, code = demo, compile = true))
            val source = "const n: number = await Promise.resolve(42); n"
            assertEquals("42", runner.run(root, code = source, compile = true))
        }
    }

    // 从目录导入真实包，直接执行与打包都应优先使用项目内依赖，保留文件入口的相对路径。
    @Test
    fun useProjectModules() = runBlocking {
        val lib = root.resolve("node_modules/math-demo").apply { mkdirs() }
        lib.resolve("package.json").writeText("""{"name":"math-demo","version":"1.0.0"}""")
        lib.resolve("index.js").writeText("module.exports = (a,b) => a*b")
        val source = "const calc = require('math-demo'); calc(6,7)"
        assertEquals("42", runner.run(root, code = source))
        assertEquals("42", runner.run(root, code = source, compile = true))
        val file = root.resolve("src/start.cjs")
        file.parentFile!!.mkdirs()
        file.writeText("module.exports = __dirname + ':' + require('math-demo')(6,7)")
        assertEquals("/src:42", runner.run(root, "src/start.cjs", compile = true))
        assertEquals("/src:42", runner.run(root, "src/start.cjs"))
        val script = "src/start.js"
        root.resolve(script).writeText("module.exports = [__dirname, __filename, require('math-demo')(6,7)]")
        val direct = runner.run(root, script)
        assertEquals("""["/src","/src/start.js",42]""", direct)
        assertEquals(direct, runner.run(root, script, compile = true))
    }

    // 运行中停止后释放当前会话，下一次执行仍能读取同一份工作文件。
    @Test
    fun stopProject() = runBlocking {
        val signal = root.resolve("ready.txt")
        root.resolve("main.ts").writeText(
            """
            import { writeFile } from 'node:fs/promises'
            await writeFile('ready.txt', 'ready')
            await new Promise(() => {})
            """.trimIndent(),
        )
        withTimeout(30000) {
            val task = async { runner.run(root, "main.ts", compile = true) }
            while (signal.length() < 5 && !task.isCompleted) delay(20)
            assertEquals("ready", signal.readText())
            assertFalse(task.isCompleted)
            task.cancelAndJoin()
            assertEquals("ready", runner.run(root, code = "require('node:fs').readFileSync('ready.txt','utf8')"))
        }
    }

    // 入口含空格和中文，通过顶层 await 读写实际工作目录。编译不覆盖已有输出目录。
    @Test
    fun runEntryWithFiles() = runBlocking {
        val src = root.resolve("源码").apply { mkdir() }
        val entry = src.resolve("主 文件.ts")
        root.resolve("package.json").writeText("""{"type":"module","main":"./源码/主 文件.ts"}""")
        root.resolve("input.txt").writeText("real")
        src.resolve("helper.ts").writeText("export const value: number = 42")
        entry.writeText(
            """
            import { readFile, writeFile } from 'node:fs/promises'
            import { value } from './helper.ts'
            const text: string = await readFile('input.txt', 'utf8')
            await writeFile('answer.txt', text + value)
            console.log('done', value)
            export default text + value
            """.trimIndent(),
        )
        val old = root.resolve("dist/main.js")
        old.parentFile!!.mkdir()
        old.writeText("saved")
        val result = runner.run(root, NodePackage.read(root).entry, compile = true)
        assertEquals("done 42\nreal42", result)
        assertEquals("real42", root.resolve("answer.txt").readText())
        assertEquals("saved", old.readText())
        assertFalse(root.resolve(".node-output").exists())
    }

    // 编译错误和丢失的入口应能定位，修正后下一次读取新文件。
    @Test
    fun recoverFromCompilationError() = runBlocking {
        val input = root.resolve("index.ts")
        input.writeText("const x: number = ;")
        val failure = runCatching { runner.run(root, "index.ts", compile = true) }.exceptionOrNull()
        assertTrue(failure.toString(), failure?.message.orEmpty().contains("index.ts"))
        input.writeText("console.log('compiled')")
        assertEquals("compiled", runner.run(root, "index.ts", compile = true))
        input.delete()
        assertTrue(runCatching { runner.run(root, "index.ts", compile = true) }.isFailure)
    }

    // 用真实 npm 依赖完成从清单、安装、编译到系统引擎执行的整个流程。
    @Test
    fun runInstalledDependency() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        root.resolve("package.json").writeText("""{"main":"main.ts","dependencies":{"ms":"2.1.3"}}""")
        root.resolve("main.ts").writeText("import ms from 'ms'; console.log(ms('2m'))")
        assertEquals(NpmResult(1, 0), ProjectInstaller(context).install(root))
        assertEquals("120000", runner.run(root, NodePackage.read(root).entry, compile = true))
        assertEquals("60000", runner.run(root, code = "require('ms')('1m')"))
    }
}
