package android.jsruntime.net.http

import android.jsruntime.net.tls.TlsPolicy
import android.security.NetworkSecurityPolicy
import android.util.Base64
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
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
import okhttp3.EventListener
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
import kotlin.coroutines.resumeWithException

/** 有订阅者时在请求发出后通知会话。无请求体时以请求头发送结束为准，不等待响应头。 */
open class RequestProgress(private val sent: (() -> Unit)?) : EventListener() {
    override fun requestHeadersEnd(call: Call, request: Request) {
        if (request.body == null) sent?.invoke()
    }

    override fun requestBodyEnd(call: Call, byteCount: Long) {
        sent?.invoke()
    }
}

/** 每次请求分别授权目标与代理。收到响应头后把流交给当前会话，取消时同时释放请求和响应。 */
class HttpExchange(
    private val client: OkHttpClient,
    private val proxyTlsContext: SSLContext?,
    private val retryDefaultTlsSite: Boolean,
    private val authorize: (JsonArray) -> HttpUrl,
    private val authorizeProxy: (HttpUrl) -> Unit,
) {
    suspend fun submit(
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
        val body = requestBody(method, headers, args[3], upload)
        val proxySettings = args.getOrNull(4) as? JsonObject
        val policy = args.getOrNull(5) as? JsonObject
        val source = if (url.isHttps && clients != null) {
            val agent = policy?.get("agent")?.jsonPrimitive?.long ?: 0L
            val limit = policy?.get("maxCachedSessions")?.jsonPrimitive?.int ?: 100
            clients.forAgent(agent, limit)
        } else client
        val builder = source.newBuilder()
        if (proxySettings != null) {
            configureProxy(proxySettings, url, headers, builder, request)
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

    private fun requestBody(
        method: String,
        headers: JsonObject,
        data: JsonElement,
        upload: RequestUpload?,
    ): RequestBody? {
        val payload = if (upload == null) Base64.decode(data.jsonPrimitive.content, Base64.DEFAULT) else ByteArray(0)
        val chunked = "transfer-encoding" in headers
        headers["content-length"]?.let {
            require(!chunked && (upload != null || it.jsonPrimitive.long == payload.size.toLong())) { "Content-Length mismatch" }
        }
        return when {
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
    }

    private fun configureProxy(
        proxySettings: JsonObject,
        url: HttpUrl,
        headers: JsonObject,
        builder: OkHttpClient.Builder,
        request: Request.Builder,
    ) {
        val proxy = proxySettings.getValue("origin").jsonPrimitive.content.toHttpUrl()
        authorizeProxy(proxy)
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
