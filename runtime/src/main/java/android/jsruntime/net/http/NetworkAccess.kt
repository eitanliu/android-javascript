package android.jsruntime.net.http

import android.jsruntime.net.tls.TlsPolicy
import android.security.NetworkSecurityPolicy
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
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
import okhttp3.EventListener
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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resumeWithException

fun Headers.httpFields() = buildJsonArray {
    for ((name, value) in this@httpFields) {
        addJsonArray {
            add(name)
            add(value)
        }
    }
}

/** 有订阅者时在请求发出后通知会话。无请求体时以请求头发送结束为准，不等待响应头。 */
open class RequestProgress(private val sent: (() -> Unit)?) : EventListener() {
    override fun requestHeadersEnd(call: Call, request: Request) {
        if (request.body == null) sent?.invoke()
    }

    override fun requestBodyEnd(call: Call, byteCount: Long) {
        sent?.invoke()
    }
}

/**
 * 目标和 HTTP(S) 代理分别授权，配置只包含来源。代理凭据由当前请求提供，HTTPS 目标仅在 CONNECT 时使用。
 * tlsTrustManager 和 proxyTlsContext 分别用于 HTTPS 目标与代理，默认各自使用系统证书。
 * retryDefaultTlsSite 仅供直连 fetch 按需开启。握手被对端中断且未发出 HTTP 请求头时，可改用默认站点重连一次。
 * 重连沿用原始目标和证书验证。经过代理、要求特定协商组或显式提供客户端身份时不切换站点。
 * 取消会关闭当前请求，不共享浏览器 Cookie。
 */
class NetworkAccess(
    origins: Set<String>,
    proxies: Set<String> = emptySet(),
    val tlsTrustManager: X509TrustManager? = null,
    private val proxyTlsContext: SSLContext? = null,
    private val retryDefaultTlsSite: Boolean = false,
) {
    private val token = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")
    private val allowed = normalized(origins)
    private val allowedProxies = normalized(proxies)

    @Volatile
    private var additional = emptySet<Triple<String, String, Int>>()

    /**
     * 由宿主整体替换一组额外 HTTP 来源，共用本对象的会话从下一次请求起生效。
     * 不修改初始授权或代理，不中断在途请求。任一来源无效时保留上一次完整授权。
     */
    fun updateOrigins(origins: Set<String>) {
        additional = normalized(origins)
    }

    private fun normalized(origins: Set<String>) = origins.map { value ->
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
        val destination = origin(url)
        if (destination !in allowed && destination !in additional) throw SecurityException("Network origin denied")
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
        private val uploads = ConcurrentHashMap<Long, RequestUpload>()

        suspend fun fetch(args: JsonArray) = submit(args, clients)

        suspend fun fetchStream(id: Long, args: JsonArray, sent: (() -> Unit)? = null): JsonElement {
            if (args[3] != JsonNull) return submit(args, clients, bodies, id, sent = sent)
            val length = args[2].jsonObject["content-length"]?.jsonPrimitive?.long ?: -1L
            val upload = RequestUpload(length)
            check(uploads.putIfAbsent(id, upload) == null)
            return try {
                submit(args, clients, bodies, id, upload)
            } finally {
                uploads.remove(id)?.cancel()
            }
        }

        suspend fun write(id: Long, data: String?) = checkNotNull(uploads[id]) { "Upload closed" }.write(data)

        suspend fun read(id: Long) = bodies.read(id)

        suspend fun readHttp(id: Long) = bodies.readHttp(id)

        fun cancel(id: Long) {
            uploads.remove(id)?.cancel()
            bodies.cancel(id)
        }

        override fun close() {
            uploads.values.forEach(RequestUpload::cancel)
            uploads.clear()
            bodies.close()
            clients.close()
        }
    }

    suspend fun fetch(args: JsonArray) = submit(args, null)

    private suspend fun submit(
        args: JsonArray,
        clients: HttpsClients?,
        bodies: FetchBodies? = null,
        id: Long = 0,
        upload: RequestUpload? = null,
        sent: (() -> Unit)? = null,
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
        val payload = if (upload == null) Base64.decode(args[3].jsonPrimitive.content, Base64.DEFAULT) else ByteArray(0)
        val chunked = "transfer-encoding" in headers
        headers["content-length"]?.let {
            require(!chunked && (upload != null || it.jsonPrimitive.long == payload.size.toLong())) { "Content-Length mismatch" }
        }
        val body = when {
            method in setOf("HEAD", "GET") -> {
                require(!chunked && upload == null && payload.isEmpty()) { "GET and HEAD cannot include a body" }
                null
            }
            upload != null -> upload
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
        val attempt = if (retryDefaultTlsSite && bodies != null && url.isHttps && proxySettings == null &&
            policy?.get("identity") == null && policy?.get("groups") == null
        ) DefaultSiteHandshake(sent) else null
        val prepared = request.method(method, body).build()
        if (sent != null) builder.eventListener(RequestProgress(sent))
        val transport = builder.build()
        val first = if (attempt == null) transport else transport.newBuilder().eventListener(attempt).build()
        val call = first.newCall(prepared)
        return try {
            execute(call, bodies, id)
        } catch (error: IOException) {
            currentCoroutineContext().ensureActive()
            if (call.isCanceled() || attempt?.canRetry(error) != true) throw error
            val fallback = transport.newBuilder()
                .sslSocketFactory(DefaultSiteSocketFactory(transport.sslSocketFactory), checkNotNull(transport.x509TrustManager))
                .build()
            execute(fallback.newCall(prepared), bodies, id)
        }
    }

    private suspend fun execute(call: Call, bodies: FetchBodies?, id: Long): JsonElement {
        val method = call.request().method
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
                            put("headers", response.headers.httpFields())
                            if (bodies == null) {
                                // 保留直接调用宿主 fetch 时的整包响应。
                                put("body", Base64.encodeToString(response.body.source().readByteArray(), Base64.NO_WRAP))
                                put("trailers", response.trailers().httpFields())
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

    override fun close() {
        val pools = synchronized(this) {
            closed = true
            agents.values.map { it.client.connectionPool }.also { agents.clear() }
        }
        // 立即撤销会话访问，空闲 TLS 连接的关闭通知可能写网络，交给 I/O 线程。
        for (pool in pools) Dispatchers.IO.asExecutor().execute(pool::evictAll)
    }
}
