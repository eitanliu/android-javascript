package com.eitanliu.javascript.sample

import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.SessionOptions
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

    // 显式联网测试从 npm 安装普通依赖并在系统引擎中打包和运行 TypeScript 项目。
    @Test
    fun buildTypeScriptProject() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "esbuild-").toFile()
        try {
            val npm = NpmRegistry(context)
            val compiler = Esbuild.prepare(context, "0.28.2")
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
        Unit
    }
}
