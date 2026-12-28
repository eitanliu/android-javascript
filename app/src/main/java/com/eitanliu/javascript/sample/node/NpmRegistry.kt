package com.eitanliu.javascript.sample.node

import android.content.Context
import android.util.Base64
import com.eitanliu.javascript.HostFunction
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.SessionOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import kotlin.coroutines.resumeWithException

/** 用官方 npm 源安装普通依赖及必要的对等依赖。只解包文件，不运行包的安装脚本。 */
class NpmRegistry(context: Context) {
    private val app = context.applicationContext

    companion object {
        private val client = OkHttpClient.Builder()
            .followRedirects(false)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
        private val namePattern = Regex("""(?:@[\w.-]+/)?[\w-][\w.-]*""")
        private val versionPattern = Regex("""\d+\.\d+\.\d+(?:[-+][\w.+-]+)?""")
    }

    private class RegistryError(code: Int) : IOException("npm HTTP $code")

    private suspend fun <T> fetch(path: String, read: (InputStream) -> T): T {
        var retries = 0
        while (true) {
            try {
                return request(path, read)
            } catch (failure: IOException) {
                currentCoroutineContext().ensureActive()
                if (failure is RegistryError || retries == 2) throw IOException("npm $path: " + failure.message, failure)
                delay(500L shl retries++)
            }
        }
    }

