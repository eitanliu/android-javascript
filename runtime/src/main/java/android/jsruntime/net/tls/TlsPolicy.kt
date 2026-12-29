package android.jsruntime.net.tls

import android.jsruntime.net.http.HttpsGroupSocketFactory
import android.net.ssl.SSLSockets
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.ConnectionSpec
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyStore
import java.security.Provider
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

val Provider.isAndroidConscrypt: Boolean
    get() = name == "AndroidOpenSSL" && javaClass.name == "com.android.org.conscrypt.OpenSSLProvider"

/**
 * 系统 Conscrypt 所用 BoringSSL 的 OpenSSL 兼容宏，按对应 Android 发行版的公开 base.h 取值。
 * 它不是提供程序的补丁版本。未核对的系统或其他 TLS 提供程序不推断数值。
 */
fun boringSslCompatibilityVersion(provider: Provider, sdk: Int): Int? {
    if (!provider.isAndroidConscrypt) return null
    return when (sdk) {
        26, 27 -> 0x100020af
        in 28..30 -> 0x1010007f
        in 31..37 -> 0x1010107f
        else -> null
    }
}

private fun X509Certificate.pem(): JsonPrimitive {
    val body = Base64.encodeToString(encoded, Base64.NO_WRAP).chunked(64).joinToString("\n")
    return JsonPrimitive("-----BEGIN CERTIFICATE-----\n$body\n-----END CERTIFICATE-----\n")
}

/** 仅使用宿主信任管理器公开的签发者，不读取其密钥或应用凭据存储。 */
fun trustedRoots(manager: X509TrustManager) = JsonArray(manager.acceptedIssuers.distinct().map { it.pem() })

// Android 预装的公开 CA 与单个会话的信任管理器分别列出。
val systemRoots: JsonArray by lazy {
    try {
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        val certificates = store.aliases().asSequence().filter { it.startsWith("system:") }.mapNotNull { alias ->
            val certificate = store.getCertificate(alias) as? X509Certificate ?: return@mapNotNull null
            certificate.pem()
        }
        JsonArray(certificates.toList())
    } catch (_: GeneralSecurityException) {
        JsonArray(emptyList())
    } catch (_: IOException) {
        JsonArray(emptyList())
    }
}

/** 脚本可为当前连接提供自己的身份。附加根证书校验不会取代宿主信任链和主机名校验。 */
class TlsPolicy(settings: JsonObject?) {
    private val groups = settings?.get("groups")?.jsonArray?.map { it.jsonPrimitive.int }
    private var identity = settings?.get("identity") as? JsonObject
    val trace = settings?.get("trace")?.jsonPrimitive?.boolean ?: false
    val requestCert = settings?.get("requestCert")?.jsonPrimitive?.boolean ?: false
    private val tickets = settings?.get("tickets")?.jsonPrimitive?.boolean ?: true
    private val protocols = listOf("TLSv1.2", "TLSv1.3").filter {
        it >= (settings?.get("min")?.jsonPrimitive?.content ?: "TLSv1.2") &&
            it <= (settings?.get("max")?.jsonPrimitive?.content ?: "TLSv1.3")
    }
    private val ciphers = settings?.get("ciphers")?.jsonArray?.map { it.jsonPrimitive.content }
    private val alpn = settings?.get("alpn")?.jsonArray?.map { entry ->
        val name = entry.jsonPrimitive.content
        require(name.length in 1..255 && name.all { it.code in 1..127 }) { "Invalid ALPN protocol" }
        name
    }?.also { names ->
        require(names.sumOf { it.length + 1 } <= 65535) { "Invalid ALPN list" }
    }
    private val authorities = settings?.get("ca")?.jsonArray
    private val limit = settings?.get("limit")?.jsonPrimitive?.int ?: 3
    private val window = (settings?.get("window")?.jsonPrimitive?.int ?: 600) * 1000L

