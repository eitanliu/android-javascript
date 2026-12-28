package com.eitanliu.javascript.sample.node

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.io.IOException
import java.nio.file.Files

data class NodePackage(
    val name: String?,
    val dependencies: Map<String, String>,
    val entry: String?,
) {
    companion object {
        val extensions = listOf("js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx")

        /** 每次执行重新读取项目文件。未生成发布入口的源码工程也可直接选择源码。 */
        fun read(directory: File): NodePackage {
            val root = directory.canonicalFile
            val manifest = root.projectFile("package.json").readManifest()
            val dependencies = buildMap {
                for (section in listOf("devDependencies", "dependencies")) {
                    val entries = manifest[section] ?: continue
                    for ((name, version) in entries.jsonObject) {
                        require(version is JsonPrimitive && version.isString && version.content.isNotBlank()) {
                            "package.json · $section.$name"
                        }
                        put(name, version.content)
                    }
                }
            }
            fun entry(value: String): String? {
                if (value.isBlank() || File(value).isAbsolute) return null
                val file = root.resolve(value).canonicalFile
                if (!file.startsWith(root)) return null
                if (file.isFile && file.extension in extensions) return file.relativeTo(root).invariantSeparatorsPath
                val base = if (file.isDirectory) file.resolve("index") else file
                return extensions.asSequence().map { File(base.path + "." + it) }
                    .firstOrNull { it.isFile && it.canonicalFile.startsWith(root) }?.relativeTo(root)?.invariantSeparatorsPath
            }
            val exports = manifest["exports"]
            val mainExport = (exports as? JsonObject)?.get(".") ?: exports
            val candidates = buildList {
                for (key in listOf("main", "module", "source")) manifest[key]?.text()?.let(::add)
                mainExport?.text()?.let(::add)
                if (mainExport is JsonObject) {
                    for (key in listOf("import", "require", "default")) mainExport[key]?.text()?.let(::add)
                }
                val bin = manifest["bin"]
                (if (bin is JsonObject) bin.values.firstOrNull() else bin)?.text()?.let(::add)
                addAll(listOf("index", "src/index", "src/main", "main"))
            }
            return NodePackage(manifest["name"]?.text(), dependencies, candidates.firstNotNullOfOrNull(::entry))
        }

        private fun JsonElement.text() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
    }
}

// 包清单和入口必须属于本次选择的项目。
fun File.projectFile(path: String): File {
    val root = canonicalFile
    val file = root.resolve(path).canonicalFile
    require(file.startsWith(root)) { path }
    return file
}

private fun File.readManifest(): JsonObject = try {
    Json.parseToJsonElement(readText().removePrefix("\uFEFF")).jsonObject
} catch (error: Exception) {
    throw IOException("$name · " + error.message, error)
}

data class NpmResult(val installed: Int, val reused: Int)

/** 工作区中的安装保留无关包。先完整校验新包，再逐个替换；提交失败时撤销已经完成的移动。 */
class ProjectInstaller(context: Context) {
    private val npm = NpmRegistry(context)

    companion object {
        private val changes = Mutex()
    }

    suspend fun install(directory: File, progress: (Int, Int) -> Unit = { _, _ -> }): NpmResult =
        withContext(Dispatchers.IO) {
            changes.withLock {
                val root = directory.canonicalFile
                val dependencies = NodePackage.read(root).dependencies
                if (dependencies.isEmpty()) return@withLock NpmResult(0, 0)
                val lock = root.projectFile("package-lock.json")
                val packages = if (lock.isFile) lock.readManifest()["packages"]?.jsonObject else null
                val plan = npm.resolve(dependencies, packages ?: JsonObject(emptyMap())) { path, name ->
                    withContext(Dispatchers.IO) local@{
                        val folder = root.resolve(path)
                        if (!folder.exists() && !Files.isSymbolicLink(folder.toPath())) return@local null
                        check(folder.canonicalFile == folder) { path }
                        val data = root.projectFile("$path/package.json").readManifest()
                        check(data["name"]?.jsonPrimitive?.content == name) { "$path/package.json" }
                        data
                    }
                }
                val updates = JsonObject(plan.filterValues { it.jsonObject["reuse"]?.jsonPrimitive?.booleanOrNull != true })
                if (updates.isNotEmpty()) {
                    if (root.resolve("node_modules").exists()) merge(root, updates, progress)
                    else npm.install(root, updates, progress)
                }
                NpmResult(updates.size, plan.size - updates.size)
            }
        }

    private suspend fun merge(root: File, updates: JsonObject, progress: (Int, Int) -> Unit) {
        val stage = Files.createTempDirectory(root.toPath(), ".npm-").toFile()
        val applied = mutableListOf<Pair<File, File?>>()
        var keepBackup = false
        try {
            npm.install(stage, updates, progress)
            for (path in updates.keys) {
                // 新父包和它的嵌套依赖一次移动。
                val parent = path.substringBeforeLast("/node_modules/", "")
                if (parent in updates) continue
                currentCoroutineContext().ensureActive()
                val target = root.resolve(path)
                check(target.canonicalFile == target) { path }
                val folder = checkNotNull(target.parentFile)
                check(folder.isDirectory || folder.mkdirs()) { path }
                val backup = if (target.exists()) stage.resolve("previous-" + applied.size) else null
                if (backup != null) check(target.renameTo(backup)) { path }
                applied.add(target to backup)
                check(stage.resolve(path).renameTo(target)) { path }
            }
        } catch (failure: Throwable) {
            for ((index, pair) in applied.asReversed().withIndex()) {
                val (target, backup) = pair
                if (target.exists() && !target.renameTo(stage.resolve("discard-$index"))) {
                    keepBackup = true
                }
                if (backup != null && !backup.renameTo(target)) keepBackup = true
            }
            if (keepBackup) throw IOException(stage.path, failure)
            throw failure
        } finally {
            // 旧包可能包含符号链接，清理备份时不能遍历链接目标。
            if (!keepBackup) Files.walk(stage.toPath()).use { files ->
                files.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) }
            }
        }
    }
}
