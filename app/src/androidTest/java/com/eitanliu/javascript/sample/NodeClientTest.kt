package com.eitanliu.javascript.sample

import android.app.Instrumentation
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NetworkAccess
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.piImporter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket

class NodeClientTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext

    // 默认使用回环服务。显式选择实时测试后通过调试管道获取地址和密钥，不载入示例 npm 包。
    @Test
    fun compareNodeClients() = runBlocking {
        if (InstrumentationRegistry.getArguments().getString("live") == "true") {
            val read = checkNotNull(piImporter)
            val connection = withTimeout(60000) { read(context) }
            checkClients(connection)
        } else {
            ServerSocket(0, 2, InetAddress.getByName("127.0.0.1")).use { server ->
                server.soTimeout = 10000
                val peer = async(Dispatchers.IO) {
                    repeat(2) {
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader()
                            assertEquals("GET /v1/models HTTP/1.1", input.readLine())
                            val headers = generateSequence(input::readLine).takeWhile { it.isNotEmpty() }.toList()
                            assertTrue(headers.any { it.equals("Authorization: Bearer local-fixture", true) })
                            val body = """{"data":[{"id":"first"},{"id":"second"}]}"""
                            val head = "HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n"
                            socket.getOutputStream().write((head + body).toByteArray())
                        }
                    }
                }
                checkClients(PiConnection("http://127.0.0.1:${server.localPort}/v1", "local-fixture"))
                peer.await()
            }
        }
    }

    private suspend fun checkClients(connection: PiConnection) {
        val script = instrumentation.context.assets.open("node-client.cjs").bufferedReader().use { it.readText() }
        val options = SessionOptions(
            modules = mapOf("client.cjs" to script),
            networkAccess = NetworkAccess(setOf(checkNotNull(connection.origin())), retryDefaultTlsSite = true),
            functions = mapOf("settings" to {
                buildJsonObject {
                    put("baseUrl", connection.baseUrl)
                    put("apiKey", connection.apiKey)
                }
            }),
            timeoutMillis = 30000,
        )
        val result = JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                session.execute("require('./client.cjs')(await host.settings())")
            }
        }
        val record = Json.parseToJsonElement(result).jsonObject
        assertEquals("[200,200]", record.getValue("status").toString())
        assertEquals("true", record.getValue("complete").toString())
        assertEquals("true", record.getValue("same").toString())
        assertTrue(record.getValue("count").jsonPrimitive.int > 0)
        instrumentation.sendStatus(0, Bundle().apply {
            putString(Instrumentation.REPORT_KEY_STREAMRESULT, "\nNode HTTP $record\n")
        })
    }
}