    private fun select(enabled: Array<String>, requested: List<String>?): Array<String> {
        if (requested == null) return enabled
        val selected = enabled.filter { it in requested }
        check(selected.isNotEmpty()) { "No enabled TLS options matched" }
        return selected.toTypedArray()
    }

    /** 仅在内存中导入脚本提供的 PKCS#8 和证书链，不读取或修改宿主上下文中的私钥。 */
    fun withIdentity(base: SSLContext, manager: X509TrustManager?, server: Boolean): SSLContext {
        val data = identity ?: return base
        identity = null
        if ((!server || requestCert) && manager == null && base !== SSLContext.getDefault()) {
            error("Provide the original trust manager when using a custom TLS context with a script identity")
        }
        val certificates = CertificateFactory.getInstance("X.509")
        val chain = data.getValue("chain").jsonArray.map { entry ->
            val encoded = Base64.decode(entry.jsonPrimitive.content, Base64.DEFAULT)
            encoded.inputStream().use { certificates.generateCertificate(it) as X509Certificate }
        }.toTypedArray()
        val factory = KeyFactory.getInstance(chain.first().publicKey.algorithm)
        val bytes = Base64.decode(data.getValue("key").jsonPrimitive.content, Base64.DEFAULT)
        val key = try {
            factory.generatePrivate(PKCS8EncodedKeySpec(bytes))
        } finally {
            bytes.fill(0)
        }
        val store = KeyStore.getInstance(KeyStore.getDefaultType())
        store.load(null, null)
        val password = charArrayOf()
        store.setKeyEntry("identity", key, password, chain)
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
        keys.init(store, password)
        return SSLContext.getInstance("TLS").apply {
            init(keys.keyManagers, manager?.let { arrayOf(it) }, null)
        }
    }

