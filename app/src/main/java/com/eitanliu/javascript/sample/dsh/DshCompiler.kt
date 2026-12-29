package com.eitanliu.javascript.sample.dsh

import android.content.Context
import com.eitanliu.javascript.sample.node.Esbuild
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.File

/** 在独立安装目录编译 Web 宿主，保留动态插件、浏览器分块和包清单之间的相对路径。 */
class DshCompiler(private val context: Context, private val root: File) {
    private val output = root.resolve("release")
    private val npm = root.resolve("node_modules")
    private val scope = npm.resolve("@deepseek-ai")

    suspend fun compile(packages: Set<String>): File {
        val entries = mutableListOf<String>()
        val hosts = mutableListOf<String>()
        val hostPackages = setOf("dsh", "dsh-app-boot", "dsh-web-app", "dsh-host-webserver")
        for (pkg in checkNotNull(scope.listFiles())) {
            for (file in pkg.resolve("lib").listFiles().orEmpty()) {
                if (!file.isFile || file.extension != "js" || file.name.startsWith("client.") ||
                    file.name.endsWith(".remote-client.js")
                ) continue
                val path = file.relativeTo(root).invariantSeparatorsPath
                entries.add(path)
                if (pkg.name in hostPackages) hosts.add(path)
            }
        }
        check(hosts.isNotEmpty())
        val compiler = Esbuild.prepare(context)
        context.assets.open("dsh-install/host.mjs").use { source ->
            root.resolve("host.mjs").outputStream().use { source.copyTo(it) }
        }
        val script = context.assets.open("dsh-install/compile.mjs").bufferedReader().use { it.readText() }
        val graph = compiler.withCompiler(root, mapOf("compile.mjs" to script)) { session ->
            session.execute(
                """
                import esbuild from 'esbuild'
                import { compile } from './compile.mjs'
                await compile(esbuild.workingDirectory, ${Json.encodeToString(entries)}, ${Json.encodeToString(hosts)})
                """.trimIndent(),
            )
        }
        val files = mutableSetOf<File>()
        for (item in Json.parseToJsonElement(graph).jsonArray) {
            val file = root.resolve(item.jsonPrimitive.content).canonicalFile
            require(file.startsWith(npm))
            files.add(file)
            var parent = file.parentFile
            while (parent != null && parent != npm) {
                val manifest = parent.resolve("package.json")
                if (manifest.isFile) files.add(manifest)
                parent = parent.parentFile
            }
        }
        for (name in packages) {
            currentCoroutineContext().ensureActive()
            val pkg = root.resolve(name)
            files.add(pkg.resolve("package.json"))
            pkg.listFiles().orEmpty().filterTo(files) {
                it.isFile && (it.name.startsWith("LICENSE", true) || it.name.startsWith("NOTICE", true))
            }
            if (pkg.parentFile == scope) collectPlugin(pkg, files)
        }
        for (file in files) {
            currentCoroutineContext().ensureActive()
            val destination = output.resolve(file.relativeTo(root))
            if (!destination.exists()) file.copyTo(destination)
        }
        context.assets.open("dsh-install/android.patch.yml").use { source ->
            output.resolve("android.patch.yml").outputStream().use { source.copyTo(it) }
        }
        return output
    }

    // Cordis 按配置定位插件和接口声明，客户端文件由官方服务按需发送。
    private fun collectPlugin(pkg: File, files: MutableSet<File>) {
        val skipped = setOf("src", "node_modules", "devtools")
        val code = setOf("js", "cjs", "mjs", "json")
        for (file in pkg.walkTopDown().onEnter { it.name !in skipped }) {
            if (!file.isFile || file.extension == "map") continue
            val path = file.relativeTo(pkg).invariantSeparatorsPath
            if (path.endsWith(".patch.yml") || path.startsWith("locale/") || path.startsWith("resources/") ||
                path.startsWith("lib/assets/") || path.startsWith("lib/") && file.extension in code ||
                pkg.name == "dsh-web-frontend" && path.startsWith("dist/")
            ) files.add(file)
        }
    }
}
