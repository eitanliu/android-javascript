package com.eitanliu.javascript

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.nio.file.Files

/** 导入项目和已安装的 node_modules，不授予运行期目录访问权限。读取失败或取消时不返回部分模块。 */
object NodeProject {
    /** 默认不限制总字节数和文件数量。传入正数 maxBytes 时按调用方设置检查源码总字节数。 */
    suspend fun load(directory: File, maxBytes: Int = 0): Map<String, String> =
        withContext(Dispatchers.IO) {
            require(maxBytes >= 0 && directory.isDirectory)
            val root = directory.canonicalFile
            val modules = mutableMapOf<String, String>()
            var total = 0L
            val entries = root.walkTopDown().onEnter {
                !Files.isSymbolicLink(it.toPath()) && it.name != ".git" && it.name != ".bin"
            }.onFail { _, exception -> throw exception }
            for (file in entries) {
                ensureActive()
                if (Files.isSymbolicLink(file.toPath()) || !file.isFile) continue
                if (file.extension !in setOf("js", "cjs", "mjs", "json")) continue
                if (maxBytes > 0) require(file.length() <= maxBytes - total) { "Project too large" }
                val bytes = file.readBytes()
                total += bytes.size
                if (maxBytes > 0) require(total <= maxBytes) { "Project too large" }
                modules[file.relativeTo(root).invariantSeparatorsPath] = bytes.decodeToString(throwOnInvalidSequence = true)
            }
            modules
        }
}

/** 在已装入源码的会话运行入口并等待导出的值或 Promise。 */
suspend fun JavaScriptSession.runModule(entry: String = "."): String =
    evaluate("require('node:module').runMain(${JsonPrimitive(entry)})")