    fun configure(socket: SSLSocket) {
        if (!socket.useClientMode && requestCert) socket.needClientAuth = true
        socket.enabledProtocols = select(socket.enabledProtocols, protocols)
        socket.enabledCipherSuites = select(socket.enabledCipherSuites, ciphers)
        if (groups != null && Build.VERSION.SDK_INT >= 37) {
            val names = groups.map { id ->
                when (id) {
                    23 -> "secp256r1"
                    24 -> "secp384r1"
                    25 -> "secp521r1"
                    29 -> "x25519"
                    30 -> "x448"
                    4587 -> "SecP256r1MLKEM768"
                    4588 -> "X25519MLKEM768"
                    4589 -> "SecP384r1MLKEM1024"
                    else -> error("ERR_CRYPTO_OPERATION_FAILED")
                }
            }
            socket.sslParameters = socket.sslParameters.apply { namedGroups = names.toTypedArray() }
        }
        if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(socket)) {
            SSLSockets.setUseSessionTickets(socket, tickets)
        }
        if (!alpn.isNullOrEmpty()) {
            if (Build.VERSION.SDK_INT < 29) error("ALPN requires Android API 29")
            socket.sslParameters = socket.sslParameters.apply {
                applicationProtocols = alpn.toTypedArray()
            }
        }
    }

    // 旧版接口没有优先级设置，新版提供程序也可能忽略请求。交付连接前以实际协商结果为准。
    fun verifyGroup(transport: TlsTransport, previous: Int? = null) {
        if (groups != null && (transport.group ?: previous) !in groups) throw IOException("ERR_TLS_NO_SUITABLE_GROUP")
    }

    @Volatile
    private var disabled = false

    fun disableRenegotiation() {
        disabled = true
    }

    fun renegotiate(socket: SSLSocket, transport: TlsTransport, requestClientCert: Boolean?) {
        check(!disabled) { "ERR_TLS_RENEGOTIATION_DISABLED" }
        check(socket.session.protocol == "TLSv1.2") { "ERR_SSL_WRONG_SSL_VERSION" }
        val previous = transport.handshakeRecords
        val original = socket.needClientAuth
        if (!socket.useClientMode && requestClientCert != null) socket.needClientAuth = requestClientCert
        try {
            socket.startHandshake()
            // 部分系统提供程序在已连接状态直接返回，只有真实握手记录才能证明发起过协商。
            check(transport.handshakeRecords > previous) { "ERR_TLS_RENEGOTIATION_UNSUPPORTED" }
            if (socket.useClientMode || socket.needClientAuth) verify(socket.session, client = !socket.useClientMode)
        } catch (failure: Throwable) {
            if (!socket.useClientMode) socket.needClientAuth = original
            throw failure
        }
    }

    fun limitRenegotiation(socket: SSLSocket) {
        val starts = ArrayDeque<Long>()
        var initial = true
        socket.addHandshakeCompletedListener {
            synchronized(starts) {
                if (initial) {
                    initial = false
                } else {
                    val now = SystemClock.elapsedRealtime()
                    while (starts.isNotEmpty() && now - starts.first() >= window) starts.removeFirst()
                    if (disabled || starts.size >= limit) {
                        try {
                            socket.close()
                        } catch (_: IOException) {
                            // 连接已进入关闭流程，不再接受后续握手。
                        }
                    } else {
                        starts.addLast(now)
                    }
                }
            }
        }
    }

    private val trust by lazy {
        val pem = checkNotNull(authorities)
        require(pem.isNotEmpty()) { "No usable certificate authorities" }
        val factory = CertificateFactory.getInstance("X.509")
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null) }
        for ((index, item) in pem.withIndex()) {
            val root = item.jsonPrimitive.content.byteInputStream().use { factory.generateCertificate(it) }
            store.setCertificateEntry("root-$index", root)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        managers.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    fun verify(session: SSLSession, client: Boolean = false) {
        if (authorities == null) return
        val chain = session.peerCertificates.map { it as X509Certificate }.toTypedArray()
        if (client) trust.checkClientTrusted(chain, chain.first().publicKey.algorithm)
        else trust.checkServerTrusted(chain, chain.first().publicKey.algorithm)
    }

    fun configure(client: OkHttpClient, builder: OkHttpClient.Builder) {
        if (identity != null || groups != null) {
            val manager = checkNotNull(client.x509TrustManager)
            val sockets = if (identity == null) client.sslSocketFactory
                else withIdentity(SSLContext.getDefault(), manager, server = false).socketFactory
            if (groups == null) builder.sslSocketFactory(sockets, manager)
            else {
                val factory = HttpsGroupSocketFactory(sockets, this)
                builder.sslSocketFactory(factory, manager)
                builder.addNetworkInterceptor { chain ->
                    factory.verify(checkNotNull(chain.connection()).socket())
                    chain.proceed(chain.request())
                }
            }
        }
        if (!alpn.isNullOrEmpty()) {
            require("http/1.1" in alpn && alpn.all { it == "h2" || it == "http/1.1" }) { "Expected HTTPS ALPN protocols" }
            builder.protocols(alpn.distinct().map { if (it == "h2") Protocol.HTTP_2 else Protocol.HTTP_1_1 })
        }
        val specs = client.connectionSpecs.filter { it.isTls }.map { base ->
            val spec = ConnectionSpec.Builder(base)
            val versions = base.tlsVersions?.map { it.javaName }?.filter { it in protocols } ?: protocols
            check(versions.isNotEmpty()) { "No enabled TLS protocols matched" }
            spec.tlsVersions(*versions.toTypedArray())
            if (ciphers != null) {
                val enabled = base.cipherSuites?.map { it.javaName }?.filter { it in ciphers } ?: ciphers
                check(enabled.isNotEmpty()) { "No enabled TLS ciphers matched" }
                spec.cipherSuites(*enabled.toTypedArray())
            }
            spec.build()
        }
        builder.connectionSpecs(specs)
        if (authorities != null) {
            builder.hostnameVerifier { host, session ->
                client.hostnameVerifier.verify(host, session) && runCatching { verify(session) }.isSuccess
            }
        }
    }
}
