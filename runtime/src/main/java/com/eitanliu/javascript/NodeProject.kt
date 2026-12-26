package com.eitanliu.javascript

import android.content.res.AssetManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption

/** 导入项目和已安装的 node_modules，不授予运行期目录访问权限。读取失败或取消时不返回部分模块。 */
object NodeProject {
    private val extensions = setOf("js", "cjs", "mjs", "ts", "cts", "mts", "json", "map", "node", "wasm")
    private val ignored = setOf(".git", ".bin")

    /** 链接、原生扩展和按需读取的 WASM 文件独立于源码。将原始结果交给会话才能保留这些信息。 */
    class Sources(val links: Map<String, String>, val nativeAddons: Set<String> = emptySet()) : LinkedHashMap<String, String>() {
        /** 以项目相对路径注册。读取器在 IO 调度器运行，交付当前请求独占的字节数组，失败可重试。 */
        val wasmFiles = mutableMapOf<String, () -> ByteArray>()

        /** 额外的只读项目文件。首次 readFile 时在 IO 调度器加载，内存卷内可继续修改。路径不与源码或 WASM 重复。 */
        val resourceFiles = mutableMapOf<String, () -> ByteArray>()
    }

    /** 默认不限制总字节数和文件数量。传入正数 maxBytes 时按调用方设置检查源码总字节数。 */
    suspend fun load(directory: File, maxBytes: Int = 0): Map<String, String> =
        withContext(Dispatchers.IO) {
            require(maxBytes >= 0 && directory.isDirectory)
            val root = directory.canonicalFile
            val links = mutableMapOf<String, String>()
            val nativeAddons = mutableSetOf<String>()
            val modules = Sources(links, nativeAddons)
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
                if (file.extension == "wasm") {
                    val path = file.toPath()
                    modules.wasmFiles[name] = {
                        // 导入后文件或父目录可能已被换为链接，读取时仍须指向原先登记的位置。
                        check(path.toRealPath() == path && Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) { "EACCES" }
                        Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS).use { it.readBytes() }
                    }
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

    /**
     * 以 APK 的指定 assets 目录为项目根，保留包清单、模块和源码映射的相对路径。
     * 只读取打包资源，不复制到磁盘、不授予文件权限。空目录、源码读取失败或取消不会交付部分项目。
     * WASM 在会话首次使用对应文件时读取，失败将报告给当次脚本调用。
     */
    suspend fun load(assets: AssetManager, directory: String, maxBytes: Int = 0): Map<String, String> =
        withContext(Dispatchers.IO) {
            val root = directory.trimEnd('/')
            require(maxBytes >= 0 && root.split('/').none { it.isEmpty() || it == "." || it == ".." })
            val addons = mutableSetOf<String>()
            val modules = Sources(emptyMap(), addons)
            val pending = ArrayDeque<String>()
            pending.add(root)
            var total = 0L
            while (pending.isNotEmpty()) {
                ensureActive()
                val path = pending.removeLast()
                val entries = assets.list(path) ?: throw IOException("Cannot list asset $path")
                if (entries.isNotEmpty()) {
                    for (name in entries) if (name !in ignored) pending.add("$path/$name")
                    continue
                }
                if (path == root) throw IOException("Missing or empty asset directory: $root")
                val extension = path.substringAfterLast('.', "")
                if (extension !in extensions) continue
                val name = path.removePrefix("$root/")
                if (extension == "node") {
                    addons.add(name)
                    continue
                }
                if (extension == "wasm") {
                    modules.wasmFiles[name] = { assets.readWasm(path) }
                    continue
                }
                val bytes = assets.open(path, AssetManager.ACCESS_STREAMING).use { it.readBytes() }
                total += bytes.size
                if (maxBytes > 0) require(total <= maxBytes) { "Project too large" }
                modules[name] = bytes.decodeToString(throwOnInvalidSequence = true)
            }
            modules
        }
}

/** 从 APK 读取指定模块的独占字节数组，调用方在 IO 调度器执行。读取失败不返回部分数据。 */
fun AssetManager.readWasm(path: String): ByteArray =
    DataInputStream(open(path, AssetManager.ACCESS_STREAMING)).use { input ->
        // Android 资源流的 available() 返回剩余字节数，直接填充交给沙箱的数组。
        val data = ByteArray(input.available())
        input.readFully(data)
        check(input.read() == -1) { "Unexpected $path length" }
        data
    }

/** 在已装入源码的会话运行入口并等待导出的值或 Promise。 */
suspend fun JavaScriptSession.runModule(entry: String = "."): String =
    evaluate("require('node:module').runMain(${JsonPrimitive(entry)})")
