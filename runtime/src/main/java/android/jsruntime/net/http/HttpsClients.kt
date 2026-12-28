package android.jsruntime.net.http

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext

/** 使用来源客户端的同一信任管理器。按 Agent 隔离缓存，关闭会话时释放空闲连接。 */
class HttpsClients(private val source: OkHttpClient) : AutoCloseable {
    private class Entry(val limit: Int, val client: OkHttpClient)
    private val agents = mutableMapOf<Long, Entry>()
    private var closed = false

    @Synchronized
    fun forAgent(id: Long, limit: Int): OkHttpClient {
        check(!closed) { "Session closed" }
        require(id >= 0 && limit >= 0) { "Invalid HTTPS session configuration" }
        val current = agents[id]
        if (current?.limit == limit) return current.client
        if (current != null) agents.remove(id)?.client?.connectionPool?.evictAll()
        val trust = checkNotNull(source.x509TrustManager)
        val context = SSLContext.getInstance("TLS")
        context.init(null, arrayOf(trust), null)
        // JSSE 的缓存大小 0 表示不限制，Node 的 0 表示不复用。后者每次都创建独立上下文。
        if (limit > 0) context.clientSessionContext.sessionCacheSize = limit
        val pool = if (limit == 0) ConnectionPool(0, 1, TimeUnit.SECONDS) else ConnectionPool()
        val client = source.newBuilder()
            .sslSocketFactory(context.socketFactory, trust)
            .connectionPool(pool)
            .build()
        if (limit > 0) agents[id] = Entry(limit, client)
        return client
    }

    override fun close() {
        val pools = synchronized(this) {
            closed = true
            agents.values.map { it.client.connectionPool }.also { agents.clear() }
        }
        // 立即撤销会话访问，空闲 TLS 连接的关闭通知可能写网络，交给 I/O 线程。
        for (pool in pools) Dispatchers.IO.asExecutor().execute(pool::evictAll)
    }
}
