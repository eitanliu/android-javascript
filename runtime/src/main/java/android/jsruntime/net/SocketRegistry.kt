package android.jsruntime.net

import java.io.Closeable
import java.net.Socket
import javax.net.ssl.SSLSocket

/** 每个会话独占连接编号。只在表锁内登记、替换或移除句柄，阻塞的连接和关闭操作在锁外执行。 */
class SocketRegistry {
    private val connections = mutableMapOf<Long, Closeable>()
    private var closed = false

    @Synchronized
    fun register(id: Long, connection: Closeable) {
        check(!closed && id !in connections) { "Socket unavailable" }
        connections[id] = connection
    }

    @Synchronized
    fun get(id: Long) = checkNotNull(connections[id]) { "Socket closed" }

    @Synchronized
    fun remove(id: Long) = connections.remove(id)

    @Synchronized
    fun removeForReset(id: Long): Closeable? {
        val target = connections[id]
        require(target is Socket || target is BoundTcp && target.isConnected) { "ERR_INVALID_HANDLE_TYPE" }
        return connections.remove(id)
    }

    /** 握手期间关闭的连接不能重新加入表。客户端会话记录和句柄必须一起发布。 */
    @Synchronized
    fun upgrade(id: Long, expected: Closeable, socket: SSLSocket, connected: () -> Unit = {}) {
        check(!closed && connections[id] === expected) { "Socket closed" }
        connected()
        connections[id] = socket
    }

    @Synchronized
    fun detachAll(): List<Closeable> {
        closed = true
        return connections.values.toList().also { connections.clear() }
    }
}
