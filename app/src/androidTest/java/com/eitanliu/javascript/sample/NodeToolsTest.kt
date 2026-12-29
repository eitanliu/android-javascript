package com.eitanliu.javascript.sample

import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.node.Esbuild
import com.eitanliu.javascript.sample.node.NpmRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files

class NodeToolsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 从锁定范围选取上层依赖，不兼容的子依赖单独安装。
    @Test
    fun resolveLockedPackages() = runBlocking {
        val lock = Json.parseToJsonElement(
            """
            {
              "node_modules/demo":{"version":"1.0.0","integrity":"a","dependencies":{"lib":"^1.0.0"}},
              "node_modules/lib":{"version":"2.0.0","integrity":"b"},
              "node_modules/demo/node_modules/lib":{"version":"1.3.1","integrity":"c"}
            }
            """.trimIndent(),
        ).jsonObject
        val result = NpmRegistry(context).resolve(mapOf("demo" to "1.0.0", "lib" to "2.x"), lock)
        assertEquals(lock.keys, result.keys)
        assertEquals("1.3.1", result.getValue("node_modules/demo/node_modules/lib").jsonObject.getValue("version").jsonPrimitive.content)
    }

    // 不同包元数据可以乱序返回，同名依赖仍按声明顺序提升或留在子目录。
    @Test
    fun resolveConcurrentMetadataInDeclarationOrder() = runBlocking {
        val options = SessionOptions(modules = NodeProject.load(context.assets, "node-tools"))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const { resolve } = require('./resolve.cjs')
                    let active = 0, peak = 0, shared = 0
                    const one = '1.0.0', two = '2.0.0'
                    const input = { dependencies: { first: one, second: one, third: one }, locked: {} }
                    const packages = await resolve(input, async name => {
                      peak = Math.max(peak, ++active)
                      await new Promise(done => setTimeout(done, name === 'first' ? 15 : 1))
                      active--
                      const entry = {version: one, integrity: 'a'}
                      if (name === 'shared') {
                        shared++
                        return {versions: {[one]: entry, [two]: {version: two, integrity: 'b'}}, tags: {}}
                      }
                      entry.dependencies = {shared: name === 'second' ? two : one}
                      return {versions: {[one]: entry}, tags: {}}
                    })
                    ;[peak > 1, shared, Object.keys(packages).length, packages['node_modules/shared'].version,
                      packages['node_modules/second/node_modules/shared'].version]
                    """.trimIndent(),
                )
                assertEquals("""[true,1,5,"1.0.0","2.0.0"]""", result)
            }
        }
    }

    // 显式联网测试从 npm 安装普通依赖并在系统引擎中打包和运行 TypeScript 项目。
    @Test
    fun buildTypeScriptProject() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        compileProject(context)
    }

    // 只替换安装目录来模拟不含 ARM64 组件的 APK，其余步骤使用真实的 WASM、文件和系统会话。
    @Test
    fun useWasmWithoutNativeBinary() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val installed = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getApplicationInfo() = ApplicationInfo(super.getApplicationInfo()).apply {
                nativeLibraryDir = context.cacheDir.resolve("absent-abi").path
            }
        }
        compileProject(installed, expectFallback = true)
    }

    private suspend fun compileProject(context: Context, expectFallback: Boolean = false) {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "esbuild-").toFile()
        try {
            val npm = NpmRegistry(context)
            val compiler = Esbuild.prepare(context, "0.28.2")
            if (expectFallback) assertFalse(compiler.native)
            Log.i("NodeTools", "Native esbuild: " + compiler.native)
            npm.install(root, npm.resolve(mapOf("ms" to "2.1.3")))
            root.resolve("app.ts").writeText(
                """
                import ms from 'ms'
                const value: number = ms('2m')
                module.exports = value
                """.trimIndent(),
            )
            val options = buildJsonObject {
                putJsonArray("entryPoints") { add("app.ts") }
                put("outfile", "dist/main.cjs")
                put("platform", "node")
                put("format", "cjs")
                put("bundle", true)
            }
            val paths = withTimeout(60000) { compiler.build(root, options) }
            Log.i("NodeTools", "Compiled $paths")
            assertTrue("dist/main.cjs" in paths)
            val loaded = SessionOptions(modules = NodeProject.load(root.resolve("dist")))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(loaded).use { session ->
                    assertEquals("120000", session.execute("require('./main.cjs')"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }
}
