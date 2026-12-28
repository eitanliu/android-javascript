package com.eitanliu.javascript.sample.node

import android.content.Context
import com.eitanliu.javascript.ChildProcessAccess
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.HostFunction
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.JavaScriptSession
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.ProcessAccess
import com.eitanliu.javascript.SessionOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.nio.file.Files

/** 应用内项目编译器。每次使用创建独立系统会话，编译结束、失败或取消后释放工具进程或 WASM 实例。 */
class Esbuild private constructor(
    private val app: Context,
    private val tool: File,
    val version: String,
    val native: Boolean,
) {
    companion object {
        private fun bundledVersion(context: Context) = context.assets.open("esbuild-service/package.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject.getValue("version").jsonPrimitive.content
        }

        /** 普通示例默认使用构建时锁定的编译器版本。 */
        suspend fun prepare(context: Context): Esbuild = withContext(Dispatchers.IO) {
            prepare(context, bundledVersion(context))
        }

        /** 首选 APK 随附的同版 ARM64 程序。其他架构或不同版本首次使用时下载对应的官方 WASM 版。 */
        suspend fun prepare(context: Context, version: String): Esbuild = withContext(Dispatchers.IO) {
            require(version.matches(Regex("""\d+\.\d+\.\d+""")))
            val app = context.applicationContext
            val binary = File(app.applicationInfo.nativeLibraryDir, "libandroid_esbuild.so")
            if (binary.isFile && binary.canExecute() && bundledVersion(app) == version) {
                return@withContext Esbuild(app, binary, version, native = true)
            }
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
            Esbuild(app, tool, version, native = false)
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
        val root = project.canonicalFile
        // Android 可能禁止枚举 /storage，esbuild 又会还原工作目录的真实路径。
        // 只链接项目的顶层条目，保留相对入口、输出和 tsconfig 的解析基准。
        val view = if (native && !root.startsWith(app.dataDir.canonicalFile)) {
            Files.createTempDirectory(app.cacheDir.canonicalFile.toPath(), "esbuild-")
        } else null
        try {
            if (view != null) Files.newDirectoryStream(root.toPath()).use { entries ->
                for (entry in entries) {
                    ensureActive()
                    Files.createSymbolicLink(view.resolve(entry.fileName), entry)
                }
            }
            val mount = view?.toString() ?: if (native) root.path else "/project"
            openCompiler(root, mount, modules, functions, onConsole, block)
        } finally {
            if (view != null) {
                Files.newDirectoryStream(view).use { links -> links.forEach { Files.deleteIfExists(it) } }
                Files.deleteIfExists(view)
            }
        }
    }

    private suspend fun <T> openCompiler(
        root: File,
        mount: String,
        modules: Map<String, String>,
        functions: Map<String, HostFunction>,
        onConsole: (String) -> Unit,
        block: suspend (JavaScriptSession) -> T,
    ): T {
        fun asset(path: String) = app.assets.open(path).bufferedReader().use { it.readText() }
        val sources = NodeProject.Sources(emptyMap()).apply {
            putAll(modules)
            if (native) {
                this["node_modules/esbuild/index.js"] = asset("node-tools/native.cjs")
                this["node_modules/esbuild/stdio.cjs"] = asset("node-tools/stdio.cjs")
                this["node_modules/esbuild/bin/esbuild"] = asset("esbuild-service/bin/esbuild")
                this["node_modules/esbuild/lib/main.js"] = asset("esbuild-service/lib/main.js")
                this["node_modules/esbuild/project.json"] = buildJsonObject {
                    put("root", mount)
                    put("linked", mount != root.path)
                }.toString()
            } else {
                this["node_modules/esbuild/index.js"] = asset("node-tools/compiler.cjs")
                this["node_modules/esbuild/driver.cjs"] = tool.resolve("lib/browser.js").readText()
                wasmFiles["compiler.wasm"] = { tool.resolve("esbuild.wasm").readBytes() }
            }
        }
        val command = if (!native) null else ChildProcessAccess { request ->
            if (request.file != "/node_modules/esbuild/bin/esbuild" ||
                request.arguments != listOf("--service=$version", "--ping") ||
                request.stdio != listOf("pipe", "pipe", "pipe") || request.detached || request.cwd != "/"
            ) return@ChildProcessAccess null
            ProcessBuilder(listOf(tool.path) + request.arguments).directory(File(mount)).apply {
                environment().clear()
            }
        }
        val options = SessionOptions(
            modules = sources,
            functions = functions,
            fileAccess = FileAccess(root, writable = true),
            fileMount = mount,
            childProcessAccess = command,
            processAccess = ProcessAccess(identity = true),
            useProcessFileOwner = true,
            onConsole = onConsole,
        )
        return JavaScriptRuntime.connect(app).use { runtime ->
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
