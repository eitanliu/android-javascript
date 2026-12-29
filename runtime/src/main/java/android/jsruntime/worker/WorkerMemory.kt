package android.jsruntime.worker

import android.util.Base64
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.min

/**
 * 一个根会话及其 Worker 共同持有的共享区。传递的是同一块宿主数据的本地镜像。
 * 普通写入在消息边界合并，可等待的原子调用在同一把锁下读改写，等待者挂起期间不占用锁。
 */
class WorkerMemory {
    // 同一棵 Worker 树共享锁。不同根会话即使使用相同的锁名也互不影响。
    val locks = WorkerLocks()

    private class Block(var bytes: ByteArray) {
        var references = 0
        var revision = 0L
        val waiters = mutableMapOf<Int, ArrayDeque<CompletableDeferred<Unit>>>()
    }

    private val blocks = mutableMapOf<String, Block>()
    private var revision = 0L

    private fun decode(value: JsonElement) = Base64.decode(value.jsonPrimitive.content, Base64.NO_WRAP)

    // 新传递的标识附带初始值。同一标识再次出现时，仅应用发送方从上个同步点起改写的区间。
    private fun apply(change: JsonArray, links: MutableSet<String>?): Block {
        val id = change[0].jsonPrimitive.content
        val size = change[1].jsonPrimitive.int
        val block = blocks.getOrPut(id) {
            check(links != null && change[2] != JsonNull) { "Unknown shared memory" }
            Block(decode(change[2]).also { require(it.size == size) })
        }
        if (links?.add(id) == true) block.references++
        if (size > block.bytes.size) block.bytes = block.bytes.copyOf(size)
        for (part in change[3].jsonArray) {
            val offset = part.jsonArray[0].jsonPrimitive.int
            val bytes = decode(part.jsonArray[1])
            require(offset >= 0 && bytes.size <= block.bytes.size - offset)
            bytes.copyInto(block.bytes, offset)
        }
        block.revision = ++revision
        return block
    }

    private fun state(id: String, block: Block) = buildJsonArray {
        add(JsonPrimitive(id))
        add(JsonPrimitive(block.revision))
        add(JsonPrimitive(Base64.encodeToString(block.bytes, Base64.NO_WRAP)))
    }

    @Synchronized
    fun deliver(data: JsonObject, links: MutableSet<String>): JsonObject {
        val changes = data["memory"]?.jsonArray ?: return data
        val states = changes.map { item ->
            val change = item.jsonArray
            state(change[0].jsonPrimitive.content, apply(change, links))
        }
        return JsonObject(data + ("memory" to JsonArray(states)))
    }

    @Synchronized
    fun finish(links: MutableSet<String>): JsonArray = buildJsonArray {
        for (id in links) {
            val block = blocks.getValue(id)
            add(state(id, block))
            if (--block.references == 0) blocks.remove(id)
        }
        links.clear()
    }

    suspend fun atomic(args: JsonArray): JsonObject {
        val change = args[0].jsonArray
        val id = change[0].jsonPrimitive.content
        val op = args[1].jsonPrimitive.content
        val offset = args[2].jsonPrimitive.int
        val width = args[3].jsonPrimitive.int
        val operand = args[4].jsonPrimitive.long
        val extra = args[5].jsonPrimitive.long
        val waiting = CompletableDeferred<Unit>()
        fun result(value: String, block: Block) = buildJsonObject {
            put("value", value)
            put("memory", state(id, block))
        }
        val block = synchronized(this) {
            val block = apply(change, null)
            val data = ByteBuffer.wrap(block.bytes).order(ByteOrder.LITTLE_ENDIAN)
            val old = when (width) {
                1 -> data.get(offset).toLong()
                2 -> data.getShort(offset).toLong()
                4 -> data.getInt(offset).toLong()
                8 -> data.getLong(offset)
                else -> error("Invalid atomic width")
            }
            when (op) {
                "wait", "waitAsync" -> {
                    if (old != operand) return result("not-equal", block)
                    if (extra == 0L) return result("timed-out", block)
                    block.waiters.getOrPut(offset) { ArrayDeque() }.addLast(waiting)
                }
                "notify" -> {
                    val queue = block.waiters[offset] ?: return result("0", block)
                    val count = min(operand, queue.size.toLong()).toInt()
                    repeat(count) { queue.removeFirst().complete(Unit) }
                    if (queue.isEmpty()) block.waiters.remove(offset)
                    return result(count.toString(), block)
                }
                else -> {
                    val next = when (op) {
                        "load" -> old
                        "exchange", "store" -> operand
                        "compareExchange" -> if (old == operand) extra else old
                        "add" -> old + operand
                        "sub" -> old - operand
                        "and" -> old and operand
                        "or" -> old or operand
                        "xor" -> old xor operand
                        else -> error("Invalid atomic operation")
                    }
                    when (width) {
                        1 -> data.put(offset, next.toByte())
                        2 -> data.putShort(offset, next.toShort())
                        4 -> data.putInt(offset, next.toInt())
                        8 -> data.putLong(offset, next)
                    }
                    return result(old.toString(), block)
                }
            }
            block
        }
        try {
            val notified = if (extra < 0) waiting.await() else withTimeoutOrNull(extra) { waiting.await() }
            return synchronized(this) { result(if (notified == null) "timed-out" else "ok", block) }
        } finally {
            synchronized(this) {
                val queue = block.waiters[offset]
                queue?.remove(waiting)
                if (queue?.isEmpty() == true) block.waiters.remove(offset)
            }
        }
    }
}
