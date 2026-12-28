package android.jsruntime.net.tls

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okio.Buffer
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.FilterInputStream
import java.io.FilterOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.SequenceInputStream
import java.net.Socket
import java.util.concurrent.atomic.AtomicLong

/** 系统 TLS 使用的底层连接。只观察记录头和公开握手字段，不修改数据或参与证书、密钥协商。 */
class TlsTransport(private val client: Boolean = true, private val log: (String) -> Unit) : Socket() {
    @Volatile
    var trace = false
    var group: Int? = null
        private set
    var ticket: ByteArray? = null
        private set
    private var sawServerHello = false
    private var sawFullHandshake = false
    private var sawCipherChange = false
    private var selectedPsk = false

    /** 在系统握手成功后查询。TLS 1.2 以简化握手为准，TLS 1.3 以 ServerHello 选中的 PSK 为准。 */
    fun resumed(protocol: String): Boolean? {
        if (!sawServerHello) return null
        return when (protocol) {
            "TLSv1.2" -> if (sawCipherChange) !sawFullHandshake else null
            "TLSv1.3" -> selectedPsk
            else -> null
        }
    }

    private val received = Records(inbound = true)
    private val sent = Records(inbound = false)
    private val handshakes = AtomicLong()
    val handshakeRecords: Long get() = handshakes.get()
    private var prefix: ByteArray? = null

    // 仅在服务端需要 SNI 或 ALPN 回调时预读 ClientHello。系统收到的记录与对端发来的字节完全相同。
    fun clientHello(): JsonObject {
        check(!client && prefix == null)
        val input = DataInputStream(super.getInputStream())
        val records = Buffer()
        val message = Buffer()
        var length = -1
        while (length < 0 || message.size < length) {
            val header = ByteArray(5).also(input::readFully)
            val size = header.unsignedShort(3)
            require(header[0].toInt() == 22 && size > 0) { "Expected ClientHello" }
            val payload = ByteArray(size).also(input::readFully)
            records.write(header).write(payload)
            message.write(payload)
            if (length < 0 && message.size >= 4) {
                val word = message.readInt()
                require(word ushr 24 == 1) { "Expected ClientHello" }
                length = word and 0xffffff
            }
        }
        prefix = records.readByteArray()
        val body = Buffer().write(message.readByteArray(length.toLong()))
        body.skip(34)
        body.skip(body.byteLength())
        body.skip(body.shortLength())
        body.skip(body.byteLength())
        val protocols = mutableListOf<JsonPrimitive>()
        var name: String? = null
        if (!body.exhausted()) {
            val extensions = Buffer().write(body.readByteArray(body.shortLength()))
            while (!extensions.exhausted()) {
                val type = extensions.shortLength()
                val bytes = extensions.shortLength()
                if (type != 0L && type != 16L) {
                    extensions.skip(bytes)
                    continue
                }
                val values = Buffer().write(extensions.readByteArray(bytes))
                require(values.shortLength() == values.size) { "Invalid TLS extension" }
                while (!values.exhausted()) {
                    if (type == 0L) {
                        val kind = values.readByte().toInt()
                        val value = values.readUtf8(values.shortLength())
                        if (kind == 0) name = value
                    } else {
                        protocols.add(JsonPrimitive(values.readUtf8(values.byteLength())))
                    }
                }
            }
        }
        return buildJsonObject {
            put("servername", name)
            put("protocols", JsonArray(protocols))
        }
    }

    private fun Buffer.byteLength() = readByte().toLong() and 255L
    private fun Buffer.shortLength() = readShort().toLong() and 65535L

    private val source by lazy {
        val network = super.getInputStream()
        val hello = prefix
        prefix = null
        if (hello == null) network else SequenceInputStream(ByteArrayInputStream(hello), network)
    }

    override fun getInputStream() = observeInput(source)

    fun observeInput(stream: InputStream): InputStream = object : FilterInputStream(stream) {
        override fun read(): Int = super.read().also { value ->
            if (value >= 0) received.observe(byteArrayOf(value.toByte()), 0, 1)
        }

        override fun read(data: ByteArray, offset: Int, size: Int) = super.read(data, offset, size).also { count ->
            if (count > 0) received.observe(data, offset, count)
        }
    }

