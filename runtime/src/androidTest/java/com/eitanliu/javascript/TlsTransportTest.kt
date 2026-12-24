package com.eitanliu.javascript

import android.net.ssl.SSLSockets
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import javax.net.ssl.SSLSocket

class TlsTransportTest {
    // 使用真实的系统套接字验证公开握手参数，日志中只能出现记录头，不能包含应用正文。
    @Test
    fun systemHandshakeMetadata() = runBlocking {
        val local = InetAddress.getByName("127.0.0.1")
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val service = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val client = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        val data = "private-payload".toByteArray()
        service.sslContext().serverSocketFactory.createServerSocket(0, 2, local).use { server ->
            server.soTimeout = 5000
            for (version in listOf("TLSv1.2", "TLSv1.3")) {
                if (version !in client.sslContext().supportedSSLParameters.protocols) continue
                val peer = async(Dispatchers.IO) {
                    (server.accept() as SSLSocket).use { socket ->
                        socket.soTimeout = 5000
                        if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(socket)) {
                            SSLSockets.setUseSessionTickets(socket, true)
                        }
                        socket.enabledProtocols = arrayOf(version)
                        socket.startHandshake()
                        assertEquals(version, socket.session.protocol)
                        socket.outputStream.write(data)
                    }
                }
                val trace = mutableListOf<String>()
                TlsTransport { trace.add(it) }.use { transport ->
                    transport.trace = true
                    transport.connect(InetSocketAddress(local, server.localPort))
                    val socket = client.sslSocketFactory().createSocket(transport, "127.0.0.1", server.localPort, true)
                    (socket as SSLSocket).use {
                        it.soTimeout = 5000
                        if (Build.VERSION.SDK_INT >= 29 && SSLSockets.isSupportedSocket(it)) {
                            SSLSockets.setUseSessionTickets(it, true)
                        }
                        it.sslParameters = it.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                        it.startHandshake()
                        val received = it.inputStream.readBytes()
                        assertTrue(data.contentEquals(received))
                        assertTrue("$version trace size ${trace.size}", trace.any { line -> line.startsWith("Received Record") })
                        assertTrue(trace.any { line -> line.startsWith("Sent Record") })
                        assertTrue(trace.none { line -> line.contains("private-payload") })
                        assertTrue("$version group ${transport.group}", transport.group != null)
                        if (version == "TLSv1.2") {
                            assertTrue("Missing TLS 1.2 ticket", transport.ticket?.isNotEmpty() == true)
                        }
                    }
                }
                peer.await()
            }
        }
    }
}
