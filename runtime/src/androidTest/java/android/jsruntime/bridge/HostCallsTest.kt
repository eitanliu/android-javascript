package android.jsruntime.bridge

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.runModule
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.io.File
import java.nio.file.Files

class HostCallsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 只复用本会话明确保存的模块与函数，跨次求值仍读取实时内容，不触发访问器或误改同名参数。
    @Test
    fun storedAliasesKeepLiveFileAccess() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "aliases").toFile()
        try {
            val file = File(root, "item").apply { writeText("before") }
            val options = SessionOptions(fileAccess = FileAccess(root, writable = true))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.evaluate(
                        """
                        globalThis.io = require('node:fs')
                        globalThis.loadText = io.readFileSync
                        globalThis.io.readFileSync('item', 'utf8')
                        """.trimIndent(),
                    )
                    assertEquals("before", result)
                    file.writeText("changed")
                    assertEquals("CHANGED", session.evaluate("loadText('item', 'utf8').toUpperCase()"))
                    assertEquals("changed", session.execute("globalThis.loadText('item', 'utf8')"))
                    session.execute("io.appendFileSync('item', '!')")
                    assertEquals("changed!", file.readText())
                    assertEquals(
                        """[0,42,8]""",
                        session.execute(
                            """
                            globalThis.count = 0
                            Object.defineProperty(globalThis, 'unread', { get() { count++; return io } })
                            function local(io) { return io.readFileSync() }
                            const object = { value: 42, readFileSync() { return this.value } }
                            if (false) unread.readFileSync('missing')
                            ;[count, local(object), io.statSync('item').size]
                            """.trimIndent(),
                        ),
                    )
                    assertEquals("0", session.execute("if (false) unread.readFileSync('item'); count"))
                }
                runtime.openSession(options).use { session ->
                    assertEquals("undefined", session.evaluate("typeof loadText"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 跨 CommonJS 与 ESM 导出的文件函数仍保持调用顺序、普通返回值和同步风格异常。
    @Test
    fun exportedFileFunctionsCooperate() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "exports").toFile()
        try {
            val options = SessionOptions(
                fileAccess = FileAccess(root, writable = true),
                modules = mapOf(
                    "node_modules/read-local/index.js" to """
                        const { readFileSync: read } = require('fs')
                        module.exports = name => read(name, 'utf8')
                    """.trimIndent(),
                    "names.js" to """
                        const fs = require('fs')
                        module.exports = {
                          base: 'data/',
                          read(name) { return fs.readFileSync(this.base + name, 'utf8') },
                          save: (name, text) => fs.writeFileSync('data/' + name, text)
                        }
                    """.trimIndent(),
                    "text.mjs" to """
                        import { readFileSync as read } from 'fs'
                        export function readText(name) { return read('data/' + name, 'utf8') }
                    """.trimIndent(),
                ),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const names = require('./names')
                        const read = require('read-local')
                        fs.mkdirSync('data')
                        names.save('one', 'a')
                        names.save('two', 'bc')
                        const state = names.read('one').toUpperCase()
                        ;[state, read('data/two').length, read === require('read-local')]
                        """.trimIndent(),
                    )
                    assertEquals("""["A",2,true]""", result)
                    assertEquals("BC", session.execute("import { readText as read } from './text.mjs'; read('two').toUpperCase()"))
                    assertEquals("a", session.evaluate("require('read-local')('data/one')"))
                    assertEquals("bc", File(root, "data/two").readText())
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 每次读取都查询真实授权目录，不缓存文件副本。脚本写入完成后宿主立即可见。
    @Test
    fun transformedCallsUseLiveFiles() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "live").toFile()
        try {
            val file = File(root, "item").apply { writeText("before") }
            val options = SessionOptions(fileAccess = FileAccess(root, writable = true))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val read = "require('node:fs').readFileSync('item', 'utf8')"
                    assertEquals("before", session.evaluate(read))
                    file.writeText("after")
                    assertEquals("after", session.evaluate(read))
                    assertEquals(
                        "after!",
                        session.execute(
                            """
                            const { readFileSync: read, appendFileSync: append } = require('fs')
                            function suffix() {
                              append('item', '!')
                              return read('item', 'utf8')
                            }
                            function line() {
                              return suffix().trim()
                            }
                            line()
                            """.trimIndent(),
                        ),
                    )
                    assertEquals("after!", file.readText())
                    assertEquals("undefined", session.evaluate("require('fs').mkdirSync('nested')"))
                    session.execute("process.chdir('nested'); require('fs').writeFileSync('child', 'value')")
                    assertEquals("value", File(root, "nested/child").readText())
                    assertEquals("after!", session.evaluate("require('fs').readFileSync('../item', 'utf8')"))
                    assertEquals("value", session.execute("require('fs/promises').readFile('child', 'utf8')"))
                    val error = session.execute(
                        """
                        let code
                        try { process.chdir('../../outside') } catch (error) { code = error.code }
                        ;[code, process.cwd()]
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES","/nested"]""", error)
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root))).use { session ->
                    assertEquals("/", session.evaluate("process.cwd()"))
                    assertEquals(
                        "EACCES",
                        session.execute("try { require('fs').writeFileSync('item', 'bad') } catch (error) { return error.code }"),
                    )
                }
                assertEquals("after!", file.readText())
                runtime.openSession().use { session ->
                    assertEquals("false", session.evaluate("require('fs').existsSync('item')"))
                    assertEquals(
                        "EACCES",
                        session.execute("try { require('fs').readFileSync('item') } catch (error) { return error.code }"),
                    )
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 覆盖静态 npm 依赖、循环引用、模块失败重试、具名导入和内置模块别名。
    @Test
    fun transformedModulesKeepLoaderSemantics() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "modules").toFile()
        try {
            val options = SessionOptions(
                fileAccess = FileAccess(root, writable = true),
                modules = mapOf(
                    "entry.cjs" to "module.exports = require('local-reader').text.toUpperCase()",
                    "node_modules/local-reader/package.json" to """{"main":"start.js"}""",
                    "node_modules/local-reader/start.js" to """
                        exports.first = 'loaded'
                        const fs = require('fs')
                        exports.text = fs.readFileSync('item', 'utf8') + require('./part').result
                    """.trimIndent(),
                    "node_modules/local-reader/part.js" to "exports.result = ':' + require('./start').first",
                    "reader.mjs" to """
                        import { readFileSync as read } from 'node:fs'
                        export const result = read('item', 'utf8')
                    """.trimIndent(),
                    "forward.mjs" to "export { result } from './reader.mjs'",
                ),
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    assertEquals(
                        "ENOENT",
                        session.execute("try { require('local-reader') } catch (failure) { return failure.code }"),
                    )
                    val file = File(root, "item").apply { writeText("fresh") }
                    assertEquals("FRESH:LOADED", session.runModule("entry.cjs"))
                    file.writeText("changed")
                    assertEquals("fresh:loaded", session.evaluate("require('local-reader').text"))
                    assertEquals("changed", session.evaluate("require('./forward.mjs').result"))
                    file.writeText("later")
                    assertEquals("changed", session.execute("import {result} from './reader.mjs'; result"))
                    assertEquals("later", session.execute("import fs from 'fs'; fs.readFileSync('item','utf8')"))
                    assertEquals("later", session.evaluate("process.getBuiltinModule('fs').readFileSync('item','utf8')"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 不转换同名普通方法，动态代码和不能暂停的回调必须在发生写入之前报错。
    @Test
    fun unsupportedCallsHaveNoSideEffects() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "guard").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const other = { value: 42, readFileSync() { return this.value } }
                        function test(fs) { return fs.readFileSync() }
                        const errors = []
                        for (const run of [
                          () => eval("fs.writeFileSync('bad', 'x')"),
                          () => [2, 1].sort(() => fs.writeFileSync('bad', 'x')),
                        ]) {
                          try { run() } catch (e) { errors.push(e.code) }
                        }
                        if (false) fs.writeFileSync('bad', 'x')
                        ;[test(other), errors, fs.existsSync('bad')]
                        """.trimIndent(),
                    )
                    assertEquals("""[42,["ERR_SYNC_CALL_UNSUPPORTED","ERR_SYNC_CALL_UNSUPPORTED"],false]""", result)
                    assertFalse(File(root, "bad").exists())
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }
}