    private suspend fun <T> request(path: String, read: (InputStream) -> T): T =
        suspendCancellableCoroutine { continuation ->
            val request = Request.Builder()
                .url("https://registry.npmjs.org/$path")
                .header("Accept", "application/vnd.npm.install-v1+json")
                .build()
            val call = client.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        response.use {
                            if (it.code >= 500) throw IOException("npm HTTP " + it.code)
                            if (!it.isSuccessful) throw RegistryError(it.code)
                            read(it.body.byteStream())
                        }
                    }
                    continuation.resumeWith(result)
                }
            })
        }

    /** 返回发布版本的依赖与完整性信息，控制脚本只接收数据。 */
    suspend fun metadata(name: String): JsonObject {
        require(namePattern.matches(name))
        return fetch(name.replace("/", "%2f")) { stream ->
            val info = Json.parseToJsonElement(stream.bufferedReader().readText()).jsonObject
            val versions = buildJsonObject {
                for ((version, entry) in info.getValue("versions").jsonObject) {
                    val fields = entry.jsonObject
                    val digest = fields["dist"]?.jsonObject?.get("integrity") ?: continue
                    put(version, buildJsonObject {
                        put("version", version)
                        put("integrity", digest)
                        for (key in listOf("dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta")) {
                            fields[key]?.let { put(key, it) }
                        }
                    })
                }
            }
            buildJsonObject {
                put("versions", versions)
                put("tags", info.getValue("dist-tags"))
            }
        }
    }

    /** 使用 npm semver 解析版本范围。可传入 package-lock.json 的 packages，匹配时沿用锁定版本。 */
    suspend fun resolve(
        dependencies: Map<String, String>,
        locked: JsonObject = JsonObject(emptyMap()),
        installed: (suspend (String, String) -> JsonObject?)? = null,
    ): JsonObject {
        val input = buildJsonObject {
            put("dependencies", JsonObject(dependencies.mapValues { JsonPrimitive(it.value) }))
            put("locked", locked)
        }
        val options = SessionOptions(
            modules = NodeProject.load(app.assets, "node-tools"),
            functions = buildMap<String, HostFunction> {
                put("input") { input }
                put("metadata") { args -> metadata(args.single().jsonPrimitive.content) }
                if (installed != null) put("installed") { args ->
                    installed(args[0].jsonPrimitive.content, args[1].jsonPrimitive.content) ?: JsonNull
                }
            },
        )
        val output = JavaScriptRuntime.connect(app).use { runtime ->
            runtime.openSession(options).use { session ->
                session.execute("await require('./resolve.cjs').resolve(await host.input(), host.metadata, host.installed)")
            }
        }
        return Json.parseToJsonElement(output).jsonObject
    }

    /** 依赖写进新项目的 node_modules。目录已存在时不覆盖，失败或取消时清理本次临时目录。 */
    suspend fun install(
        project: File,
        plan: JsonObject,
        onProgress: (Int, Int) -> Unit = { _, _ -> },
    ) = withContext(Dispatchers.IO) {
        check(project.isDirectory || project.mkdirs())
        val target = File(project, "node_modules")
        check(!target.exists())
        val temporary = Files.createTempDirectory(project.canonicalFile.toPath(), "npm-").toFile()
        try {
            check(temporary.resolve("node_modules").mkdir())
            val slots = Semaphore(6)
            val reports = Any()
            var completed = 0
            coroutineScope {
                plan.map { (path, item) ->
                    async {
                        slots.withPermit {
                            val pkg = item.jsonObject
                            val name = pkg.getValue("name").jsonPrimitive.content
                            val version = pkg.getValue("version").jsonPrimitive.content
                            val integrity = pkg.getValue("integrity").jsonPrimitive.content
                            val destination = File(temporary, path).canonicalFile
                            require(destination.startsWith(temporary.resolve("node_modules"))) { "Invalid npm path: $path" }
                            require(path.endsWith("node_modules/$name")) { "Unexpected npm package: $name in $path" }
                            val archive = archive(name, version, integrity)
                            unpack(archive, destination)
                            val manifest = Json.parseToJsonElement(File(destination, "package.json").readText()).jsonObject
                            check(manifest["name"]?.jsonPrimitive?.content == name && manifest["version"]?.jsonPrimitive?.content == version)
                            synchronized(reports) { onProgress(++completed, plan.size) }
                        }
                    }
                }.awaitAll()
            }
            currentCoroutineContext().ensureActive()
            check(temporary.resolve("node_modules").renameTo(target))
        } finally {
            temporary.deleteRecursively()
        }
    }

    private suspend fun archive(name: String, version: String, integrity: String): File {
        require(namePattern.matches(name) && versionPattern.matches(version))
        val algorithm = when (integrity.substringBefore('-')) {
            "sha512" -> "SHA-512"
            "sha384" -> "SHA-384"
            "sha256" -> "SHA-256"
            else -> throw IOException("Unsupported npm integrity for $name")
        }
        val expected = Base64.decode(integrity.substringAfter('-'), Base64.DEFAULT)
        val cache = app.cacheDir.resolve("npm")
        check(cache.isDirectory || cache.mkdirs() || cache.isDirectory)
        val file = cache.resolve(Base64.encodeToString(expected, Base64.URL_SAFE or Base64.NO_WRAP) + ".tgz")
        val context = currentCoroutineContext()
        fun matches(source: InputStream, copy: File? = null): Boolean {
            val hash = MessageDigest.getInstance(algorithm)
            val stream = DigestInputStream(source, hash)
            val buffer = ByteArray(65536)
            val out = copy?.outputStream()
            out.use {
                while (true) {
                    context.ensureActive()
                    val length = stream.read(buffer)
                    if (length < 0) break
                    it?.write(buffer, 0, length)
                }
            }
            return MessageDigest.isEqual(expected, hash.digest())
        }
        if (file.isFile && file.inputStream().use { matches(it) }) return file
        val base = name.substringAfter('/')
        val path = "$name/-/$base-$version.tgz"
        fetch(path) { stream ->
            val part = File.createTempFile("download-", ".tgz", cache)
            try {
                if (!matches(stream, part)) throw IOException("npm integrity mismatch for $name@$version")
                check(part.renameTo(file))
            } finally {
                part.delete()
            }
        }
        return file
    }

    private suspend fun unpack(archive: File, directory: File) {
        val context = currentCoroutineContext()
        TarArchiveInputStream(GZIPInputStream(archive.inputStream().buffered())).use { tar ->
            while (true) {
                context.ensureActive()
                val entry = tar.nextEntry ?: break
                if (entry.isDirectory) continue
                require(entry.isFile && !entry.isLink && !entry.isSymbolicLink)
                val relative = entry.name.substringAfter('/', "")
                require(relative.isNotBlank() && !relative.startsWith('/') && ".." !in relative.split('/'))
                val file = directory.resolve(relative)
                val parent = checkNotNull(file.parentFile)
                check(parent.isDirectory || parent.mkdirs() || parent.isDirectory)
                file.outputStream().buffered().use { tar.copyTo(it) }
            }
        }
    }
}
