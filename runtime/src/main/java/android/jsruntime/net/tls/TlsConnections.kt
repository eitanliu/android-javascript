package android.jsruntime.net.tls

import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.SocketListeners.IncomingTls
import android.jsruntime.net.SocketRegistry
import android.net.ssl.SSLSockets
import android.os.Build
import android.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.Closeable
import java.util.WeakHashMap
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket

/** 管理当前会话的 TLS 握手、协商结果和票据。握手成功后才能替换原句柄。 */
class TlsConnections(access: SocketAccess, private val connections: SocketRegistry) : AutoCloseable {
    private val policies = WeakHashMap<SSLSocket, TlsPolicy>()
    private val transports = WeakHashMap<SSLSocket, TlsTransport>()
    val sessions = TlsSessions(access)

    fun connect(
        id: Long,
        endpoint: SocketEndpoint,
        tlsHost: String,
        connection: TlsTransport,
        settings: JsonObject?,
    ): SSLSocket {
        val policy = TlsPolicy(settings)
        val client = sessions.select(endpoint, tlsHost, settings, policy)
        val tls = client.context.socketFactory.createSocket(connection, tlsHost, endpoint.port, true) as SSLSocket
        synchronized(transports) { transports[tls] = connection }
        configureTls(tls, policy)
        tls.sslParameters = tls.sslParameters.apply {
            endpointIdentificationAlgorithm = "HTTPS"
            if (tlsHost != endpoint.host) serverNames = listOf(SNIHostName(tlsHost))
        }
        tls.startHandshake()
        val resumed = connection.resumed(tls.session.protocol) == true
        val previous = client.previousGroup?.takeIf { resumed }
        policy.verifyGroup(connection, previous)
        policy.verify(tls.session)
        connections.upgrade(id, connection, tls) {
            sessions.connected(tls, client, connection.group ?: previous, resumed)
        }
        return tls
    }

    fun handshake(id: Long, accepted: IncomingTls, settings: JsonObject?): JsonElement {
        val peer = accepted.socket
        val policy = TlsPolicy(settings)
        val context = sessions.server(accepted.endpoint, settings, policy)
        val socket = context.socketFactory.createSocket(peer, peer.inetAddress.hostAddress, peer.port, true) as SSLSocket
        try {
            socket.useClientMode = false
            synchronized(transports) { transports[socket] = peer }
            configureTls(socket, policy)
            socket.startHandshake()
            policy.verifyGroup(peer)
            if (policy.requestCert) policy.verify(socket.session, client = true)
            connections.upgrade(id, accepted, socket)
            return details(socket)
        } catch (failure: Throwable) {
            socket.close()
            throw failure
        }
    }

    private fun configureTls(socket: SSLSocket, policy: TlsPolicy) {
        synchronized(transports) { transports[socket]?.trace = policy.trace }
        policy.configure(socket)
        policy.limitRenegotiation(socket)
        synchronized(policies) { policies[socket] = policy }
    }

    fun exportKeyingMaterial(connection: Closeable, args: JsonArray): JsonPrimitive {
        check(connection is SSLSocket && !connection.isClosed) { "ERR_TLS_INVALID_STATE" }
        if (Build.VERSION.SDK_INT < 31 || !SSLSockets.isSupportedSocket(connection)) error("ENOTSUP")
        val length = args[2].jsonPrimitive.int
        val label = args[3].jsonPrimitive.content
        val context = args[4].jsonPrimitive.contentOrNull?.let { Base64.decode(it, Base64.NO_WRAP) }
        require(length > 0) { "ERR_OUT_OF_RANGE" }
        require(label.all { it.code in 1..127 }) { "ERR_INVALID_ARG_VALUE" }
        val bytes = SSLSockets.exportKeyingMaterial(connection, label, context, length) ?: error("ERR_TLS_INVALID_STATE")
        return try {
            JsonPrimitive(Base64.encodeToString(bytes, Base64.NO_WRAP))
        } finally {
            bytes.fill(0)
        }
    }

    fun details(socket: SSLSocket) = buildJsonObject {
        val session = socket.session
        put("protocol", session.protocol)
        put("cipher", session.cipherSuite)
        if (socket.useClientMode) {
            val transport = synchronized(transports) { transports[socket] }
            transport?.group?.let { put("group", it) }
            transport?.ticket?.let { put("ticket", Base64.encodeToString(it, Base64.NO_WRAP)) }
        }
        if (Build.VERSION.SDK_INT >= 29) put("alpnProtocol", socket.applicationProtocol)
        val resumed = synchronized(transports) { transports[socket]?.resumed(session.protocol) }
        put("reused", resumed == true)
        sessions.session(socket)?.let { put("session", it) }
        if (session is ExtendedSSLSession) {
            val algorithms = runCatching {
                val local = session.localSupportedSignatureAlgorithms.toSet()
                session.peerSupportedSignatureAlgorithms.filter { it in local }.map { name ->
                    val pair = name.uppercase().split("WITH", limit = 2)
                    JsonPrimitive(if (pair.size == 2) pair[1] + "+" + pair[0] else name)
                }
            }.getOrDefault(emptyList())
            put("sharedSigalgs", JsonArray(algorithms))
            if (!socket.useClientMode) {
                val name = runCatching { session.requestedServerNames.filterIsInstance<SNIHostName>().firstOrNull() }.getOrNull()
                if (name != null) put("servername", name.asciiName)
            }
        }
        val chain = runCatching { session.peerCertificates }.getOrNull().orEmpty()
        chain.firstOrNull()?.let { put("certificate", Base64.encodeToString(it.encoded, Base64.NO_WRAP)) }
        if (chain.size > 1) {
            put("issuers", JsonArray(chain.drop(1).take(8).map { JsonPrimitive(Base64.encodeToString(it.encoded, Base64.NO_WRAP)) }))
        }
        session.localCertificates?.firstOrNull()?.let {
            put("localCertificate", Base64.encodeToString(it.encoded, Base64.NO_WRAP))
        }
    }

    fun renegotiate(socket: SSLSocket, requestClientCert: Boolean?): JsonObject {
        val policy = synchronized(policies) { checkNotNull(policies[socket]) }
        val transport = synchronized(transports) { checkNotNull(transports[socket]) }
        policy.renegotiate(socket, transport, requestClientCert)
        return details(socket)
    }

    fun trace(socket: SSLSocket, enabled: Boolean) {
        synchronized(transports) { checkNotNull(transports[socket]).trace = enabled }
    }

    fun disableRenegotiation(socket: SSLSocket) {
        synchronized(policies) { checkNotNull(policies[socket]).disableRenegotiation() }
    }

    override fun close() = sessions.close()
}
