package android.jsruntime.net.http

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.Proxy
import java.util.concurrent.TimeUnit

class Http2TransportTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val size = 128 * 1024 + 17

    // 无参数时在两个独立系统会话间收发。传入端口后由 Node 校验请求并反向访问这里的监听端口。
    @Test
    fun cleartextExchange() = runBlocking(Dispatchers.IO) {
        val arguments = InstrumentationRegistry.getArguments()
        val peerPort = arguments.getString("http2PeerPort")?.toInt()
        val servicePort = arguments.getString("http2ServicePort")?.toInt()
        require((peerPort == null) == (servicePort == null)) { "Specify both HTTP/2 loopback ports" }
        withServer(servicePort ?: 0, if (peerPort == null) "android" else "node") { runtime, port ->
            runtime.exchange(peerPort ?: port, if (peerPort == null) "android" else "node")
        }
    }

    // 仅信任本轮的临时证书，双端检查系统 TLS 握手实际协商到 h2。
    @SdkSuppress(minSdkVersion = 29)
    @Test
    fun secureExchange() = runBlocking(Dispatchers.IO) {
        val (service, trust) = credentials()
        withServer(0, "android", service) { runtime, port ->
            runtime.exchange(port, "android", trust)
        }
    }

    // 同一个经过系统 TLS 认证的回环会话接收 ORIGIN，421 仅移除发出该请求时指定的来源。
    @SdkSuppress(minSdkVersion = 29)
    @Test
    fun secureOriginSetAndMisdirectedRequest() = runBlocking(Dispatchers.IO) {
        val (service, trust) = credentials()
        val script = context.assets.open("system-only/http2-origins.cjs").bufferedReader().use { it.readText() }
        val modules = mapOf("http2-origins.cjs" to script)
        val listen = SocketAccess(listeners = setOf(ListenEndpoint(0, tlsContext = service.sslContext())))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = modules, socketAccess = listen, timeoutMillis = 30000)).use { server ->
                val port = server.execute(
                    "globalThis.service = await require('./http2-origins.cjs').listen(); service.port",
                ).toInt()
                try {
                    val connect = SocketAccess(
                        endpoints = setOf(SocketEndpoint("127.0.0.1", port, Transport.TLS)),
                        tlsTrustManager = trust.trustManager,
                    )
                    runtime.openSession(SessionOptions(modules = modules, socketAccess = connect, timeoutMillis = 30000)).use { client ->
                        assertEquals("ok", client.execute("await require('./http2-origins.cjs').receive($port)"))
                    }
                    assertEquals("ok", server.execute("await service.result"))
                } finally {
                    server.execute("await service.close()")
                }
            }
        }
    }

    // 再用独立客户端核验服务端 HTTP/2 协商、双向流控和尾部字段，避免两端相同实现掩盖差异。
    @SdkSuppress(minSdkVersion = 29)
    @Test
    fun secureServerWithOkHttp() = runBlocking(Dispatchers.IO) {
        val (service, trust) = credentials()
        withServer(0, "okhttp", service) { _, port ->
            val client = OkHttpClient.Builder()
                .proxy(Proxy.NO_PROXY)
                .sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
                .callTimeout(30, TimeUnit.SECONDS)
                .build()
            try {
                val request = Request.Builder()
                    .url("https://127.0.0.1:$port/exchange?flow=1")
                    .header("x-h2-client", "okhttp")
                    .addHeader("x-h2-repeat", "first")
                    .addHeader("x-h2-repeat", "second")
                    .post(payload(7).toRequestBody())
                    .build()
                client.newCall(request).execute().use { response ->
                    assertEquals(Protocol.HTTP_2, response.protocol)
                    assertEquals(201, response.code)
                    assertEquals("android", response.header("x-h2-server"))
                    assertEquals(size.toString(), response.header("content-length"))
                    assertEquals("alpha, beta", response.headers.values("x-h2-parts").joinToString(", "))
                    assertArrayEquals(payload(131), response.body.bytes())
                    assertEquals(size.toString(), response.trailers()["x-h2-complete"])
                }
            } finally {
                client.connectionPool.evictAll()
                client.dispatcher.executorService.shutdown()
            }
        }
    }

    private fun payload(seed: Int) = ByteArray(size) { i -> (i * 31 + (i ushr 8) + seed).toByte() }

    private fun credentials(): Pair<HandshakeCertificates, HandshakeCertificates> {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        return service to trust
    }

    // 正文超过两倍初始流窗口，字节随偏移变化，截断、重排和重复写入都会导致断言失败。
    private val preamble = """
        const h2 = require('node:http2')
        const assert = require('node:assert/strict')
        const { once } = require('node:events')
        const size = $size
        function payload(seed) {
          const data = Buffer.alloc(size)
          for (let i = 0; i < size; i++) data[i] = i * 31 + (i >>> 8) + seed
          return data
        }
        function checkBytes(chunks, seed) {
          const data = Buffer.concat(chunks)
          assert.equal(data.length, size)
          assert.ok(data.equals(payload(seed)), 'HTTP/2 payload changed')
        }
    """.trimIndent()

    private suspend fun withServer(
        requestedPort: Int,
        clientName: String,
        service: HandshakeCertificates? = null,
        run: suspend (JavaScriptRuntime, Int) -> Unit,
    ) {
        val endpoint = ListenEndpoint(requestedPort, tlsContext = service?.sslContext())
        val access = SocketAccess(listeners = setOf(endpoint))
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(socketAccess = access, timeoutMillis = 30000)).use { session ->
                val port = session.execute(
                    """
                    $preamble
                    const secure = ${service != null}
                    const server = globalThis.h2Server = secure
                      ? h2.createSecureServer({ ALPNProtocols: ['h2'] })
                      : h2.createServer()
                    const result = Promise.withResolvers()
                    globalThis.h2Result = result.promise.catch(error => String(error.stack || error))
                    server.on('error', result.reject)
                    server.on('sessionError', result.reject)
                    server.on('stream', (stream, headers) => {
                      stream.on('error', result.reject)
                      async function respond() {
                        if (secure) assert.equal(stream.session.alpnProtocol, 'h2')
                        assert.equal(headers[':method'], 'POST')
                        assert.equal(headers[':scheme'], secure ? 'https' : 'http')
                        assert.equal(headers[':path'], '/exchange?flow=1')
                        assert.equal(headers['x-h2-client'], '$clientName')
                        assert.equal(headers['content-length'], String(size))
                        assert.equal(headers['x-h2-repeat'], 'first, second')
                        const chunks = []
                        stream.on('data', chunk => chunks.push(chunk))
                        await once(stream, 'end')
                        checkBytes(chunks, 7)
                        stream.respond({
                          ':status': 201, 'content-length': String(size), 'x-h2-server': 'android',
                          'x-h2-parts': ['alpha', 'beta'],
                        }, { waitForTrailers: true })
                        const ready = once(stream, 'wantTrailers')
                        const body = payload(131)
                        stream.write(body.subarray(0, 4093))
                        stream.end(body.subarray(4093))
                        await ready
                        stream.sendTrailers({ 'x-h2-complete': String(size) })
                        result.resolve('ok')
                      }
                      respond().catch(error => {
                        result.reject(error)
                        stream.destroy()
                      })
                    })
                    const listening = once(server, 'listening')
                    server.listen($requestedPort, '127.0.0.1')
                    await listening
                    server.address().port
                    """.trimIndent(),
                ).toInt()
                if (requestedPort != 0) assertEquals(requestedPort, port)
                run(runtime, port)
                assertEquals("ok", session.execute("await globalThis.h2Result"))
                assertEquals(
                    "closed",
                    session.execute(
                        """
                        await new Promise((resolve, reject) => {
                          h2Server.close(error => error ? reject(error) : resolve())
                        })
                        'closed'
                        """.trimIndent(),
                    ),
                )
            }
        }
    }

    private suspend fun JavaScriptRuntime.exchange(
        port: Int,
        serverName: String,
        trust: HandshakeCertificates? = null,
    ) {
        val transport = if (trust == null) Transport.TCP else Transport.TLS
        val access = SocketAccess(
            endpoints = setOf(SocketEndpoint("127.0.0.1", port, transport)),
            tlsTrustManager = trust?.trustManager,
        )
        openSession(SessionOptions(socketAccess = access, timeoutMillis = 30000)).use { session ->
            assertEquals(
                "ok",
                session.execute(
                    """
                    $preamble
                    const secure = ${trust != null}
                    const client = h2.connect((secure ? 'https' : 'http') + '://127.0.0.1:$port')
                    try {
                      await once(client, 'connect')
                      if (secure) assert.equal(client.alpnProtocol, 'h2')
                      const stream = client.request({
                        ':method': 'POST', ':path': '/exchange?flow=1',
                        'Content-Length': String(size), 'x-h2-client': 'android',
                        'x-h2-repeat': ['first', 'second'],
                      })
                      client.on('error', error => stream.destroy(error))
                      const events = []
                      const chunks = []
                      let response
                      let trailers
                      stream.on('response', headers => {
                        response = headers
                        events.push('response')
                        stream.on('data', chunk => {
                          if (!chunks.length) events.push('data')
                          chunks.push(chunk)
                        })
                      })
                      stream.on('trailers', headers => {
                        trailers = headers
                        events.push('trailers')
                      })
                      const end = once(stream, 'end')
                      const body = payload(7)
                      stream.write(body.subarray(0, 8191))
                      stream.end(body.subarray(8191))
                      await end
                      events.push('end')
                      assert.deepEqual(events, ['response', 'data', 'trailers', 'end'])
                      assert.equal(response[':status'], 201)
                      assert.equal(response['content-length'], String(size))
                      assert.equal(response['x-h2-server'], '$serverName')
                      assert.equal(response['x-h2-parts'], 'alpha, beta')
                      assert.equal(trailers['x-h2-complete'], String(size))
                      checkBytes(chunks, 131)
                    } finally {
                      client.destroy()
                    }
                    'ok'
                    """.trimIndent(),
                ),
            )
        }
    }
}
