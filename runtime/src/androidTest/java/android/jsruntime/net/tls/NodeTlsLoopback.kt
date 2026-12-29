package android.jsruntime.net.tls

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.net.ssl.SSLSockets
import android.os.Build
import androidx.annotation.RequiresApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.supervisorScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import java.io.DataInputStream
import java.net.InetAddress
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLSocket

// 每例单独生成证书，脚本只得到本次回环 TLS 端点。平台缺少导出接口时保留跳过状态。
suspend fun runTlsLoopback(runtime: JavaScriptRuntime, test: JsonObject): JsonObject {
    val version = when (test.getValue("id").jsonPrimitive.content) {
        "integration/tls-finished-12", "integration/review-tls-connect" -> return runFinishedLoopback(runtime, test, "TLSv1.2")
        "integration/tls-finished-13" -> return runFinishedLoopback(runtime, test, "TLSv1.3")
        "integration/tls-agent-export-12" -> "TLSv1.2"
        "integration/tls-agent-export-13" -> "TLSv1.3"
        else -> error("Unknown TLS loopback case")
    }
    if (Build.VERSION.SDK_INT < 31) {
        return buildJsonObject {
            put("status", "skip")
            put("reason", "SSLSockets.exportKeyingMaterial requires Android API 31")
            put("stdout", "")
            put("stderr", "")
            put("exitCode", 0)
        }
    }
    val host = "127.0.0.1"
    val cert = HeldCertificate.Builder().commonName("loopback").addSubjectAlternativeName(host).build()
    val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
    val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
    val local = InetAddress.getByName(host)
    val timeout = test.getValue("timeoutMs").jsonPrimitive.int
    return service.sslContext().serverSocketFactory.createServerSocket(0, 1, local).use { server ->
        server.soTimeout = timeout
        val port = server.localPort
        val options = SessionOptions(
            functions = mapOf("tlsTestPort" to { JsonPrimitive(port) }),
            socketAccess = SocketAccess(
                endpoints = setOf(SocketEndpoint(host, port, Transport.TLS)),
                tlsContext = client.sslContext(),
                tlsTrustManager = client.trustManager,
            ),
        )
        supervisorScope {
            val connected = AtomicReference<SSLSocket?>()
            val peer = async(Dispatchers.IO) {
                (server.accept() as SSLSocket).use { socket ->
                    connected.set(socket)
                    ensureActive()
                    socket.soTimeout = timeout
                    socket.confirmExport(version)
                }
            }
            try {
                val value = runtime.openSession(options).use { it.execute(test.getValue("source").jsonPrimitive.content) }
                val result = Json.parseToJsonElement(value).jsonObject
                if (result["status"] == JsonPrimitive("pass")) {
                    check(peer.await()) { "TLS exporter mismatch" }
                }
                result
            } finally {
                peer.cancel()
                server.close()
                connected.get()?.close()
            }
        }
    }
}

// 两个脚本会话各自持有真实的系统 TLS 套接字。服务端只提供状态，客户端只获准连接本次回环端口。
private suspend fun runFinishedLoopback(runtime: JavaScriptRuntime, test: JsonObject, version: String): JsonObject {
    val host = "127.0.0.1"
    val cert = HeldCertificate.Builder().commonName("loopback").addSubjectAlternativeName(host).build()
    val service = HandshakeCertificates.Builder().heldCertificate(cert).build().sslContext()
    val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
    if (version !in service.supportedSSLParameters.protocols) {
        return buildJsonObject {
            put("status", "skip")
            put("reason", "System TLS provider does not support $version")
            put("stdout", "")
            put("stderr", "")
            put("exitCode", 0)
        }
    }
    val endpoint = ListenEndpoint(0, host, tlsContext = service)
    val serverOptions = SessionOptions(socketAccess = SocketAccess(listeners = setOf(endpoint)))
    return runtime.openSession(serverOptions).use { server ->
        val port = server.execute(
            """
            const { once } = require('node:events')
            const server = require('node:tls').createServer({
              pauseOnConnect: true, minVersion: '$version', maxVersion: '$version',
            })
            server.listen(0, '$host')
            await once(server, 'listening')
            globalThis.accepted = once(server, 'secureConnection')
            return server.address().port
            """.trimIndent(),
        ).toInt()
        val options = SessionOptions(
            functions = mapOf(
                "tlsFinishedPort" to { JsonPrimitive(port) },
                "tlsFinishedState" to {
                    val result = server.execute(
                        """
                        const [peer] = await globalThis.accepted
                        if (peer.getProtocol() !== '$version') throw Error('Unexpected TLS version')
                        return ['getFinished', 'getPeerFinished'].map(name => {
                          try {
                            peer[name]()
                            throw Error('Expected the platform limitation')
                          } catch (error) {
                            if (error.code !== 'ENOTSUP') throw error
                            return error.code
                          }
                        })
                        """.trimIndent(),
                    )
                    Json.parseToJsonElement(result)
                },
            ),
            socketAccess = SocketAccess(
                endpoints = setOf(SocketEndpoint(host, port, Transport.TLS)),
                tlsContext = trust.sslContext(),
                tlsTrustManager = trust.trustManager,
            ),
        )
        val report = runtime.openSession(options).use { it.execute(test.getValue("source").jsonPrimitive.content) }
        Json.parseToJsonElement(report).jsonObject
    }
}

// 同一握手下分别验证无上下文、空上下文和指定字节视图，导出值与摘要均不进入返回记录。
@RequiresApi(31)
private fun SSLSocket.confirmExport(version: String): Boolean {
    enabledProtocols = arrayOf(version)
    sslParameters = sslParameters.apply { applicationProtocols = arrayOf("runtime-test") }
    startHandshake()
    check(session.protocol == version && applicationProtocol == "runtime-test")
    val label = "EXPORTER-android-runtime-test"
    val hash = MessageDigest.getInstance("SHA-256")
    hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(this, label, null, 16)))
    hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(this, label, byteArrayOf(), 24)))
    hash.update(checkNotNull(SSLSockets.exportKeyingMaterial(this, label, byteArrayOf(3, 5, 7), 32)))
    val received = ByteArray(hash.digestLength)
    DataInputStream(inputStream).readFully(received)
    val match = MessageDigest.isEqual(hash.digest(), received)
    outputStream.write(if (match) 1 else 0)
    outputStream.flush()
    return match
}
