package android.jsruntime.pi

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.file.Files

class PiAiTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun asset(name: String) = context.assets.open("pi-fixtures/$name").bufferedReader().use { it.readText() }
    private val fixtures by lazy { Json.parseToJsonElement(asset("responses.json")).jsonObject }

    // 两个 SDK 使用普通文件和分段输入上传，核对二进制下载、翻页和 404。
    @Test
    fun compareFileOperationsWithNode() {
        val directory = Files.createTempDirectory(context.cacheDir.toPath(), "upload")
        try {
            context.assets.open("pi-fixtures/attachment.bin").use { source ->
                Files.copy(source, directory.resolve("attachment.bin"))
            }
            compareOperations(listOf("openai", "anthropic"), FileAccess(directory.toFile()))
        } finally {
            directory.toFile().deleteRecursively()
        }
    }

    // 分类请求覆盖限流重试、三种答案、用量、缺少答案和预先取消。
    @Test
    fun compareClassificationWithNode() = compareOperations(listOf("classify"))

    private fun compareOperations(names: List<String>, access: FileAccess? = null) = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
        val expected = Json.parseToJsonElement(asset("operations.json")).jsonObject
        JavaScriptRuntime.connect(context).use { runtime ->
            for (name in names) {
                val first = CompletableDeferred<Unit>()
                val serverOptions = SessionOptions(
                    modules = mapOf("service.mjs" to modules.getValue("test/service.mjs")),
                    socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(0))),
                    functions = mapOf("received" to {
                        first.complete(Unit)
                        JsonNull
                    }),
                )
                runtime.openSession(serverOptions).use { server ->
                    val origin = server.execute(
                        """
                        import { startService } from './service.mjs'
                        globalThis.service = await startService(host.received)
                        service.origin
                        """.trimIndent(),
                    )
                    val options = SessionOptions(
                        modules = modules,
                        fileAccess = access,
                        networkAccess = NetworkAccess(setOf(origin)),
                        functions = mapOf("waitForFirst" to {
                            withTimeout(7000) { first.await() }
                            JsonNull
                        }),
                        timeoutMillis = 20000,
                    )
                    val clientResult = runtime.openSession(options).use { client ->
                        client.execute(
                            """
                            import { classify, files } from './test/operations.mjs'
                            await ('$name' === 'classify'
                              ? classify('$origin')
                              : files('$origin', '$name', 'attachment.bin', host.waitForFirst))
                            """.trimIndent(),
                        )
                    }
                    val requests = server.execute("await service.close(); service.requests")
                    val sample = expected.getValue(name).jsonObject
                    assertEquals("$name requests", sample.getValue("requests"), Json.parseToJsonElement(requests))
                    assertEquals("$name result", sample.getValue("result"), Json.parseToJsonElement(clientResult))
                }
            }
        }
    }

    // 使用原始 npm 模块比对 Node 实测的模型目录、工具参数、流式结果、错误与取消。
    @Test
    fun comparePiAiWithNode() = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
        assertTrue("node_modules/@earendil-works/pi-ai/dist/providers/data/.manifest.json" in modules)
        for (sdk in listOf("openai", "@anthropic-ai/sdk")) {
            assertTrue("node_modules/$sdk/_vendor/partial-json-parser/parser.mjs" in modules)
        }
        assertTrue("project.json" !in modules && "NOTICE.txt" !in modules)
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

    private fun readRequest(input: BufferedReader, line: String, name: String, userAgent: String? = null): JsonObject {
        assertEquals("$line HTTP/1.1", input.readLine())
        val headers = buildMap {
            while (true) {
                val line = checkNotNull(input.readLine())
                if (line.isEmpty()) break
                put(line.substringBefore(':').lowercase(), line.substringAfter(':').trim())
            }
        }
        if (userAgent != null) {
            assertEquals(name, headers["x-test-provider"])
            assertEquals(userAgent, headers["user-agent"])
        }
        if (name == "messages") assertEquals("local-fixture", headers["x-api-key"])
        else assertEquals("Bearer local-fixture", headers["authorization"])
        val bytes = ByteArray(headers.getValue("content-length").toInt()) {
            input.read().also { check(it >= 0) }.toByte()
        }
        val request = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
        assertEquals("true", request.getValue("stream").jsonPrimitive.content)
        assertTrue(request.toString().contains("你好"))
        return request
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
        readRequest(input, "POST $path", name, userAgent)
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

    private suspend fun serveConversation(
        server: ServerSocket,
        api: String,
        sample: JsonObject,
        received: CompletableDeferred<String>? = null,
    ) {
        val requests = sample.getValue("requests").jsonArray
        val replies = sample.getValue("replies").jsonArray
        assertEquals(3, requests.size)
        assertEquals(requests.size, replies.size)
        val elapsed = Regex("""Wall time \d+\.\d+ seconds""")
        fun comparable(body: JsonObject): JsonObject {
            if (received == null) return body
            // 内置沙箱把本次执行用时写进工具输出。仅消去这个实测值，保留调用编号和完整结果。
            val stable = elapsed.replace(body.toString(), "Wall time <elapsed> seconds")
            return Json.parseToJsonElement(stable).jsonObject
        }
        var sessionKey: String? = null
        for ((index, expected) in requests.withIndex()) {
            server.accept().use { socket ->
                socket.soTimeout = 10000
                val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                val method = expected.jsonObject.getValue("method").jsonPrimitive.content
                val path = expected.jsonObject.getValue("path").jsonPrimitive.content
                val body = readRequest(input, "$method $path", api.substringAfter('-'))
                val original = comparable(expected.jsonObject.getValue("body").jsonObject)
                if (received != null && api == "openai-responses") {
                    // 每个新会话独有的缓存标识不能按值和原生进程对比，恢复后的三个请求应沿用同一标识。
                    val key = body.getValue("prompt_cache_key").jsonPrimitive.content
                    assertTrue(key.isNotBlank())
                    if (index == 0) sessionKey = key
                    assertEquals(sessionKey, key)
                    assertEquals("$api request $index", original - "prompt_cache_key", comparable(body) - "prompt_cache_key")
                } else {
                    assertEquals("$api request $index", original, comparable(body))
                }
                val reply = replies[index].jsonObject
                val output = socket.getOutputStream()
                val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                output.write(head.toByteArray())
                for (key in listOf("first", "last")) {
                    output.write(reply.getValue(key).jsonPrimitive.content.toByteArray())
                    output.flush()
                    if (received != null && index == 0 && key == "first") {
                        assertEquals("Pi ", withTimeout(10000) { received.await() })
                    }
                }
            }
        }
    }

    // 通过会话订阅确认真实分段交付，按协议对照两轮完整请求、Code Mode 调用、回传和用量。
    @Test
    fun compareDurableChatsWithNode() = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
        val samples = Json.parseToJsonElement(asset("durable-chat.json")).jsonObject
        JavaScriptRuntime.connect(context).use { runtime ->
            for ((api, sample) in samples) {
                ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
                    server.soTimeout = 15000
                    val origin = "http://127.0.0.1:${server.localPort}"
                    val first = CompletableDeferred<String>()
                    val options = SessionOptions(
                        modules = modules,
                        memoryFileSystem = true,
                        networkAccess = NetworkAccess(setOf(origin)),
                        functions = mapOf("received" to { args ->
                            first.complete(args.single().jsonPrimitive.content)
                            JsonNull
                        }),
                        timeoutMillis = 30000,
                    )
                    runtime.openSession(options).use { session ->
                        val peer = async(Dispatchers.IO) { serveConversation(server, api, sample.jsonObject, first) }
                        val result = session.execute(
                            """
                            import { durableExchange } from './test/durable-exchange.mjs'
                            await durableExchange('$api', '$origin', '/chat', host.received)
                            """.trimIndent(),
                        )
                        peer.await()
                        assertEquals(api, sample.jsonObject.getValue("result"), Json.parseToJsonElement(result))
                        val failures = session.execute(
                            "import { durableFailures } from './test/durable-exchange.mjs'; await durableFailures('$api')",
                        )
                        assertEquals(api, sample.jsonObject.getValue("failures"), Json.parseToJsonElement(failures))
                    }
                }
            }
        }
    }

    // 对照原生 Node 回环服务收到的完整请求和流式事件，覆盖两种协议的历史、工具调用和结果回传。
    @Test
    fun compareToolConversationsWithNode() = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
        val conversations = Json.parseToJsonElement(asset("conversations.json")).jsonObject
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 15000
            val origin = "http://127.0.0.1:${server.localPort}"
            val options = SessionOptions(
                modules = modules,
                networkAccess = NetworkAccess(setOf(origin)),
                timeoutMillis = 20000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    for ((api, sample) in conversations) {
                        val peer = async(Dispatchers.IO) { serveConversation(server, api, sample.jsonObject) }
                        val result = session.execute(
                            """
                            import { toolConversation } from './test/exchange.mjs'
                            await toolConversation('$api', '$origin')
                            """.trimIndent(),
                        )
                        peer.await()
                        assertEquals(api, sample.jsonObject.getValue("result"), Json.parseToJsonElement(result))
                    }
                }
            }
        }
    }

    // 真实 SDK 逐段读取、取消后断开，鉴权失败时核对各提供程序的错误和用量。
    @Test
    fun streamPiAiProviders() = checkStreams(metadata = false)

    // 开启 Node 发行信息时，SDK 发送的客户端标识仍保留 Android 平台和实际架构。
    @Test
    fun streamWithNodeMetadata() = checkStreams(metadata = true)

    private fun checkStreams(metadata: Boolean) = runBlocking {
        val modules = NodeProject.load(context.assets, "pi-ai")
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
