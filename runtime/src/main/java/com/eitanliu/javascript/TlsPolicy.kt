package com.eitanliu.javascript

import android.os.Build
import android.os.SystemClock
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.ConnectionSpec
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

// 只读取 Android 预装的公开 CA，不枚举用户证书内容或应用私有密钥。
val systemRoots: JsonArray by lazy {
    try {
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        val certificates = store.aliases().asSequence().filter { it.startsWith("system:") }.mapNotNull { alias ->
            val certificate = store.getCertificate(alias) as? X509Certificate ?: return@mapNotNull null
            val body = Base64.encodeToString(certificate.encoded, Base64.NO_WRAP).chunked(64).joinToString("\n")
            JsonPrimitive("-----BEGIN CERTIFICATE-----\n$body\n-----END CERTIFICATE-----\n")
        }
        JsonArray(certificates.toList())
    } catch (_: GeneralSecurityException) {
        JsonArray(emptyList())
    } catch (_: IOException) {
        JsonArray(emptyList())
    }
}

/** 脚本只能缩小宿主启用的协议、套件与证书集合。附加根证书校验不会取代宿主信任链和主机名校验。 */
class TlsPolicy(settings: JsonObject?) {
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
    private val limit = (settings?.get("limit")?.jsonPrimitive?.int ?: 3).coerceIn(0, 3)
    private val window = (settings?.get("window")?.jsonPrimitive?.int ?: 600).coerceIn(600, 86400) * 1000L

    private fun select(enabled: Array<String>, requested: List<String>?): Array<String> {
        if (requested == null) return enabled
        val selected = enabled.filter { it in requested }
        check(selected.isNotEmpty()) { "No enabled TLS options matched" }
        return selected.toTypedArray()
    }

    fun configure(socket: SSLSocket) {
        socket.enabledProtocols = select(socket.enabledProtocols, protocols)
        socket.enabledCipherSuites = select(socket.enabledCipherSuites, ciphers)
        if (!alpn.isNullOrEmpty()) {
            if (Build.VERSION.SDK_INT < 29) error("ALPN requires Android API 29")
            socket.sslParameters = socket.sslParameters.apply {
                applicationProtocols = alpn.toTypedArray()
            }
        }
    }

    @Volatile
    private var disabled = false

    fun disableRenegotiation() {
        disabled = true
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
        require(pem.size in 1..256) { "No usable certificate authorities" }
        val factory = CertificateFactory.getInstance("X.509")
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null) }
        for ((index, item) in pem.withIndex()) {
            val root = item.jsonPrimitive.content.byteInputStream().use { factory.generateCertificate(it) }
            store.setCertificateEntry("root-$index", root)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        managers.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    fun verify(session: SSLSession) {
        if (authorities == null) return
        val chain = session.peerCertificates.map { it as X509Certificate }.toTypedArray()
        trust.checkServerTrusted(chain, chain.first().publicKey.algorithm)
    }

    fun configure(client: OkHttpClient, builder: OkHttpClient.Builder) {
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
