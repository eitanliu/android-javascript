package com.eitanliu.javascript

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.io.IOException
import java.nio.file.Files

/** 导入项目和已安装的 node_modules，不授予运行期目录访问权限。读取失败或取消时不返回部分模块。 */
object NodeProject {
    /** 项目内链接与原生扩展名称单独记录。传入原始结果才能区分扩展已禁用和文件不存在。 */
    class Sources(val links: Map<String, String>, val nativeAddons: Set<String> = emptySet()) : LinkedHashMap<String, String>()

    /** 默认不限制总字节数和文件数量。传入正数 maxBytes 时按调用方设置检查源码总字节数。 */
    suspend fun load(directory: File, maxBytes: Int = 0): Map<String, String> =
        withContext(Dispatchers.IO) {
            require(maxBytes >= 0 && directory.isDirectory)
            val root = directory.canonicalFile
            val links = mutableMapOf<String, String>()
            val nativeAddons = mutableSetOf<String>()
            val modules = Sources(links, nativeAddons)
            val extensions = setOf("js", "cjs", "mjs", "json", "map", "node")
            val ignored = setOf(".git", ".bin")
            fun linked(file: File): Boolean {
                if (!Files.isSymbolicLink(file.toPath())) return false
                val target = try {
                    file.toPath().toRealPath()
                } catch (_: IOException) {
                    // 失效和循环链接没有可加载的模块，解析该名称时再返回找不到模块。
                    return true
                }
                if (target.startsWith(root.toPath())) {
                    val relative = root.toPath().relativize(target)
                    if (relative.none { it.toString() in ignored } &&
                        (Files.isDirectory(target) || target.toFile().extension in extensions)
                    ) {
                        links[file.relativeTo(root).invariantSeparatorsPath] = relative.toString()
                    }
                }
                return true
            }
            var total = 0L
            val entries = root.walkTopDown().onEnter {
                it.name !in ignored && !linked(it)
            }.onFail { _, exception -> throw exception }
            for (file in entries) {
                ensureActive()
                if (file.isDirectory || linked(file) || !file.isFile) continue
                if (file.extension !in extensions) continue
                val name = file.relativeTo(root).invariantSeparatorsPath
                if (file.extension == "node") {
                    nativeAddons.add(name)
                    continue
                }
                if (maxBytes > 0) require(file.length() <= maxBytes - total) { "Project too large" }
                val bytes = file.readBytes()
                total += bytes.size
                if (maxBytes > 0) require(total <= maxBytes) { "Project too large" }
                modules[name] = bytes.decodeToString(throwOnInvalidSequence = true)
            }
            modules
        }
}

/** 在已装入源码的会话运行入口并等待导出的值或 Promise。 */
suspend fun JavaScriptSession.runModule(entry: String = "."): String =
    evaluate("require('node:module').runMain(${JsonPrimitive(entry)})")
