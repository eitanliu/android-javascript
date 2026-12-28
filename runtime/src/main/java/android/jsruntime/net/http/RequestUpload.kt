package android.jsruntime.net.http

import android.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import okhttp3.RequestBody
import okio.BufferedSink
import java.io.IOException
import java.net.ProtocolException

/**
 * 当前会话的一次流式上传。无缓冲通道让脚本等待写入方接收下一块，结束和取消都会唤醒等待方。
 * 只有 OkHttp 写入线程会同步等待数据，消息端口和其他会话仍可调度。
 */
class RequestUpload(private val length: Long) : RequestBody() {
    private val parts = Channel<ByteArray>()

    override fun isOneShot() = true

    override fun contentType() = null

    override fun contentLength() = length

    suspend fun write(data: String?) {
        if (data == null) parts.close()
        else parts.send(Base64.decode(data, Base64.DEFAULT))
    }

    fun cancel() = parts.cancel()

    override fun writeTo(sink: BufferedSink) {
        var written = 0L
        sink.flush()
        try {
            runBlocking {
                for (bytes in parts) {
                    written += bytes.size
                    if (length >= 0 && written > length) throw ProtocolException("Content-Length mismatch")
                    sink.write(bytes).flush()
                }
            }
        } catch (error: CancellationException) {
            throw IOException("Upload cancelled", error)
        }
        if (length >= 0 && written != length) throw ProtocolException("Content-Length mismatch")
    }
}
