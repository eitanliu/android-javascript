package android.jsruntime.worker

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.util.WeakHashMap

/**
 * 一个根会话树共用锁表。请求按同名队列顺序授予，连续的共享请求可以同时持有锁。
 * 所有权取自宿主会话对象，展示用的 clientId 不能用于释放其他会话的锁。
 * 仅在修改队列时持有监视器，等待授予和抢占期间挂起协程。关闭会话同时撤回排队请求和已授予的锁。
 */
class WorkerLocks {
    private class Entry(val owner: Any, val id: Long, args: JsonArray) {
        val name = args[3].jsonPrimitive.content
        val mode = args[4].jsonPrimitive.content
        val clientId = args[7].jsonPrimitive.content
        val granted = CompletableDeferred<Boolean>()
        val stolen = CompletableDeferred<Boolean>()

        fun snapshot() = buildJsonObject {
            put("name", name)
            put("mode", mode)
            put("clientId", clientId)
        }
    }

    private val held = mutableListOf<Entry>()
    private val pending = mutableListOf<Entry>()
    private val closed = WeakHashMap<Any, Boolean>()

    private fun compatible(entry: Entry) = held.none {
        it.name == entry.name && (it.mode == "exclusive" || entry.mode == "exclusive")
    }

    private fun grant(name: String) {
        while (true) {
            val first = pending.firstOrNull { it.name == name } ?: break
            if (!compatible(first)) break
            pending.remove(first)
            held.add(first)
            first.granted.complete(true)
        }
    }

    private fun release(entry: Entry, stolen: Boolean = false) {
        if (held.remove(entry)) entry.stolen.complete(stolen)
        if (pending.remove(entry)) entry.granted.complete(false)
    }

    @Synchronized
    fun close(owner: Any) {
        closed[owner] = true
        val owned = (held + pending).filter { it.owner === owner }
        for (entry in owned) release(entry)
        owned.map { it.name }.distinct().forEach(::grant)
    }

    suspend fun perform(owner: Any, args: JsonArray): JsonElement {
        val waiting = synchronized(this) {
            if (closed.containsKey(owner)) throw CancellationException("Worker closed")
            val action = args[1].jsonPrimitive.content
            if (action == "query") {
                // Node 在不同线程之间协调授予，但查询快照仅列出发起查询的线程所持有和等待的锁。
                return buildJsonObject {
                    put("held", JsonArray(held.filter { it.owner === owner }.map { it.snapshot() }))
                    put("pending", JsonArray(pending.filter { it.owner === owner }.map { it.snapshot() }))
                }
            }
            val id = args[2].jsonPrimitive.long
            val existing = (held + pending).firstOrNull { it.owner === owner && it.id == id }
            when (action) {
                "request" -> {
                    check(existing == null)
                    val entry = Entry(owner, id, args)
                    val immediate = args[5].jsonPrimitive.boolean
                    val steal = args[6].jsonPrimitive.boolean
                    if (steal) {
                        for (other in held.filter { it.name == entry.name }) release(other, true)
                        pending.add(0, entry)
                    } else {
                        if (immediate && (!compatible(entry) || pending.any { it.name == entry.name })) {
                            return JsonPrimitive(false)
                        }
                        pending.add(entry)
                    }
                    grant(entry.name)
                    entry.granted
                }
                "watch" -> existing?.stolen ?: return JsonPrimitive(true)
                "release" -> {
                    if (existing != null) {
                        release(existing)
                        grant(existing.name)
                    }
                    return JsonNull
                }
                else -> error("Unknown lock operation")
            }
        }
        return JsonPrimitive(waiting.await())
    }
}
