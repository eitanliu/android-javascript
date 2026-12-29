package com.eitanliu.javascript.sample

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
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files
import java.util.zip.ZipFile

class NodeToolsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 应用只携带编译适配脚本。原生服务及按需下载的编译器都不应随 APK 分发。
    @Test
    fun keepCompilerOutOfApk() {
        val info = context.applicationInfo
        val scripts = context.assets.list("node-tools").orEmpty()
        assertTrue("compiler.cjs" in scripts && "project.cjs" in scripts)
        for (path in listOf(info.sourceDir) + info.splitSourceDirs.orEmpty()) {
            ZipFile(path).use { apk ->
                val unexpected = apk.entries().asSequence().map { it.name }.filter { name ->
                    name.endsWith("/libandroid_esbuild.so") || name.endsWith("/esbuild.wasm") ||
                        name.startsWith("assets/esbuild-service/") ||
                        name == "assets/node-tools/native.cjs" || name == "assets/node-tools/stdio.cjs"
                }.toList()
                assertTrue(unexpected.toString(), unexpected.isEmpty())
            }
        }
    }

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

    // 导入编译器不应初始化 WASM。第一次转换和后续打包共用同一个实例。
    @Test
    fun loadWasmOnFirstCompilation() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "esbuild-wasm-").toFile()
        try {
            val compiler = Esbuild.prepare(context)
            val result = compiler.withCompiler(root) { session ->
                session.execute(
                    """
                    const compile = WebAssembly.compile
                    let count = 0
                    WebAssembly.compile = (...args) => { count++; return compile(...args) }
                    const esbuild = require('esbuild')
                    const counts = [count]
                    const transformed = await esbuild.transform('const answer: number = 42', { loader: 'ts' })
                    counts.push(count)
                    const built = await esbuild.build({
                      stdin: { contents: transformed.code },
                      outfile: 'result.js',
                    })
                    counts.push(count)
                    const output = built.outputFiles.find(file => file.path.endsWith('/result.js'))
                    ;[esbuild.version, counts, output.text.includes('42')]
                    """.trimIndent(),
                )
            }
            assertEquals("""["${BuildConfig.ESBUILD_VERSION}",[0,1,1],true]""", result)
        } finally {
            root.deleteRecursively()
        }
    }

    // 显式联网测试从 npm 安装普通依赖并在系统引擎中打包和运行 TypeScript 项目。
    @Test
    fun buildTypeScriptProject() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "esbuild-").toFile()
        try {
            val npm = NpmRegistry(context)
            val compiler = Esbuild.prepare(context)
            Log.i("NodeTools", "esbuild-wasm ${compiler.version}")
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
