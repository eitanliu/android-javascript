package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException

class PiAiTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun asset(name: String) = context.assets.open("pi-ai/$name").bufferedReader().use { it.readText() }
    private val modules by lazy { Json.decodeFromString<Map<String, String>>(asset("project.json")) }
    private val fixtures by lazy { Json.parseToJsonElement(asset("responses.json")).jsonObject }

    // 使用原始 npm 模块比对 Node 实测的模型目录、工具参数、流式结果、错误与取消。
    @Test
    fun comparePiAiWithNode() = runBlocking {
        val expected = Json.parseToJsonElement(asset("expected.json"))
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                for (metadata in listOf(false, true)) {
                    val options = SessionOptions(
                        modules = modules,
                        memoryFileSystem = memory,
                        useNodeReleaseMetadata = metadata,
                        timeoutMillis = 30000,
                    )
                    runtime.openSession(options).use { session ->
                        val actual = session.execute("import { offline } from './test/offline.mjs'; await offline()")
                        assertEquals("memory=$memory metadata=$metadata", expected, Json.parseToJsonElement(actual))
                    }
                }
            }
        }
    }

    private suspend fun serve(
        peer: Socket,
        name: String,
        reply: JsonObject,
        received: Channel<String>,
        mode: String,
        userAgent: String,
    ) {
        peer.soTimeout = 10000
        val input = peer.getInputStream().bufferedReader(Charsets.ISO_8859_1)
        val path = reply.getValue("path").jsonPrimitive.content
        assertEquals("POST $path HTTP/1.1", input.readLine())
        val headers = buildMap {
            while (true) {
                val line = checkNotNull(input.readLine())
                if (line.isEmpty()) break
                put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
            }
        }
        assertEquals(name, headers["x-test-provider"])
        assertEquals(userAgent, headers["user-agent"])
        if (name == "messages") assertEquals("local-fixture", headers["x-api-key"])
        else assertEquals("Bearer local-fixture", headers["authorization"])
        val bytes = ByteArray(headers.getValue("content-length").toInt()) {
            input.read().also { check(it >= 0) }.toByte()
        }
        val request = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
        assertEquals("true", request.getValue("stream").jsonPrimitive.content)
        assertTrue(request.toString().contains("你好"))

        val output = peer.getOutputStream()
        if (mode == "refused") {
            val error = fixtures.getValue("refusal").jsonPrimitive.content.toByteArray()
            val head = "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n" +
                "Content-Length: ${error.size}\r\nConnection: close\r\n\r\n"
            output.write(head.toByteArray())
            output.write(error)
            return
        }
        val first = reply.getValue("first").jsonPrimitive.content
        val last = reply.getValue("last").jsonPrimitive.content
        val content = (first + last).toByteArray()
        // 连同下一条事件的第一个汉字的首字节一起发出，验证 SDK 能跨读取边界解码。
        val split = (first + last.substringBefore('你')).toByteArray().size + 1
        val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
            "Content-Length: ${content.size}\r\nConnection: close\r\n\r\n"
        output.write(head.toByteArray())
        output.write(content, 0, split)
        output.flush()
        assertEquals("Pi ", withTimeout(10000) { received.receive() })
        if (mode == "cancel") {
            val disconnected = try {
                input.read() == -1
            } catch (_: SocketException) {
                true
            }
            assertTrue(disconnected)
        } else {
            output.write(content, split, content.size - split)
        }
    }

    // 真实 SDK 逐段读取、取消后断开，鉴权失败时核对各提供程序的错误和用量。
    @Test
    fun streamPiAiProviders() = checkStreams(metadata = false)

    // 开启 Node 发行信息时，SDK 发送的客户端标识仍保留 Android 平台和实际架构。
    @Test
    fun streamWithNodeMetadata() = checkStreams(metadata = true)

    private fun checkStreams(metadata: Boolean) = runBlocking {
        val replies = fixtures.getValue("replies").jsonObject
        val manifest = Json.parseToJsonElement(modules.getValue("node_modules/@earendil-works/pi-ai/package.json"))
        val version = manifest.jsonObject.getValue("version").jsonPrimitive.content
        val received = Channel<String>(Channel.UNLIMITED)
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 15000
            val origin = "http://127.0.0.1:${server.localPort}"
            val options = SessionOptions(
                modules = modules,
                useNodeReleaseMetadata = metadata,
                networkAccess = NetworkAccess(setOf(origin)),
                functions = mapOf("received" to { args ->
                    received.send(args.single().jsonPrimitive.content)
                    JsonNull
                }),
                timeoutMillis = 20000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val platform = if (metadata) session.execute("'android; node/' + process.version + '; ' + process.arch")
                    else "browser"
                    val userAgent = "pi/$version ($platform)"
                    for ((name, reply) in replies) {
                        val cases = fixtures.getValue("expected").jsonObject.getValue(name).jsonObject
                        for ((mode, expected) in cases) {
                            val peer = async(Dispatchers.IO) {
                                server.accept().use { serve(it, name, reply.jsonObject, received, mode, userAgent) }
                            }
                            val result = session.execute(
                                """
                                import { exchange } from './test/exchange.mjs'
                                await exchange('$name', '$origin', host.received, ${mode == "cancel"})
                                """.trimIndent(),
                            )
                            val actual = Json.parseToJsonElement(result).jsonObject
                            assertEquals("$name $mode", expected, actual)
                            peer.await()
                        }
                    }
                }
            }
        }
    }
}
