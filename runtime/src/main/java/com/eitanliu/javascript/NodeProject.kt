package com.eitanliu.javascript

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.nio.file.Files

/** 只导入指定目录中的模块源码，包含已安装的 node_modules。不会为脚本授予磁盘访问权限。 */
object NodeProject {
    suspend fun load(directory: File, maxBytes: Int = 8 * 1024 * 1024): Map<String, String> =
        withContext(Dispatchers.IO) {
            require(maxBytes > 0 && directory.isDirectory)
            val root = directory.canonicalFile
            val modules = mutableMapOf<String, String>()
            var remaining = maxBytes
            val entries = root.walkTopDown().onEnter {
                !Files.isSymbolicLink(it.toPath()) && it.name != ".git" && it.name != ".bin"
            }.onFail { _, exception -> throw exception }
            for (file in entries) {
                ensureActive()
                if (Files.isSymbolicLink(file.toPath()) || !file.isFile) continue
                if (file.extension !in setOf("js", "cjs", "mjs", "json")) continue
                require(file.length() <= remaining && modules.size < 10_000) { "Project too large" }
                val bytes = file.readBytes()
                remaining -= bytes.size
                require(remaining >= 0) { "Project too large" }
                modules[file.relativeTo(root).invariantSeparatorsPath] = bytes.decodeToString(throwOnInvalidSequence = true)
            }
            modules
        }
}

/** 在已装入源码的会话运行入口并等待导出的值或 Promise。 */
suspend fun JavaScriptSession.runModule(entry: String = "."): String =
    evaluate("require('node:module').runMain(${JsonPrimitive(entry)})")
