package android.jsruntime.net.http

import java.io.BufferedReader
import java.net.InetAddress
import java.net.ServerSocket

/** 测试服务只绑定回环地址，读取完整请求头后再安排响应。 */
object HttpClientFixture {
    fun server(): ServerSocket =
        ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).apply {
            soTimeout = 5000
        }

    fun BufferedReader.headers(): Map<String, String> = buildMap {
        while (true) {
            val line = checkNotNull(readLine())
            if (line.isEmpty()) break
            put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
        }
    }
}
