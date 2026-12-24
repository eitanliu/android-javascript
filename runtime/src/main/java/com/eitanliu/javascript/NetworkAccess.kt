package com.eitanliu.javascript

import android.security.NetworkSecurityPolicy
import android.util.Base64
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonArray
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resumeWithException

/**
 * 目标和 HTTP(S) 代理分别授权，配置只包含来源。代理凭据由当前请求提供，HTTPS 目标仅在 CONNECT 时使用。
 * tlsTrustManager 和 proxyTlsContext 分别用于 HTTPS 目标与代理，默认各自使用系统证书。
 * 取消会关闭当前请求，不共享浏览器 Cookie。
 */
class NetworkAccess(
    origins: Set<String>,
    proxies: Set<String> = emptySet(),
    val tlsTrustManager: X509TrustManager? = null,
    private val proxyTlsContext: SSLContext? = null,
) {
    private val token = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")
    private val allowed = origins.map { value ->
        val url = value.toHttpUrl()
        require(url.encodedPath == "/" && url.query == null && url.fragment == null)
        origin(url)
    }.toSet()
    private val allowedProxies = proxies.map { value ->
        val url = value.toHttpUrl()
        require(url.encodedPath == "/" && url.query == null && url.fragment == null)
        origin(url)
    }.toSet()

    private fun origin(url: HttpUrl): Triple<String, String, Int> {
        require(url.username.isEmpty() && url.password.isEmpty())
        return Triple(url.scheme, url.host, url.port)
    }

    private val client = OkHttpClient.Builder()
        .apply {
            if (tlsTrustManager != null) {
                val context = SSLContext.getInstance("TLS")
                context.init(null, arrayOf(tlsTrustManager), null)
                sslSocketFactory(context.socketFactory, tlsTrustManager)
            }
        }
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(0, TimeUnit.MILLISECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    fun authorize(args: JsonArray): HttpUrl {
        val url = args[0].jsonPrimitive.content.toHttpUrl()
        if (origin(url) !in allowed) throw SecurityException("Network origin denied")
        val method = args[1].jsonPrimitive.content
        require(token.matches(method)) { "Invalid HTTP method" }
        for ((name, value) in args[2].jsonObject) {
            require(token.matches(name)) { "Invalid HTTP header" }
            when (name.lowercase()) {
                "host" -> {
                    val host = (url.scheme + "://" + value.jsonPrimitive.content).toHttpUrl()
                    require(origin(host) == origin(url) && host.encodedPath == "/" && host.query == null && host.fragment == null)
                }
                "content-length" -> require(value.jsonPrimitive.content.matches(Regex("[0-9]+")))
                "transfer-encoding" -> require(value.jsonPrimitive.content.equals("chunked", ignoreCase = true))
                "proxy-authorization" -> require(args.getOrNull(4) is JsonObject) { "No proxy configured" }
            }
        }
        return url
    }

    /** 每个脚本会话独立持有 TLS 客户端，关闭后清理空闲连接，不改动宿主证书或进程默认上下文。 */
    inner class Session : AutoCloseable {
        private val clients = HttpsClients(client)
        private val bodies = FetchBodies()

        suspend fun fetch(args: JsonArray) = submit(args, clients)

        suspend fun fetchStream(id: Long, args: JsonArray) = submit(args, clients, bodies, id)

        suspend fun read(id: Long) = bodies.read(id)

        fun cancel(id: Long) = bodies.cancel(id)

        override fun close() {
            bodies.close()
            clients.close()
        }
    }

    suspend fun fetch(args: JsonArray) = submit(args, null)

    private fun Headers.fields() = buildJsonArray {
        for ((name, value) in this@fields) {
            addJsonArray {
                add(name)
                add(value)
            }
        }
    }

    private suspend fun submit(
        args: JsonArray,
        clients: HttpsClients?,
        bodies: FetchBodies? = null,
        id: Long = 0,
    ): JsonElement {
        val url = authorize(args)
        val method = args[1].jsonPrimitive.content
        val request = Request.Builder().url(url)
        val headers = args[2].jsonObject
        for ((key, value) in headers) {
            if (key.equals("proxy-authorization", ignoreCase = true)) continue
            if (value is JsonArray) {
                for (item in value) request.addHeader(key, item.jsonPrimitive.content)
            } else request.header(key, value.jsonPrimitive.content)
        }
        val payload = Base64.decode(args[3].jsonPrimitive.content, Base64.DEFAULT)
        val chunked = "transfer-encoding" in headers
        headers["content-length"]?.let {
            require(!chunked && it.jsonPrimitive.long == payload.size.toLong()) { "Content-Length mismatch" }
        }
        val body = when {
            method in setOf("HEAD", "GET") -> {
                require(!chunked && payload.isEmpty()) { "GET and HEAD cannot include a body" }
                null
            }
            chunked -> object : RequestBody() {
                override fun contentType() = null
                override fun writeTo(sink: BufferedSink) {
                    sink.write(payload)
                }
            }
            else -> payload.toRequestBody()
        }
        val proxySettings = args.getOrNull(4) as? JsonObject
        val policy = args.getOrNull(5) as? JsonObject
        val source = if (url.isHttps && clients != null) {
            val agent = policy?.get("agent")?.jsonPrimitive?.long ?: 0L
            val limit = policy?.get("maxCachedSessions")?.jsonPrimitive?.int ?: 100
            clients.forAgent(agent, limit)
        } else client
        val builder = source.newBuilder()
        if (proxySettings != null) {
            val proxy = proxySettings.getValue("origin").jsonPrimitive.content.toHttpUrl()
            if (origin(proxy) !in allowedProxies) throw SecurityException("Network proxy denied")
            if (proxy.isHttps) {
                val factory = (proxyTlsContext ?: SSLContext.getDefault()).socketFactory
                builder.socketFactory(ProxyTlsSocketFactory(proxy.host, factory, client.hostnameVerifier))
            } else {
                check(NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(proxy.host)) { "Cleartext proxy denied" }
            }
            val address = InetSocketAddress.createUnresolved(proxy.host, proxy.port)
            builder.proxy(Proxy(Proxy.Type.HTTP, address))
            val credentials = headers["proxy-authorization"]?.jsonPrimitive?.contentOrNull
                ?: proxySettings["authorization"]?.jsonPrimitive?.contentOrNull
            if (credentials != null) {
                if (url.isHttps) {
                    builder.proxyAuthenticator { _, response ->
                        val tunnel = response.request
                        if (tunnel.method != "CONNECT" || tunnel.header("Proxy-Authorization") != null) null
                        else tunnel.newBuilder().header("Proxy-Authorization", credentials).build()
                    }
                } else request.header("Proxy-Authorization", credentials)
            }
        }
        if (url.isHttps) TlsPolicy(policy).configure(source, builder)
        val settings = args.getOrNull(6) as? JsonObject
        if (settings != null) {
            builder.protocols(listOf(Protocol.HTTP_1_1))
            if ("accept-encoding" !in headers) request.header("Accept-Encoding", "identity")
        }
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
            continuation.invokeOnCancellation {
                call.cancel()
                bodies?.cancel(id)
            }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        val empty = method == "HEAD" || response.code in setOf(204, 205, 304)
                        val result = buildJsonObject {
                            put("status", response.code)
                            put("statusText", response.message)
                            put("url", response.request.url.toString())
                            put("version", if (response.protocol == Protocol.HTTP_1_0) "1.0" else "1.1")
                            put("headers", response.headers.fields())
                            if (bodies == null) {
                                // Node HTTP 的完整响应仍要在读完正文后交付 trailers。
                                put("body", Base64.encodeToString(response.body.source().readByteArray(), Base64.NO_WRAP))
                                put("trailers", response.trailers().fields())
                            } else if (!empty) {
                                put("stream", id)
                            }
                        }
                        if (bodies != null && !empty) bodies.open(id, call, response)
                        else response.close()
                        result
                    }.onFailure { response.close() }
                    continuation.resumeWith(result)
                }
            })
        }
    }
}

