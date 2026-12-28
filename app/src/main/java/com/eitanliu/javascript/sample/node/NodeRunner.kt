package com.eitanliu.javascript.sample.node

import android.content.Context
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.JavaScriptExitException
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File

/** 文件名相对于当前项目。没有文件入口时使用编辑器内容，编译与运行分别在独立的系统会话完成。 */
class NodeRunner(context: Context) {
    private val app = context.applicationContext

    suspend fun run(
        directory: File,
        entry: String? = null,
        code: String = "",
        compile: Boolean = false,
        onExecuting: () -> Unit = {},
    ): String = withContext(Dispatchers.IO) {
        val root = directory.canonicalFile
        val file = entry?.let {
            val source = root.projectFile(it)
            check(source.isFile && source.extension in NodePackage.extensions) {
                app.getString(R.string.node_entry_missing, it)
            }
            source.relativeTo(root).invariantSeparatorsPath
        }
        val project = !compile && (file != null || root.resolve("package.json").isFile || root.resolve("node_modules").isDirectory)
        val modules = if (project) NodeProject.load(root) as NodeProject.Sources else NodeProject.Sources(emptyMap())
        val demo = file == null && !root.resolve("node_modules/math-demo").exists()
        if (demo) modules.putAll(NodeProject.load(app.assets, "node-demo"))

        var script = code
        var main = file
        if (compile) {
            val compiler = Esbuild.prepare(app)
            val input = buildJsonObject {
                put("entry", JsonPrimitive(file))
                put("code", code)
                put("demo", demo)
            }
            val driver = app.assets.open("node-tools/project.cjs").bufferedReader().use { it.readText() }
            val output = compiler.withCompiler(
                root,
                modules = mapOf("project.cjs" to driver),
                functions = mapOf("input" to { input }),
            ) { session ->
                session.execute("await require('./project.cjs').compile(await host.input())")
            }
            val bundle = Json.parseToJsonElement(output).jsonObject
            script = bundle.getValue("code").jsonPrimitive.content
            if (!bundle.getValue("script").jsonPrimitive.boolean) {
                main = bundle.getValue("target").jsonPrimitive.content
                modules[main] = script
            }
        }

        onExecuting()
        val console = StringBuffer()
        val options = SessionOptions(
            modules = modules,
            fileAccess = FileAccess(root, writable = true, exposeRealPaths = true),
            onConsole = { console.appendLine(it) },
        )
        val result = try {
            JavaScriptRuntime.connect(app).use { runtime ->
                runtime.openSession(options).use { session ->
                    if (main == null) session.execute(script)
                    else session.execute(
                        """
                        const value = await require('node:module').runMain(${JsonPrimitive("./" + main)})
                        value?.[Symbol.toStringTag] === 'Module' && Object.keys(value).length === 1 && 'default' in value
                          ? await value.default : value
                        """.trimIndent(),
                    )
                }
            }
        } catch (exit: JavaScriptExitException) {
            if (exit.exitCode != 0 || exit.signal != null) throw exit
            "undefined"
        }
        val logs = console.toString().trimEnd()
        when {
            logs.isEmpty() -> result
            result == "undefined" || result == "{}" -> logs
            else -> logs + "\n" + result
        }
    }
}
