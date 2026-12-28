package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.node.NodePackage
import com.eitanliu.javascript.sample.node.NpmResult
import com.eitanliu.javascript.sample.node.ProjectInstaller
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class NodePackageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "node-package-").toFile()
    private val manifest = root.resolve("package.json")
    private val installer = ProjectInstaller(context)

    // 清理测试专属目录，不更改用户的工作目录。
    @After
    fun cleanup() {
        root.deleteRecursively()
    }

    private fun localPackage(path: String, name: String, version: String): File {
        val folder = root.resolve("node_modules/$path")
        check(folder.mkdirs())
        folder.resolve("package.json").writeText("""{"name":"$name","version":"$version"}""")
        folder.resolve("keep").writeText("local")
        return folder
    }

    // 读取包名、入口和两类依赖，缺失的发布入口可退回源码目录。
    @Test
    fun readProject() {
        root.resolve("src").mkdir()
        root.resolve("src/main.ts").writeText("export default 42")
        manifest.writeText(
            """
            {
              "name": "clock",
              "main": "dist/index.cjs",
              "dependencies": { "ms": "^2" },
              "devDependencies": { "@types/ms": "latest" }
            }
            """.trimIndent(),
        )
        val project = NodePackage.read(root)
        assertEquals("clock", project.name)
        assertEquals("src/main.ts", project.entry)
        assertEquals(mapOf("ms" to "^2", "@types/ms" to "latest"), project.dependencies)
        root.resolve("dist").mkdir()
        root.resolve("dist/index.cjs").writeText("module.exports = 1")
        assertEquals("dist/index.cjs", NodePackage.read(root).entry)
        manifest.writeText("""{"exports":{".":{"import":"./src/main.ts"}}}""")
        assertEquals("src/main.ts", NodePackage.read(root).entry)
    }

    // 已匹配的普通和作用域包可离线复用，清单以外的内容保持不变。
    @Test
    fun reuseExistingPackages() = runBlocking {
        manifest.writeText("""{"dependencies":{"@test/tool":"1.x"},"devDependencies":{"demo":"^2"}}""")
        val scoped = localPackage("@test/tool", "@test/tool", "1.2.0")
        val dev = localPackage("demo", "demo", "2.1.0")
        val extra = localPackage("extra", "extra", "1.0.0")
        assertEquals(NpmResult(0, 2), installer.install(root))
        for (folder in listOf(scoped, dev, extra)) assertEquals("local", folder.resolve("keep").readText())
    }

    // 无效清单、空依赖和越出项目的链接都不能覆盖本地内容。
    @Test
    fun preserveUnrelatedContents() = runBlocking {
        val other = localPackage("other", "other", "1.0.0")
        manifest.writeText("""{"dependencies":{"x":true}}""")
        assertTrue(runCatching { installer.install(root) }.isFailure)
        manifest.writeText("{}")
        assertEquals(NpmResult(0, 0), installer.install(root))
        val link = root.resolve("node_modules/link").toPath()
        Files.createSymbolicLink(link, root.parentFile!!.toPath())
        try {
            manifest.writeText("""{"dependencies":{"link":"*"}}""")
            assertTrue(runCatching { installer.install(root) }.isFailure)
        } finally {
            Files.delete(link)
        }
        assertEquals("local", other.resolve("keep").readText())
    }

    // 安装正式 npm 包，核对锁定版本、取消后回退、缺项补齐和第二次安装的复用行为。
    @Test
    fun installAndUpdate() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        manifest.writeText("""{"dependencies":{"ms":"^2"},"scripts":{"install":"exit 1"}}""")
        val lock = root.resolve("package-lock.json")
        lock.writeText(
            """
            {"lockfileVersion":3,"packages":{"node_modules/ms":{
              "version":"2.1.3",
              "integrity":"sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA=="
            }}}
            """.trimIndent(),
        )
        val original = lock.readText()
        val old = localPackage("ms", "ms", "2.1.2")
        val other = localPackage("keep-me", "keep-me", "1.0.0")
        val cancelled = runCatching { installer.install(root) { _, _ -> throw CancellationException("stop") } }
        assertTrue(cancelled.exceptionOrNull() is CancellationException)
        assertTrue(old.resolve("keep").exists())
        assertEquals(NpmResult(1, 0), installer.install(root))
        assertFalse(old.resolve("keep").exists())
        assertTrue(old.resolve("index.js").isFile)
        manifest.writeText("""{"dependencies":{"ms":"^2","is-odd":"3.0.1"}}""")
        assertEquals(NpmResult(2, 1), installer.install(root))
        assertTrue(root.resolve("node_modules/is-number/index.js").isFile)
        assertEquals(NpmResult(0, 3), installer.install(root))
        assertEquals("local", other.resolve("keep").readText())
        assertEquals(original, lock.readText())
        assertFalse(root.list().orEmpty().any { it.startsWith(".npm-") })
    }
}
