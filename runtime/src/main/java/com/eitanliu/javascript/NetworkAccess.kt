package com.eitanliu.javascript

import android.security.NetworkSecurityPolicy
import android.util.Base64
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

/** 目标来源和可选 HTTP 代理地址分别授权。重定向不自动跟随，不共享浏览器 Cookie。 */
class NetworkAccess(origins: Set<String>, proxies: Set<String> = emptySet()) {
    private val allowed = origins.map { value ->
        val url = value.toHttpUrl()
        require(url.encodedPath == "/" && url.query == null && url.fragment == null)
        origin(url)
    }.toSet()
    private val allowedProxies = proxies.map { value ->
        val url = value.toHttpUrl()
        require(url.scheme == "http" && url.encodedPath == "/" && url.query == null && url.fragment == null)
        origin(url)
    }.toSet()

    private fun origin(url: HttpUrl): Triple<String, String, Int> {
        require(url.username.isEmpty() && url.password.isEmpty())
        return Triple(url.scheme, url.host, url.port)
    }

    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(30, TimeUnit.SECONDS)
        .build()

    fun authorize(args: JsonArray): HttpUrl {
        val url = args[0].jsonPrimitive.content.toHttpUrl()
        if (origin(url) !in allowed) throw SecurityException("Network origin denied")
        val method = args[1].jsonPrimitive.content
        require(method in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"))
        for (key in args[2].jsonObject.keys) {
            require(key.lowercase() !in setOf("host", "connection", "content-length", "transfer-encoding", "proxy-authorization"))
        }
        return url
    }

    suspend fun fetch(args: JsonArray): JsonElement {
        val url = authorize(args)
        val method = args[1].jsonPrimitive.content
        val request = Request.Builder().url(url)
        for ((key, value) in args[2].jsonObject) {
            request.header(key, value.jsonPrimitive.content)
        }
        val payload = Base64.decode(args[3].jsonPrimitive.content, Base64.DEFAULT)
        require(payload.size <= 1024 * 1024) { "Request body too large" }
        val body = if (method in setOf("HEAD", "GET")) null else payload.toRequestBody()
        val proxy = args.getOrNull(4)?.jsonPrimitive?.contentOrNull?.toHttpUrl()
        val builder = client.newBuilder()
        if (proxy != null) {
            if (origin(proxy) !in allowedProxies) throw SecurityException("Network proxy denied")
            check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(proxy.host)) { "Cleartext proxy denied" }
            val address = InetSocketAddress.createUnresolved(proxy.host, proxy.port)
            builder.proxy(Proxy(Proxy.Type.HTTP, address))
        }
        if (url.isHttps) TlsPolicy(args.getOrNull(5) as? JsonObject).configure(client, builder)
        val settings = args.getOrNull(6) as? JsonObject
        if (!settings.isNullOrEmpty()) {
            // 单次请求的套接字配置不能留给连接池中的下一个用户。
            builder.connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
            builder.addNetworkInterceptor { chain ->
                val socket = checkNotNull(chain.connection()).socket()
                settings["noDelay"]?.let { socket.tcpNoDelay = it.jsonPrimitive.boolean }
                settings["keepAlive"]?.let { socket.keepAlive = it.jsonPrimitive.boolean }
                chain.proceed(chain.request())
            }
        }
        val call = builder.build().newCall(request.method(method, body).build())
        return suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        response.use {
                            val source = it.body.source()
                            check(!source.request(1024L * 1024 + 1)) { "Response body too large" }
                            buildJsonObject {
                                put("status", it.code)
                                put("statusText", it.message)
                                put("url", it.request.url.toString())
                                putJsonObject("headers") {
                                    for (name in it.headers.names()) {
                                        if (!name.equals("set-cookie", ignoreCase = true)) {
                                            put(name.lowercase(), it.headers.values(name).joinToString(", "))
                                        }
                                    }
                                }
                                put("body", Base64.encodeToString(source.readByteArray(), Base64.NO_WRAP))
                            }
                        }
                    }
                    continuation.resumeWith(result)
                }
            })
        }
    }
}