    override fun getOutputStream(): OutputStream = object : FilterOutputStream(super.getOutputStream()) {
        override fun write(value: Int) {
            out.write(value)
            sent.observe(byteArrayOf(value.toByte()), 0, 1)
        }

        override fun write(data: ByteArray, offset: Int, size: Int) {
            out.write(data, offset, size)
            sent.observe(data, offset, size)
        }
    }

    private inner class Records(private val inbound: Boolean) {
        private val header = ByteArray(5)
        private var used = 0
        private var remaining = 0
        private var encrypted = false
        private val handshake = Buffer()

        @Synchronized
        fun observe(data: ByteArray, start: Int, size: Int) {
            var offset = start
            val end = start + size
            while (offset < end) {
                if (used < header.size) {
                    val count = minOf(header.size - used, end - offset)
                    data.copyInto(header, used, offset, offset + count)
                    offset += count
                    used += count
                    if (used < header.size) return
                    remaining = header.unsignedShort(3)
                    if (header[0].toInt() == 22) handshakes.incrementAndGet()
                    if (header[0].toInt() == 20) {
                        if (client == inbound) sawCipherChange = true
                        encrypted = true
                        handshake.clear()
                    }
                    if (trace) traceRecord()
                }
                val count = minOf(remaining, end - offset)
                if (client == inbound && !encrypted && header[0].toInt() == 22) {
                    handshake.write(data, offset, count)
                    consumeHandshake()
                }
                remaining -= count
                offset += count
                if (remaining == 0) used = 0
            }
        }

        private fun traceRecord() {
            val direction = if (inbound) "Received" else "Sent"
            val version = header.unsignedShort(1).toString(16)
            val type = header[0].toInt() and 255
            try {
                log("$direction Record, Version = 0x$version, Content Type = $type, Length = $remaining")
            } catch (_: Exception) {
                // 日志接收方不能改变系统握手结果。
            }
        }

        private fun consumeHandshake() {
            // 握手消息可以跨记录，也可在同一记录内连续出现。
            while (handshake.size >= 4) {
                val length = ((handshake[1].toInt() and 255) shl 16) or
                    ((handshake[2].toInt() and 255) shl 8) or (handshake[3].toInt() and 255)
                if (handshake.size < 4L + length) return
                val type = handshake.readInt() ushr 24
                if (type == 11 || type == 12 || type == 14) sawFullHandshake = true
                when (type) {
                    2 -> serverHello(handshake.readByteArray(length.toLong()))
                    12 -> {
                        val bytes = handshake.readByteArray(length.toLong())
                        // RFC 8422 的 named_curve 参数。
                        if (bytes.size >= 3 && bytes[0].toInt() == 3) group = bytes.unsignedShort(1)
                    }
                    4 -> {
                        val bytes = handshake.readByteArray(length.toLong())
                        // 仅 TLS 1.2 在切换加密状态之前传递 RFC 5077 票据。
                        if (client && bytes.size > 6 && bytes.unsignedShort(4) == bytes.size - 6) {
                            ticket = bytes.copyOfRange(6, bytes.size)
                        }
                    }
                    else -> handshake.skip(length.toLong())
                }
            }
        }
    }

    private fun serverHello(data: ByteArray) {
        // RFC 8446 的 ServerHello 在版本、随机数、会话编号、套件和压缩方式之后携带扩展。
        if (data.size < 38) return
        sawServerHello = true
        var offset = 38 + (data[34].toInt() and 255)
        if (offset + 2 > data.size) return
        val end = offset + 2 + data.unsignedShort(offset)
        if (end > data.size) return
        offset += 2
        while (offset + 4 <= end) {
            val type = data.unsignedShort(offset)
            val length = data.unsignedShort(offset + 2)
            offset += 4
            if (offset + length > end) return
            if (type == 51 && length >= 2) group = data.unsignedShort(offset)
            if (type == 41 && length == 2) selectedPsk = true
            offset += length
        }
    }

    private fun ByteArray.unsignedShort(offset: Int) =
        ((this[offset].toInt() and 255) shl 8) or (this[offset + 1].toInt() and 255)
}
