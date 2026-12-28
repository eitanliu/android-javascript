package android.jsruntime.compat

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.jsruntime.net.http.httpUpgradeModes
import android.jsruntime.net.http.runEventSourceLoopback
import android.jsruntime.net.http.runHttp2Limit
import android.jsruntime.net.http.runHttpLifecycle
import android.jsruntime.net.http.runHttpUpgradeLoopback
import android.jsruntime.net.http.runTlsFamily
import android.jsruntime.net.runDatagramReview
import android.jsruntime.net.runDnsReview
import android.jsruntime.net.tls.runTlsLoopback
import android.jsruntime.net.websocket.WebSocketAccess
import android.jsruntime.net.websocket.withWebSocketFixture
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket

// 拒绝端口只绑定不监听。两个地址由本例持有到脚本完成，避免空闲端口被其他服务占用。
private suspend fun withTcpPair(accepting: Boolean, block: suspend (Int) -> String) = Socket().use { ipv6 ->
    ipv6.bind(InetSocketAddress("::1", 0))
    val port = ipv6.localPort
    val ipv4 = InetAddress.getByName("127.0.0.1")
    if (accepting) {
        ServerSocket(port, 1, ipv4).use { block(port) }
    } else {
        Socket().use { refused ->
            refused.bind(InetSocketAddress(ipv4, port))
            block(port)
        }
    }
}

private suspend fun runTcpFamily(runtime: JavaScriptRuntime, source: String) = withTcpPair(true) { fallback ->
    withTcpPair(false) { rejected ->
        val endpoints = buildSet {
            for (port in listOf(fallback, rejected)) {
                for (host in listOf("localhost", "::1", "127.0.0.1")) {
                    add(SocketEndpoint(host, port, Transport.TCP))
                }
            }
        }
        val options = SessionOptions(socketAccess = SocketAccess(endpoints = endpoints))
        runtime.openSession(options).use { session ->
            session.execute("const familyFixturePorts = [$fallback, $rejected]\n$source")
        }
    }
}

/** 只有网络用例在这里获取独立回环服务。其他模式交给通用会话配置。 */
suspend fun CompatibilityCase.networkFixture(): JsonObject? =
    when (mode) {
        "tls-loopback" -> {
            withTimeout(timeoutMillis) { runTlsLoopback(runtime, test) }
        }
        "http2-limit-loopback" -> {
            check(id == "behavior/returned-secure-limit" && fixtures.isEmpty())
            withTimeout(timeoutMillis) { runHttp2Limit(runtime, test) }
        }
        "secure-limit-loopback" -> {
            check(id in setOf(
                "behavior/http-receivers-https", "behavior/http-receivers-tls",
            ) && fixtures.isEmpty())
            withTimeout(timeoutMillis) { runHttp2Limit(runtime, test) }
        }
        "tls-family-loopback" -> {
            check(id == "behavior/http-receivers-tls-attempts" && fixtures.isEmpty())
            withTimeout(timeoutMillis) { runTlsFamily(runtime, test) }
        }
        "dns-review-loopback" -> {
            withTimeout(timeoutMillis) { runDnsReview(runtime, test, directory) }
        }
        "dns-local-service" -> {
            check(id == "integration/dns-local-service")
            // 只授权系统 hosts 明确列出的回环地址，脚本没有文件、套接字连接或通用解析权限。
            val hosts = File("/system/etc/hosts")
            val localhost = Regex("""^\s*127\.0\.0\.1\s+localhost(?:\s|$)""")
            val mapped = hosts.canRead() && hosts.useLines { lines -> lines.any(localhost::containsMatchIn) }
            val access = if (mapped) SocketAccess(lookups = setOf("127.0.0.1")) else null
            val value = withTimeout(timeoutMillis) {
                runtime.openSession(SessionOptions(socketAccess = access)).use { session ->
                    session.execute("const serviceFixtureMapped = $mapped\n$source")
                }
            }
            Json.parseToJsonElement(value).jsonObject
        }
        "tcp-family-loopback" -> {
            check(id == "behavior/returned-tcp-family" && fixtures.isEmpty())
            val value = withTimeout(timeoutMillis) {
                runTcpFamily(runtime, source)
            }
            Json.parseToJsonElement(value).jsonObject
        }
        "dgram-review-loopback" -> {
            withTimeout(timeoutMillis) { runDatagramReview(runtime, test) }
        }
        "http-lifecycle-loopback" -> {
            withTimeout(timeoutMillis) { runHttpLifecycle(runtime, test) }
        }
        "event-source-loopback" -> {
            check(id == "integration/event-source-loopback" && fixtures.isEmpty())
            withTimeout(timeoutMillis) { runEventSourceLoopback(runtime, test) }
        }
        "http-upgrade-loopback" -> {
            val scenario = httpUpgradeModes.single { id == "integration/http-switch-$it" }
            val value = withTimeout(timeoutMillis) {
                runHttpUpgradeLoopback(runtime, scenario, source)
            }
            Json.parseToJsonElement(value).jsonObject
        }
        "websocket-loopback" -> {
            check(id in setOf(
                "behavior/websocket-loopback", "behavior/global-websocket-loopback",
            ))
            val value = withTimeout(timeoutMillis) {
                withWebSocketFixture { origin ->
                    val options = SessionOptions(webSocketAccess = WebSocketAccess(setOf(origin)))
                    runtime.openSession(options).use { session ->
                        session.execute("const webSocketFixtureOrigin = '$origin'\n$source")
                    }
                }
            }
            Json.parseToJsonElement(value).jsonObject
        }
        else -> null
    }
