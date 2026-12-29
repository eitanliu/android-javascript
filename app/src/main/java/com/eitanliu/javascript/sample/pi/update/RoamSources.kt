package com.eitanliu.javascript.sample.pi.update

import android.content.Context
import android.jsruntime.storage.NodeStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.security.MessageDigest
import kotlin.coroutines.resumeWithException

/** 只下载已发布的项目文件。缓存与网络响应都校验后再交给编译器，取消时关闭在途请求。 */
class RoamSources(context: Context) {
    private val cache = context.cacheDir.resolve("pi-sources")

    companion object {
        private const val BASE = "https://raw.githubusercontent.com/eitanliu/android-javascript"
        private const val COMMON = "eb78be30fd386d9e8288ce62b826a2c42232f57d"
        private const val ENTRIES = "1ff64590b168ba6b9081bafb11052865968cc559"
        private val client = OkHttpClient.Builder().followRedirects(false).build()
        private val hashes = mapOf(
            "package-lock.json" to "380b0da52d27bf87655105de02f5f1665228ddcdc31a66cb3784c8fc039ac9b4",
            "compile.mjs" to "85c8b6ae77794333256e90a42265731f7a68a539076e36822ca1749e081c916d",
            "android.mjs" to "067d673695ddc7b794d61f2debbf157120859ef1ddb86d1cf52dc6f9a336c1c5",
            "server.mjs" to "6c77d144ec11955cfc03e9d55f334d917c30f5180f4f110f59799b9d8d10e86a",
            "mcp-origins.mjs" to "43e880fa585e21a740435595b451ce0c559b4f4489717a92dfc0a4c04c37c668",
        )
    }

    suspend fun lock() = read("package-lock.json")

    suspend fun scripts() = coroutineScope {
        hashes.keys.filter { it.endsWith(".mjs") }
            .associateWith { async { read(it) } }
            .mapValues { it.value.await() }
    }

    private suspend fun read(name: String) = withContext(Dispatchers.IO) {
        val digest = hashes.getValue(name)
        val file = cache.resolve(digest)
        fun valid(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString() == digest
        val cached = NodeStorage.Disk.read(file)
        if (cached != null && valid(cached)) return@withContext cached.decodeToString()
        // 启动入口与 SQLite 实现配套，其余安装文件复用主分支的同一套编译流程。
        val revision = if (name == "android.mjs" || name == "server.mjs") ENTRIES else COMMON
        val bytes = download("$BASE/$revision/js/examples/pi-roam/$name")
        if (!valid(bytes)) throw IOException("Invalid digest for $name")
        ensureActive()
        NodeStorage.Disk.write(file, bytes)
        bytes.decodeToString()
    }

    private suspend fun download(url: String): ByteArray = suspendCancellableCoroutine { continuation ->
        val call = client.newCall(Request.Builder().url(url).build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                continuation.resumeWith(runCatching {
                    response.use {
                        if (!it.isSuccessful) throw IOException("GitHub HTTP ${it.code}")
                        it.body.bytes()
                    }
                })
            }
        })
    }
}
