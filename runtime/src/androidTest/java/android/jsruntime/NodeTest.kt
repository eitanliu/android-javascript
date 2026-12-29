package android.jsruntime

import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

class NodeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // APK 项目按目录读取，保留子路径和扩展名，只有显式设置的大小限制生效。
    @Test
    fun loadAssetProject() = runBlocking {
        val root = "npm-fixture/module-sync"
        val assets = context.assets
        val sources = NodeProject.load(assets, "$root/")
        assertTrue("loader/check.cjs" in sources)
        assertTrue("node_modules/module-only/package.json" in sources)
        val size = sources.values.sumOf { it.toByteArray().size }
        assertEquals(sources, NodeProject.load(assets, root, size))
        assertTrue(runCatching { NodeProject.load(assets, root, size - 1) }.exceptionOrNull() is IllegalArgumentException)
        assertTrue(runCatching { NodeProject.load(assets, "$root/missing") }.exceptionOrNull() is IOException)
        assertTrue(runCatching { NodeProject.load(assets, "$root/..") }.exceptionOrNull() is IllegalArgumentException)
    }

    // 两种文件模式都只登记扩展文件名，验证解析、错误码、失败缓存和依赖的脚本回退。
    @Test
    fun disabledNativeAddonsResolveWithoutReadingBinary() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "addons").toFile()
        try {
            val script = context.assets.open("audit/addon.cjs").bufferedReader().use { it.readText() }
            File(root, "entry.cjs").writeText(script)
            File(root, "fallback.js").writeText("module.exports = 42")
            val files = setOf("binding.node", "node_modules/native-package/index.node")
            for (name in files) {
                val binary = File(root, name)
                binary.parentFile?.mkdirs()
                binary.writeBytes(byteArrayOf(0xff.toByte(), 0, 1))
            }
            val sources = NodeProject.load(root)
            assertEquals(setOf("entry.cjs", "fallback.js"), sources.keys)
            assertEquals(files, (sources as NodeProject.Sources).nativeAddons)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val options = SessionOptions(modules = sources, memoryFileSystem = memory)
                    runtime.openSession(options).use { session ->
                        assertEquals("ok", session.evaluate("require('./entry.cjs')()"))
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 实际导入带链接的工作区包。项目外目标、失效和循环链接不产生模块，也不递归清理目标。
    @Test
    fun linkedWorkspaceAndSourceMaps() = runBlocking {
        val destinations = context.assets.open("npm-fixture/links.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "workspace")
        val links = mutableListOf<File>()
        fun link(name: String, target: String) {
            val file = root.resolve(name)
            Files.createDirectories(file.parent)
            val destination = file.parent.relativize(root.resolve(target))
            Files.createSymbolicLink(file, destination)
            links.add(file.toFile())
        }
        try {
            val sources = NodeProject.load(context.assets, "npm-fixture/workspace")
            for ((name, text) in sources) {
                val file = root.resolve(name)
                Files.createDirectories(file.parent)
                file.toFile().writeText(text)
            }
            for ((name, destination) in destinations) link(name, destination.jsonPrimitive.content)
            link("node_modules/outside", "..")
            link("missing.js", "absent.js")
            link("loop.js", "loop.js")
            val modules = NodeProject.load(root.toFile())
            assertEquals(sources.size, modules.size)
            assertEquals(2, (modules as NodeProject.Sources).links.size)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val options = SessionOptions(modules = modules, memoryFileSystem = memory)
                    runtime.openSession(options).use { session ->
                        assertEquals("ok", session.runModule())
                        assertEquals(
                            "MODULE_NOT_FOUND",
                            session.execute("try { require('outside') } catch (error) { return error.code }"),
                        )
                    }
                }
            }
        } finally {
            for (link in links) Files.deleteIfExists(link.toPath())
            root.toFile().deleteRecursively()
        }
    }

    // 复用原生测试项目，验证同步模块条件、导出缓存、异步依赖拒绝和两种文件模式。
    @Test
    fun requireSynchronousModules() = runBlocking {
        val modules = NodeProject.load(context.assets, "npm-fixture/module-sync")
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val options = SessionOptions(modules = modules, memoryFileSystem = memory)
                runtime.openSession(options).use { session ->
                    assertEquals("ok", session.evaluate("require('./loader/check.cjs')()"))
                    assertEquals("4", session.execute("import { value, advance } from './loader/counter.mjs'; advance(); value"))
                }
            }
        }
    }

    // 从测试 APK 导入真实 npm 包与预打包的 TypeScript 入口，在系统引擎执行。
    @Test
    fun installedNpmAndBundledEsm() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "npm").toFile()
        try {
            val project = NodeProject.load(context.assets, "npm-fixture/project")
            for ((name, source) in project) {
                val file = File(root, name).canonicalFile
                require(file.toPath().startsWith(root.canonicalFile.toPath()))
                file.parentFile?.mkdirs()
                file.writeText(source)
            }
            val modules = NodeProject.load(root)
            assertEquals(project, modules)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    val result = Json.parseToJsonElement(session.runModule()).jsonObject
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    assertEquals("1970-01-02", result.getValue("time").jsonPrimitive.content)
                    assertEquals("42", result.getValue("sum").jsonPrimitive.content)
                    assertEquals("true", result.getValue("match").jsonPrimitive.content)
                    assertEquals("7200000", result.getValue("duration").jsonPrimitive.content)
                    assertEquals("""{"0":[2],"1":[1,3]}""", result.getValue("groups").toString())
                    assertEquals("7200000", session.execute("require('ms')('2h')"))
                    assertEquals("42", session.evaluate("require('lodash-es').add(19, 23)"))
                    assertEquals("60000", session.execute("require('./entry.cjs').default"))
                    assertEquals("true", session.execute("require('ms') === require('ms')"))
                    assertTrue(runCatching { session.execute("require('missing-package')") }.isFailure)
                    assertEquals("1m", session.execute("require('ms')(60000)"))
                }
                val options = SessionOptions(modules = modules, useNodeReleaseMetadata = true)
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { version, versions, release } = await import('node:process')
                        const semver = require('semver')
                        const assert = require('node:assert/strict')
                        assert.equal(semver.valid(version), versions.node)
                        assert.equal(semver.satisfies(versions.node, version), true)
                        assert.equal(release, process.release)
                        assert.equal(release.name, 'node')
                        assert.equal(process.platform, 'android')
                        assert.equal(versions.modules, undefined)
                        assert.equal(versions.napi, undefined)
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 导入项目只加载模块，文件访问单独授权，并拦截上级目录和符号链接。
    @Test
    fun filePermissionsAndProjectEntry() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "node").toFile()
        val link = File(root, "escape").toPath()
        try {
            File(root, "package.json").writeText("""{"main":"app.js"}""")
            File(root, "app.js").writeText("module.exports = require('sum')(19, 23)")
            val pkg = File(root, "node_modules/sum")
            pkg.mkdirs()
            File(pkg, "index.js").writeText("module.exports = (a, b) => a + b")
            Files.createSymbolicLink(link, context.cacheDir.toPath())
            val modules = NodeProject.load(root)
            assertEquals(3, modules.size)
            assertTrue(runCatching { NodeProject.load(root, maxBytes = 2) }.isFailure)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    assertEquals("42", session.runModule())
                    assertEquals(
                        "true",
                        session.evaluate("process.mainModule === require.main && require.main.loaded && require.main.id === '.'"),
                    )
                    assertEquals("File access denied", session.evaluate("require('fs/promises').readFile('app.js').catch(e => e.message)"))
                    assertEquals("Network access denied", session.evaluate("fetch('https://example.org').catch(e => e.message)"))
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root))).use { session ->
                    assertTrue(runCatching { session.evaluate("require('fs/promises').writeFile('app.js', 'x')") }.isFailure)
                    assertTrue(session.evaluate("require('fs/promises').readFile('app.js','utf8')").contains("sum"))
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs/promises')
                        await fs.mkdir('temp/sub', {recursive: true})
                        await fs.writeFile('temp/sub/a', '你好')
                        await fs.appendFile('temp/sub/a', Buffer.from([0,255]))
                        const data = await fs.readFile('temp/sub/a')
                        const stat = await fs.stat('temp/sub/a')
                        await fs.unlink('temp/sub/a')
                        return [stat.size, data.toString('hex'), await fs.readdir('temp/sub')]
                        """.trimIndent(),
                    )
                    assertEquals("""[8,"e4bda0e5a5bd00ff",[]]""", result)
                    val boundary = session.execute(
                        """
                        const fs = require('node:fs')
                        const data = Buffer.alloc(1024 * 1024, 42)
                        await new Promise((resolve, reject) => {
                          fs.writeFile('boundary', data, err => err ? reject(err) : resolve())
                        })
                        const bytes = await new Promise((resolve, reject) => {
                          fs.readFile('boundary', (err, value) => err ? reject(err) : resolve(value))
                        })
                        await fs.promises.access('boundary')
                        await fs.promises.appendFile('boundary', 'x')
                        ;[bytes.length, bytes[0], bytes[bytes.length - 1], fs.statSync('boundary').size]
                        """.trimIndent(),
                    )
                    assertEquals("[1048576,42,42,1048577]", boundary)
                    File(root, "large").writeBytes(ByteArray(1024 * 1024 + 1))
                    assertEquals("1048577", session.execute("(await require('fs/promises').readFile('large')).length"))
                    session.execute("await require('fs/promises').appendFile('large','x')")
                    assertEquals(1048578L, File(root, "large").length())
                    assertEquals("42", session.execute("21 * 2"))
                    for (name in listOf("../outside", "escape/outside", "temp/../../outside")) {
                        assertTrue(runCatching { session.evaluate("require('fs/promises').writeFile('$name', 'bad')") }.isFailure)
                    }
                }
            }
        } finally {
            Files.deleteIfExists(link)
            root.deleteRecursively()
        }
    }
}
