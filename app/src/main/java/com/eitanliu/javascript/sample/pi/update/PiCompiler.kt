package com.eitanliu.javascript.sample.pi.update

import android.content.Context
import android.jsruntime.HostFunction
import com.eitanliu.javascript.sample.node.Esbuild
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File

enum class PiStep { Sources, Resolve, Download, Compiler, Sdk, Server, Plugins, Web, Verify }

data class PiProgress(val step: PiStep, val completed: Int = 0, val total: Int = 0)

/** 仅在独立的安装目录工作。各阶段使用独立会话，生成的脚本、原始模块与网页分目录保存。 */
class PiCompiler(
    private val context: Context,
    private val root: File,
    private val compiler: Esbuild,
    private val scripts: Map<String, String>,
    private val progress: (PiProgress) -> Unit,
) {
    private val output = root.resolve("release")
    private val npm = root.resolve("node_modules")
    private val scope = npm.resolve("@earendil-works")
    private val roam = scope.resolve("pi-roam")
    private val resources = output.resolve("pi-roam/resources")
    private val controller = scripts.getValue("compile.mjs")

    private fun sdkEntries(): List<String> {
        val entries = checkNotNull(context.assets.list("pi-ai")).filter { it.endsWith(".mjs") }
        for (name in entries) {
            context.assets.open("pi-ai/$name").use { data ->
                root.resolve(name).outputStream().use { data.copyTo(it) }
            }
        }
        return entries
    }

    private fun strings(values: List<String>) = JsonArray(values.map(::JsonPrimitive))

    private suspend fun compileModules(
        target: String,
        entries: List<String>,
        additional: List<String> = emptyList(),
    ) {
        val files = compiler.withCompiler(root, mapOf("compile.mjs" to controller)) { session ->
            session.execute(
                """
                import { entries } from './compile.mjs'
                await entries('$target', ${strings(entries)}, ${strings(additional)})
                """.trimIndent(),
            )
        }
        val selected = mutableSetOf<File>()
        for (name in Json.parseToJsonElement(files).jsonArray) {
            val file = root.resolve(name.jsonPrimitive.content).canonicalFile
            require(file.startsWith(npm))
            selected.add(file)
            var parent = file.parentFile
            while (parent != null && parent != npm) {
                val manifest = parent.resolve("package.json")
                if (manifest.isFile) selected.add(manifest)
                parent = parent.parentFile
            }
        }
        check(selected.isNotEmpty())
        for (file in selected) {
            currentCoroutineContext().ensureActive()
            copy(file, output.resolve(target))
        }
    }

    private fun copy(file: File, folder: File) {
        val destination = folder.resolve(file.relativeTo(root))
        if (!destination.exists()) file.copyTo(destination)
    }

    private fun pluginModules() = buildMap {
        put("compile.mjs", controller)
        val library = scope.resolve("pi-roam/dist/src")
        for (folder in listOf(scope.resolve("chord"), scope.resolve("pi-schema"), scope.resolve("pi-telemetry"), npm.resolve("ws"))) {
            for (file in folder.walkTopDown()) {
                if (file.extension in listOf("js", "mjs", "cjs") || file.name == "package.json") {
                    put(file.relativeTo(root).invariantSeparatorsPath, file.readText())
                }
            }
        }
        for (file in listOf(roam.resolve("package.json"), library.resolve("install.js"), library.resolve("app.js"))) {
            put(file.relativeTo(root).invariantSeparatorsPath, file.readText())
        }
        for (file in library.resolve("api/v1/shared").walkTopDown().filter { it.extension == "js" }) {
            put(file.relativeTo(root).invariantSeparatorsPath, file.readText())
        }
    }

    private suspend fun compilePart(name: String): JsonObject {
        val callbacks = mapOf<String, HostFunction>(
            "progress" to { args ->
                progress(PiProgress(PiStep.Plugins, args[0].jsonPrimitive.int, args[1].jsonPrimitive.int))
                JsonNull
            },
        )
        val result = compiler.withCompiler(root, pluginModules(), callbacks) { session ->
            session.execute(
                """
                import { $name } from './compile.mjs'
                await $name()
                """.trimIndent(),
            )
        }
        return Json.parseToJsonElement(result).jsonObject
    }

    private fun copyWorker() {
        val target = output.resolve("pi-roam/worker")
        for (file in listOf(
            "pi-roam/package.json", "pi-roam/dist/worker.js", "pi-roam/dist/codemode-worker.js",
            "chord/package.json", "pi-ai/package.json", "pi-durable/package.json",
            "pi-images/package.json", "pi-images/pi-images.wasm",
        )) copy(scope.resolve(file), target)
        for (file in checkNotNull(roam.resolve("dist/chunks").listFiles())) {
            if (file.extension == "js") copy(file, target)
        }
        for (file in listOf("package.json", "quickjs.wasm")) copy(npm.resolve("quickjs-wasi/$file"), target)
    }

    private fun copyResources(): List<String> {
        val modules = output.resolve("pi-roam/modules")
        val preload = mutableListOf<String>()
        fun include(file: File) {
            copy(file, resources)
            preload.add(file.relativeTo(root).invariantSeparatorsPath)
        }
        val entry = Regex("""(?:server|web|worker|plugin|package)\.(?:m?[tj]sx?|json)""")
        for (file in roam.resolve("plugins").walkTopDown()) {
            if (!entry.matches(file.name)) continue
            if (file.extension in listOf("tsx", "jsx")) include(file) else copy(file, modules)
        }
        for (file in roam.resolve("src/web/public").walkTopDown().filter { it.isFile }) copy(file, resources)
        for (file in scope.resolve("elanor-fonts").walkTopDown().filter { it.isFile }) {
            if (file.name.startsWith("niphra", ignoreCase = true)) include(file)
        }
        for (name in listOf("elanor-fonts", "design-tokens")) copy(scope.resolve("$name/package.json"), modules)
        val design = scope.resolve("design-tokens")
        val token = Json.parseToJsonElement(design.resolve("package.json").readText()).jsonObject
        val css = token.getValue("exports").jsonObject.getValue("./pi.css").jsonPrimitive.content
        copy(design.resolve(css).canonicalFile, resources)
        return preload
    }

    private fun notices(packages: JsonObject) {
        val pattern = Regex("""(?:licen[cs]e|notice|third-party)(?:[-.].*)?""", RegexOption.IGNORE_CASE)
        output.resolve("NOTICE.txt").bufferedWriter().use { writer ->
            for ((path, item) in packages) {
                val name = item.jsonObject.getValue("name").jsonPrimitive.content
                val version = item.jsonObject.getValue("version").jsonPrimitive.content
                writer.appendLine("$name@$version")
                val directory = root.resolve(path)
                val notices = directory.listFiles().orEmpty().filter { it.isFile && pattern.matches(it.name) }
                for (file in notices.sortedBy { it.name }) writer.appendLine(file.readText())
                if (notices.isEmpty()) {
                    val manifest = Json.parseToJsonElement(directory.resolve("package.json").readText()).jsonObject
                    manifest["license"]?.let { writer.appendLine(it.toString()) }
                }
                val thirdParty = directory.resolve("THIRD_PARTY_NOTICES").listFiles().orEmpty()
                for (file in thirdParty.filter { it.isFile }.sortedBy { it.name }) writer.appendLine(file.readText())
                writer.appendLine()
            }
            for (file in listOf("LICENSE.pi", "LICENSE.quickjs")) {
                context.assets.open("pi-licenses/$file").bufferedReader().use { writer.appendLine(it.readText()) }
            }
        }
    }

    suspend fun compile(version: String, packages: JsonObject) {
        progress(PiProgress(PiStep.Sdk))
        compileModules("pi-ai", sdkEntries(), listOf(
            "@earendil-works/pi-durable/storage/sqlite/node",
            "@earendil-works/pi-codemode/worker",
            "@earendil-works/pi-codemode/portable",
        ))
        for (name in listOf("package.json", "quickjs.wasm")) copy(npm.resolve("quickjs-wasi/$name"), output.resolve("pi-ai"))
        progress(PiProgress(PiStep.Server))
        val server = scripts - "compile.mjs"
        for ((name, source) in server) root.resolve(name).writeText(source)
        // 两个入口共用 SDK 已写入的 endpoint.mjs。
        compileModules("pi-roam/modules", server.keys.toList() + "endpoint.mjs")
        copyWorker()
        val preload = copyResources()
        progress(PiProgress(PiStep.Plugins))
        val plugins = compilePart("plugins")
        progress(PiProgress(PiStep.Web))
        val base = compilePart("page")
        val manifest = buildJsonObject {
            put("base", base)
            put("version", version)
            put("preload", strings(preload))
            put("plugins", plugins)
            put("compiler", compiler.version)
            put("native", compiler.native)
        }
        resources.resolve("cache/manifest.json").writeText(manifest.toString())
        val paths = resources.walkTopDown().filter { it.isFile }
            .map { it.relativeTo(resources).invariantSeparatorsPath }.sorted().toList()
        output.resolve("pi-roam/resources.json").writeText(strings(paths).toString())
        notices(packages)
    }
}
