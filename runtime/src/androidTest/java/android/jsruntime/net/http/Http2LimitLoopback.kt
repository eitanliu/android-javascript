package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket

// 监听地址和端口来自下方固定初始化脚本。两个无参数回调只允许各执行一次，不接受脚本指定的目标。
suspend fun runHttp2Limit(runtime: JavaScriptRuntime, test: JsonObject): JsonObject {
    val factory = when (test.getValue("id").jsonPrimitive.content) {
        "behavior/returned-secure-limit" -> "require('node:http2').createSecureServer()"
        "behavior/http-receivers-https" -> "require('node:https').createServer()"
        "behavior/http-receivers-tls" -> "require('node:tls').createServer()"
        else -> error("Unknown secure server")
    }
    val http2 = test.getValue("id").jsonPrimitive.content == "behavior/returned-secure-limit"
    if (http2 && Build.VERSION.SDK_INT < 29) {
        return buildJsonObject {
            put("status", "skip")
            put("reason", "HTTP/2 requires system ALPN on Android API 29 or later")
        }
    }
    val host = "127.0.0.1"
    val cert = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
    val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
    val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
    val timeout = test.getValue("timeoutMs").jsonPrimitive.int
    val client = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .apply {
            if (!http2) protocols(listOf(Protocol.HTTP_1_1))
        }
        .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .followRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(timeout.toLong(), TimeUnit.MILLISECONDS)
        .build()
    val port = AtomicInteger()
    val step = AtomicInteger()
    val endpoint = ListenEndpoint(0, host, tlsContext = service.sslContext())
    val options = SessionOptions(
        socketAccess = SocketAccess(listeners = setOf(endpoint)),
        timeoutMillis = timeout.toLong(),
        functions = mapOf(
            "http2Drop" to { args ->
                check(args.isEmpty() && port.get() > 0 && step.compareAndSet(0, 1))
                withContext(Dispatchers.IO) {
                    Socket(Proxy.NO_PROXY).use { socket ->
                        socket.soTimeout = timeout
                        socket.connect(InetSocketAddress(host, port.get()), timeout)
                        check(socket.getInputStream().read() == -1)
                        JsonPrimitive(socket.localPort)
                    }
                }
            },
            "http2Get" to { args ->
                check(args.isEmpty() && step.compareAndSet(1, 2))
                withContext(Dispatchers.IO) {
                    val request = Request.Builder().url("https://$host:${port.get()}/limit").build()
                    client.newCall(request).execute().use { response ->
                        check(response.handshake != null)
                        if (http2) check(response.protocol == Protocol.HTTP_2)
                        else {
                            check(response.protocol == Protocol.HTTP_1_1)
                            check(response.header("Connection").equals("close", ignoreCase = true))
                        }
                        JsonPrimitive(response.code)
                    }
                }
            },
        ),
    )
    try {
        return runtime.openSession(options).use { session ->
            val bound = session.execute(
                """
                const server = $factory
                globalThis.secureLimitServer = server
                server.listen(0, '$host')
                await require('node:events').once(server, 'listening')
                return server.address().port
                """.trimIndent(),
            ).toInt()
            check(bound in 1..65535)
            port.set(bound)
            val record = Json.parseToJsonElement(session.execute(test.getValue("source").jsonPrimitive.content)).jsonObject
            if (record.getValue("status").jsonPrimitive.content == "pass") check(step.get() == 2)
            record
        }
    } finally {
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }
}

// 同端口的 IPv6 端点一直保持绑定且不监听。IPv4 端点仅使用当前的临时证书，保留 localhost 名称校验。
suspend fun runTlsFamily(runtime: JavaScriptRuntime, test: JsonObject): JsonObject = coroutineScope {
    val timeout = test.getValue("timeoutMs").jsonPrimitive.int
    val host = "localhost"
    val cert = HeldCertificate.Builder().addSubjectAlternativeName(host).build()
    val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
    val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
    Socket(Proxy.NO_PROXY).use { reserved ->
        reserved.bind(InetSocketAddress("::1", 0))
        val port = reserved.localPort
        val loopback = InetAddress.getByName("127.0.0.1")
        service.sslContext().serverSocketFactory.createServerSocket(port, 1, loopback).use { server ->
            server.soTimeout = timeout
            val routes = setOf(SocketEndpoint("::1", port, Transport.TLS), SocketEndpoint("127.0.0.1", port, Transport.TLS))
            val access = SocketAccess(
                endpoints = routes + SocketEndpoint(host, port, Transport.TLS),
                tlsServerNames = routes.associateWith { setOf(host) },
                tlsContext = trust.sslContext(),
                tlsTrustManager = trust.trustManager,
            )
            val options = SessionOptions(socketAccess = access, timeoutMillis = timeout.toLong())
            val peer = async(Dispatchers.IO) {
                (server.accept() as SSLSocket).use { socket ->
                    socket.soTimeout = timeout
                    socket.startHandshake()
                    socket.outputStream.write("ok".toByteArray())
                    socket.outputStream.flush()
                }
            }
            try {
                val source = test.getValue("source").jsonPrimitive.content
                val value = runtime.openSession(options).use { it.execute("const tlsFamilyPort = $port\n$source") }
                val record = Json.parseToJsonElement(value).jsonObject
                if (record.getValue("status").jsonPrimitive.content == "pass") peer.await()
                record
            } finally {
                peer.cancel()
                server.close()
            }
        }
    }
}
