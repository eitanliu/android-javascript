package com.eitanliu.javascript.sample

import android.content.Context
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.HostFunction
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.JavaScriptSession
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.ProcessAccess
import com.eitanliu.javascript.SessionOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.nio.file.Files

/** 应用内项目编译器。每次使用创建独立系统会话，编译结束、失败或取消后释放引擎和 WASM 内存。 */
class Esbuild private constructor(private val app: Context, private val tool: File, val version: String) {
    companion object {
        /** 首次使用时从 npm 安装官方 WASM 版，后续可离线使用同一版本。 */
        suspend fun prepare(context: Context, version: String): Esbuild = withContext(Dispatchers.IO) {
            require(version.matches(Regex("""\d+\.\d+\.\d+""")))
            val app = context.applicationContext
            val tools = app.noBackupFilesDir.resolve("node-tools/esbuild-wasm")
            check(tools.isDirectory || tools.mkdirs() || tools.isDirectory)
            val home = tools.resolve(version)
            if (!home.exists()) {
                val npm = NpmRegistry(app)
                val plan = npm.resolve(mapOf("esbuild-wasm" to version))
                val pending = Files.createTempDirectory(tools.toPath(), "install-").toFile()
                try {
                    npm.install(pending, plan)
                    check(pending.renameTo(home) || home.isDirectory)
                } finally {
                    pending.deleteRecursively()
                }
            }
            val tool = home.resolve("node_modules/esbuild-wasm")
            check(tool.resolve("lib/browser.js").isFile && tool.resolve("esbuild.wasm").isFile)
            Esbuild(app, tool, version)
        }
    }

    /** 项目挂载在 esbuild.workingDirectory。调用方提供的构建脚本可使用异步 build、transform 和插件接口。 */
    suspend fun <T> withCompiler(
        project: File,
        modules: Map<String, String> = emptyMap(),
        functions: Map<String, HostFunction> = emptyMap(),
        onConsole: (String) -> Unit = {},
        block: suspend (JavaScriptSession) -> T,
    ): T = withContext(Dispatchers.IO) {
        val sources = NodeProject.Sources(emptyMap()).apply {
            putAll(modules)
            this["node_modules/esbuild/index.js"] = app.assets.open("node-tools/compiler.cjs").bufferedReader().use { it.readText() }
            this["node_modules/esbuild/driver.cjs"] = tool.resolve("lib/browser.js").readText()
            wasmFiles["compiler.wasm"] = { tool.resolve("esbuild.wasm").readBytes() }
        }
        val options = SessionOptions(
            modules = sources,
            functions = functions,
            fileAccess = FileAccess(project, writable = true),
            fileMount = "/project",
            processAccess = ProcessAccess(identity = true),
            useProcessFileOwner = true,
            onConsole = onConsole,
        )
        JavaScriptRuntime.connect(app).use { runtime ->
            runtime.openSession(options).use { session -> block(session) }
        }
    }

    /** 按项目相对入口生成 JS、样式等文件，输出路径由 esbuild 的 outfile 或 outdir 指定。 */
    suspend fun build(project: File, options: JsonObject): List<String> =
        withCompiler(project, functions = mapOf("options" to { options })) { session ->
            val result = session.execute(
                """
                const fs = require('node:fs/promises')
                const path = require('node:path')
                const esbuild = require('esbuild')
                const { outputFiles } = await esbuild.build(await host.options())
                const outputs = outputFiles.map(file => path.relative(esbuild.workingDirectory, file.path))
                if (outputs.some(name => name === '..' || name.startsWith('../'))) throw Error('Output outside project')
                for (const file of outputFiles) {
                  await fs.mkdir(path.dirname(file.path), { recursive: true })
                  await fs.writeFile(file.path, file.contents)
                }
                outputs
                """.trimIndent(),
            )
            Json.parseToJsonElement(result).jsonArray.map { it.jsonPrimitive.content }
        }
}
