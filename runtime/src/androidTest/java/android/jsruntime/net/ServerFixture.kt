package android.jsruntime.net

import android.jsruntime.JavaScriptSession
import android.os.Build
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import javax.net.ssl.SSLSocket

/** 各用例独立创建回环监听器和证书，复用客户端握手与服务器启停步骤。 */
object ServerFixture {
    val local = InetAddress.getByName("127.0.0.1")

    fun credentials(vararg names: String): Pair<HandshakeCertificates, HandshakeCertificates> {
        val identity = HeldCertificate.Builder()
            .commonName("127.0.0.1")
            .addSubjectAlternativeName("127.0.0.1")
            .apply { names.forEach { addSubjectAlternativeName(it) } }
            .build()
        val server = HandshakeCertificates.Builder().heldCertificate(identity).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(identity.certificate).build()
        return server to client
    }

    fun connect(port: Int, client: HandshakeCertificates?, alpn: String? = null): Socket {
        val socket = Socket()
        socket.soTimeout = 5000
        socket.connect(InetSocketAddress(local, port), 3000)
        if (client == null) return socket
        val secure = client.sslSocketFactory().createSocket(socket, "127.0.0.1", port, true) as SSLSocket
        secure.sslParameters = secure.sslParameters.apply {
            endpointIdentificationAlgorithm = "HTTPS"
            if (Build.VERSION.SDK_INT >= 29 && alpn != null) applicationProtocols = arrayOf(alpn)
        }
        secure.startHandshake()
        return secure
    }

    suspend fun JavaScriptSession.startServer(name: String, handler: String): Int =
        execute(
            """
            const api = require('node:$name')
            const server = globalThis.server = api.createServer($handler)
            await new Promise((resolve, reject) => {
              server.once('error', reject)
              server.listen(0, '127.0.0.1', resolve)
            })
            server.address().port
            """.trimIndent(),
        ).toInt()

    suspend fun JavaScriptSession.stopServer() {
        assertEquals(
            """[false,null]""",
            execute(
                """
                await new Promise((resolve, reject) => {
                  server.close(error => error ? reject(error) : resolve())
                })
                ;[server.listening, server.address()]
                """.trimIndent(),
            ),
        )
    }
}