/** 使用来源客户端的同一信任管理器。按 Agent 隔离缓存，关闭会话时释放空闲连接。 */
class HttpsClients(private val source: OkHttpClient) : AutoCloseable {
    private class Entry(val limit: Int, val client: OkHttpClient)
    private val agents = mutableMapOf<Long, Entry>()
    private var closed = false

    @Synchronized
    fun forAgent(id: Long, limit: Int): OkHttpClient {
        check(!closed) { "Session closed" }
        require(id >= 0 && limit >= 0) { "Invalid HTTPS session configuration" }
        val current = agents[id]
        if (current?.limit == limit) return current.client
        if (current != null) agents.remove(id)?.client?.connectionPool?.evictAll()
        val trust = checkNotNull(source.x509TrustManager)
        val context = SSLContext.getInstance("TLS")
        context.init(null, arrayOf(trust), null)
        // JSSE 的缓存大小 0 表示不限制，Node 的 0 表示不复用。后者每次都创建独立上下文。
        if (limit > 0) context.clientSessionContext.sessionCacheSize = limit
        val pool = if (limit == 0) ConnectionPool(0, 1, TimeUnit.SECONDS) else ConnectionPool()
        val client = source.newBuilder()
            .sslSocketFactory(context.socketFactory, trust)
            .connectionPool(pool)
            .build()
        if (limit > 0) agents[id] = Entry(limit, client)
        return client
    }

    @Synchronized
    override fun close() {
        closed = true
        for (entry in agents.values) entry.client.connectionPool.evictAll()
        agents.clear()
    }
}
