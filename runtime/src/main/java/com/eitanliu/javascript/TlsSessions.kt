package com.eitanliu.javascript

import android.util.Base64
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.WeakHashMap
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket

/**
 * 每个脚本会话独立持有系统客户端缓存。脚本只接收不透明引用，不接收 TLS 密钥或跨进程的会话序列化数据。
 * 只有端点、服务名称和认证策略一致时才能使用旧上下文。握手失败或取消不发布新引用。
 */
class TlsSessions(private val access: SocketAccess) : AutoCloseable {
    class Client(
        val context: SSLContext,
        val scope: String,
        val requested: String?,
        val previousGroup: Int?,
        val knownIds: Set<String>,
    )

    private class Saved(val context: SSLContext, val scope: String, val group: Int?)
    private class Active(val saved: Saved, val knownIds: Set<String>, val token: String, val inherited: Boolean) {
        var read = false
        val tickets = mutableMapOf<String, String>()
    }

    private val random = SecureRandom()
    private val active = mutableMapOf<SSLSocket, Active>()
    private val saved = mutableMapOf<String, Saved>()
    private val serverIds = WeakHashMap<SSLSession, String>()
    private var closed = false

    private fun token() = Base64.encodeToString(ByteArray(32).also(random::nextBytes), Base64.NO_WRAP)

    private fun cachedIds(context: SSLContext, host: String, port: Int): Set<String> {
        val cache = context.clientSessionContext
        return cache.ids.asSequence().mapNotNull { id ->
            val session = cache.getSession(id) ?: return@mapNotNull null
            if (!session.peerHost.equals(host, ignoreCase = true) || session.peerPort != port) return@mapNotNull null
            Base64.encodeToString(id, Base64.NO_WRAP)
        }.toSet()
    }

    fun select(endpoint: SocketEndpoint, host: String, settings: JsonObject?, policy: TlsPolicy): Client {
        val template = settings.orEmpty().filterKeys { it != "session" && it != "trace" }
        // 摘要只用于在宿主内比较连接配置，避免在会话索引中保存明文证书私钥。
        val digest = MessageDigest.getInstance("SHA-256")
        val bytes = JsonObject(template).toString().toByteArray()
        val fingerprint = try {
            Base64.encodeToString(digest.digest(bytes), Base64.NO_WRAP)
        } finally {
            bytes.fill(0)
        }
        val scope = "${endpoint.host.lowercase()}:${endpoint.port}/${host.lowercase()}/$fingerprint"
        val ticket = settings?.get("session")?.jsonPrimitive?.contentOrNull
        val previous = synchronized(this) {
            check(!closed) { "Session closed" }
            ticket?.let { saved[it] }?.takeIf { it.scope == scope }
        }
        val context = when {
            previous != null -> previous.context
            settings?.get("identity") is JsonObject -> policy.withIdentity(access.tlsContext, access.tlsTrustManager, server = false)
            else -> access.newClientContext()
        }
        return Client(context, scope, ticket?.takeIf { previous != null }, previous?.group, cachedIds(context, host, endpoint.port))
    }

    @Synchronized
    fun connected(socket: SSLSocket, client: Client, group: Int?, resumed: Boolean) {
        check(!closed) { "Session closed" }
        val entry = Saved(client.context, client.scope, group)
        val inherited = client.requested?.takeIf { resumed }
        val name = inherited ?: token()
        active[socket] = Active(entry, client.knownIds, name, inherited != null)
        // TLS 1.3 完整握手时已有会话信息，但在真正收到票据前拿到的副本不能用于恢复。
        if (socket.session.protocol != "TLSv1.3" || inherited != null) saved[name] = entry
    }

    @Synchronized
    fun session(socket: SSLSocket): String? {
        if (closed) return null
        if (socket.useClientMode) return active[socket]?.token
        // 服务端引用只用于辨认当前连接，不可作为客户端恢复凭据。
        return serverIds.getOrPut(socket.session, ::token)
    }

    fun readCompleted(socket: SSLSocket): JsonArray? {
        val current = synchronized(this) { active[socket] } ?: return null
        if (socket.session.protocol != "TLSv1.3") return null
        return update(socket, current, true)
    }

    // TLS 1.3 票据在握手之后才由系统处理。只观察公开缓存中新出现的记录，不读取票据的加密内容。
    private fun update(socket: SSLSocket, current: Active, read: Boolean): JsonArray? {
        val session = socket.session
        val ids = cachedIds(current.saved.context, session.peerHost, session.peerPort)
        return synchronized(this) {
            if (closed || active[socket] !== current) return JsonArray(emptyList())
            val before = current.tickets.size
            for (id in ids) {
                if (id in current.knownIds || id in current.tickets) continue
                val name = token()
                current.tickets[id] = name
                saved[name] = current.saved
            }
            if (read) current.read = true
            if (read && current.tickets.size == before) return null
            if (!read && current.tickets.isEmpty() && !current.read && !socket.isClosed) return null
            JsonArray(current.tickets.values.map { JsonPrimitive(it) })
        }
    }

    suspend fun tickets(socket: SSLSocket): JsonArray {
        while (true) {
            val current = synchronized(this) { active[socket] } ?: return JsonArray(emptyList())
            update(socket, current, false)?.let { return it }
            delay(10)
        }
    }

    @Synchronized
    fun release(socket: SSLSocket, retained: Boolean) {
        val current = active.remove(socket) ?: return
        if (!retained) {
            if (!current.inherited) saved.remove(current.token)
            for (ticket in current.tickets.values) saved.remove(ticket)
        }
    }

    @Synchronized
    override fun close() {
        closed = true
        active.clear()
        saved.clear()
        serverIds.clear()
    }
}
