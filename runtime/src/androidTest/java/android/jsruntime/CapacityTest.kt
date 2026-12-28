package android.jsruntime

import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files

class CapacityTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 注册超过旧数量的监听和回环预留，确认递归监听能接收第 129 个目录中的变更。
    @Test
    fun independentWatchAndSocketCounts() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "tree").toFile()
        try {
            repeat(130) { index -> check(File(root, "folder$index").mkdir()) }
            val options = SessionOptions(
                fileAccess = FileAccess(root, writable = true),
                socketAccess = SocketAccess(boundSockets = List(20) { ListenEndpoint(0) }),
                timeoutMillis = 30000,
            )
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const net = require('net')
                        const events = require('events')
                        const reserved = Array.from({length: 20}, () => new net.BoundSocket({host:'127.0.0.1', port:0}))
                        const ports = new Set(reserved.map(socket => socket.address().port))
                        const watches = Array.from({length: 20}, () => fs.watch('.'))
                        const tree = fs.watch('.', {recursive:true})
                        const event = events.once(tree, 'change')
                        const ready = Promise.all(watches.map(watch => events.once(watch, 'change')))
                        await fs.promises.writeFile('folder129/record', 'value')
                        const [,file] = await event
                        await fs.promises.writeFile('root-file','value')
                        const changes = await ready
                        tree.close()
                        watches.forEach(watch => watch.close())
                        reserved.forEach(socket => socket.close())
                        ;[ports.size, changes.length, file]
                        """.trimIndent(),
                    )
                    assertEquals("""[20,20,"folder129/record"]""", result)
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 默认加载超出旧字节数和文件数的项目，并核对最后一个模块仍可执行。
    @Test
    fun importFullProject() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "modules").toFile()
        try {
            val library = File(root, "lib").apply { mkdir() }
            repeat(10001) { index -> File(library, "$index.js").writeText("module.exports = $index") }
            val size = 8 * 1024 * 1024 + 1
            File(root, "large.js").bufferedWriter().use { writer ->
                writer.write("module.exports = '")
                writer.write("x".repeat(size))
                writer.write("'.length")
            }
            val modules = NodeProject.load(root)
            assertEquals(10002, modules.size)
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(modules = modules, fileAccess = FileAccess(root, writable = true))
                runtime.openSession(options).use { session ->
                    assertEquals("[$size,10000]", session.execute("[require('./large'), require('./lib/10000')]"))
                    session.execute("require('fs').rmSync('lib', { recursive: true })")
                    assertTrue(!library.exists())
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 即使调用方保留已关闭的会话句柄，连续加载的大项目也不应累积每次导入的源码快照。
    @Test
    fun releaseProjectSnapshotsOnClose() = runBlocking {
        val modules = mutableMapOf("payload.js" to "//" + "x".repeat(8 * 1024 * 1024))
        val options = SessionOptions(modules = modules)
        val closed = mutableListOf<JavaScriptSession>()
        JavaScriptRuntime.connect(context).use { runtime ->
            repeat(24) { index ->
                modules["entry.js"] = "module.exports = $index"
                runtime.openSession(options).use { session ->
                    closed.add(session)
                    assertEquals(index.toString(), session.evaluate("require('./entry')"))
                }
            }
            assertEquals(24, closed.size)
        }
    }

    // 在同一会话内覆盖超过旧阈值的端口消息、并发、结果和执行时长。
    @Test
    fun automaticEngineCapacity() = runBlocking {
        val options = SessionOptions(functions = mapOf("echo" to { args -> args.first() }))
        assertEquals(0L, options.timeoutMillis)
        assertEquals(0L, options.heapBytes)
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val value = withTimeout(60000) {
                    session.execute(
                        """
                        const result = await Promise.all(Array.from({ length: 300 }, (_, i) => host.echo(i)))
                        const message = 'x'.repeat(5 * 1024 * 1024) + '尾'
                        const received = await host.echo(message)
                        await require('timers/promises').setTimeout(10200)
                        ;[result.length, result.at(-1), message === received]
                        """.trimIndent(),
                    )
                }
                assertEquals("[300,299,true]", value)
                val size = 21 * 1024 * 1024
                val text = session.evaluate("'a'.repeat($size) + '!'")
                assertEquals(size + 1, text.length)
                assertEquals('!', text.last())
            }
        }
    }

    // 以同一文件的路径和多个句柄校验大块读写、复制、追加与截断。
    @Test
    fun fileAndDescriptorCapacity() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "large").toFile()
        try {
            val options = SessionOptions(fileAccess = FileAccess(root, writable = true))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const assert = require('assert/strict')
                        const data = Buffer.alloc(4 * 1024 * 1024 + 1, 17)
                        data[data.length - 1] = 33
                        fs.writeFileSync('item', data)
                        fs.copyFileSync('item', 'other')
                        assert.ok(fs.readFileSync('other').equals(data))
                        const open = await Promise.all(Array.from({length: 40}, () => fs.promises.open('item', 'r+')))
                        const handle = open.at(-1)
                        assert.equal((await handle.write(data, 0, data.length, data.length)).bytesWritten, data.length)
                        const parts = [Buffer.alloc(1), Buffer.alloc(data.length - 1)]
                        assert.equal((await handle.readv(parts, data.length)).bytesRead, data.length)
                        assert.ok(Buffer.concat(parts).equals(data))
                        await handle.truncate(data.length)
                        assert.ok((await handle.readFile()).equals(data))
                        await Promise.all(open.map(file => file.close()))
                        const directory = fs.openSync('.', 'r')
                        assert.ok(fs.fstatSync(directory).isDirectory())
                        assert.throws(() => fs.readSync(directory, Buffer.alloc(8)), {code: 'EISDIR'})
                        fs.closeSync(directory)
                        fs.truncateSync('other', data.length + 10)
                        ;[open.length, fs.statSync('item').size, fs.statSync('other').size]
                        """.trimIndent(),
                    )
                    assertEquals("[40,4194305,4194315]", result)
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 回环端以完整的二进制请求作为响应，覆盖 fetch 和 Node HTTP 两条路径。
    @Test
    fun httpRoundTripsLargePayloads() = runBlocking {
        ServerSocket(0, 2, InetAddress.getByName("127.0.0.1")).use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            server.soTimeout = 20000
            val serving = async(Dispatchers.IO) {
                repeat(2) {
                    server.accept().use { socket ->
                        socket.soTimeout = 20000
                        val input = socket.getInputStream().buffered()
                        val header = StringBuilder()
                        while (!header.endsWith("\r\n\r\n")) {
                            val next = input.read()
                            check(next >= 0)
                            header.append(next.toChar())
                        }
                        val length = header.lines().first { it.startsWith("Content-Length:", ignoreCase = true) }
                            .substringAfter(':').trim().toInt()
                        assertTrue(length > 1024 * 1024)
                        val data = ByteArray(length)
                        var offset = 0
                        while (offset < data.size) {
                            val count = input.read(data, offset, data.size - offset)
                            check(count > 0)
                            offset += count
                        }
                        val response = "HTTP/1.1 200 OK\r\nContent-Length: $length\r\nConnection: close\r\n\r\n"
                        socket.getOutputStream().write(response.toByteArray())
                        socket.getOutputStream().write(data)
                    }
                }
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(networkAccess = NetworkAccess(setOf(origin)))).use { session ->
                    val result = session.execute(
                        """
                        const body = Buffer.alloc(4 * 1024 * 1024 + 3, 255)
                        body[body.length - 1] = 7
                        const first = await fetch('$origin', { method: 'POST', body })
                        const fetchOk = Buffer.from(await first.arrayBuffer()).equals(body)
                        const request = require('http').request('$origin', { method: 'POST' })
                        const reply = require('events').once(request, 'response')
                        request.end(body)
                        const [response] = await reply
                        const buffer = await require('stream/consumers').buffer(response)
                        ;[fetchOk, buffer.equals(body)]
                        """.trimIndent(),
                    )
                    assertEquals("[true,true]", result)
                }
            }
            serving.await()
        }
    }
}
