package android.jsruntime.net.http

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonArray
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import java.net.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

fun Headers.httpFields() = buildJsonArray {
    for ((name, value) in this@httpFields) {
        addJsonArray {
            add(name)
            add(value)
        }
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
    proxyTlsContext: SSLContext? = null,
    retryDefaultTlsSite: Boolean = false,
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

    private val exchange = HttpExchange(client, proxyTlsContext, retryDefaultTlsSite, ::authorize) { proxy ->
        if (origin(proxy) !in allowedProxies) throw SecurityException("Network proxy denied")
    }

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

        suspend fun fetch(args: JsonArray) = exchange.submit(args, clients)

        suspend fun fetchStream(id: Long, args: JsonArray, sent: (() -> Unit)? = null): JsonElement {
            if (args[3] != JsonNull) return exchange.submit(args, clients, bodies, id, sent = sent)
            val length = args[2].jsonObject["content-length"]?.jsonPrimitive?.long ?: -1L
            val upload = RequestUpload(length)
            check(uploads.putIfAbsent(id, upload) == null)
            return try {
                exchange.submit(args, clients, bodies, id, upload)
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

    suspend fun fetch(args: JsonArray) = exchange.submit(args, null)
}
