package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files

class NodeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 从测试 APK 导入真实 npm 包与预打包的 TypeScript 入口，在系统引擎执行。
    @Test
    fun installedNpmAndBundledEsm() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "npm").toFile()
        try {
            for (name in listOf("node_modules/ms/package.json", "node_modules/ms/index.js", "entry.cjs")) {
                val file = File(root, name)
                file.parentFile?.mkdirs()
                context.assets.open("npm-fixture/$name").use { source ->
                    file.outputStream().use { target -> source.copyTo(target) }
                }
            }
            val modules = NodeProject.load(root)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals("7200000", session.execute("require('ms')('2h')"))
                    assertEquals("60000", session.execute("require('./entry.cjs').default"))
                    assertEquals("true", session.execute("require('ms') === require('ms')"))
                    assertTrue(runCatching { session.execute("require('missing-package')") }.isFailure)
                    assertEquals("1m", session.execute("require('ms')(60000)"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 导入项目只加载模块，文件访问单独授权，并拦截上级目录和符号链接。
    @Test
    fun filePermissionsAndProjectEntry() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "node").toFile()
        val link = File(root, "escape").toPath()
        try {
            File(root, "package.json").writeText("""{"main":"app.js"}""")
            File(root, "app.js").writeText("module.exports = require('sum')(19, 23)")
            val pkg = File(root, "node_modules/sum")
            pkg.mkdirs()
            File(pkg, "index.js").writeText("module.exports = (a, b) => a + b")
            Files.createSymbolicLink(link, context.cacheDir.toPath())
            val modules = NodeProject.load(root)
            assertEquals(3, modules.size)
            assertTrue(runCatching { NodeProject.load(root, maxBytes = 2) }.isFailure)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals("42", session.runModule())
                    assertEquals("File access denied", session.evaluate("require('fs/promises').readFile('app.js').catch(e => e.message)"))
                    assertEquals("Network access denied", session.evaluate("fetch('https://example.org').catch(e => e.message)"))
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root))).use { session ->
                    assertTrue(runCatching { session.evaluate("require('fs/promises').writeFile('app.js', 'x')") }.isFailure)
                    assertTrue(session.evaluate("require('fs/promises').readFile('app.js','utf8')").contains("sum"))
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs/promises')
                        await fs.mkdir('temp/sub', {recursive: true})
                        await fs.writeFile('temp/sub/a', '你好')
                        await fs.appendFile('temp/sub/a', Buffer.from([0,255]))
                        const data = await fs.readFile('temp/sub/a')
                        const stat = await fs.stat('temp/sub/a')
                        await fs.unlink('temp/sub/a')
                        return [stat.size, data.toString('hex'), await fs.readdir('temp/sub')]
                        """.trimIndent(),
                    )
                    assertEquals("""[8,"e4bda0e5a5bd00ff",[]]""", result)
                    val boundary = session.execute(
                        """
                        const fs = require('node:fs')
                        const data = Buffer.alloc(1024 * 1024, 42)
                        await new Promise((resolve, reject) => {
                          fs.writeFile('boundary', data, err => err ? reject(err) : resolve())
                        })
                        const bytes = await new Promise((resolve, reject) => {
                          fs.readFile('boundary', (err, value) => err ? reject(err) : resolve(value))
                        })
                        await fs.promises.access('boundary')
                        const error = await fs.promises.appendFile('boundary', 'x').catch(e => e.message)
                        ;[bytes.length, bytes[0], bytes[bytes.length - 1], error]
                        """.trimIndent(),
                    )
                    assertEquals("""[1048576,42,42,"File too large"]""", boundary)
                    File(root, "large").writeBytes(ByteArray(1024 * 1024 + 1))
                    assertTrue(runCatching { session.execute("require('fs/promises').readFile('large')") }.isFailure)
                    assertTrue(runCatching { session.execute("require('fs/promises').appendFile('large','x')") }.isFailure)
                    assertEquals("42", session.execute("21 * 2"))
                    for (name in listOf("../outside", "escape/outside", "temp/../../outside")) {
                        assertTrue(runCatching { session.evaluate("require('fs/promises').writeFile('$name', 'bad')") }.isFailure)
                    }
                }
            }
        } finally {
            Files.deleteIfExists(link)
            root.deleteRecursively()
        }
    }

    // 仅向本地测试服务器发请求，验证来源、重定向、二进制上限、取消和 Node 响应事件。
    @Test
    fun httpCapabilities() = runBlocking {
        ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
            val origin = "http://127.0.0.1:${server.localPort}"
            server.soTimeout = 15_000
            val serving = launch(Dispatchers.IO) {
                repeat(4) {
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val reader = socket.getInputStream().bufferedReader()
                        val path = reader.readLine().split(" ")[1]
                        while (!reader.readLine().isNullOrBlank()) {
                            // 消费请求头，测试服务仅接收 GET。
                        }
                        val status = if (path == "/redirect") "302 Found\r\nLocation: $origin/other" else "200 OK"
                        val body = if (path == "/large") "x".repeat(1024 * 1024 + 1) else """{"value":42}"""
                        socket.getOutputStream().write(
                            "HTTP/1.1 $status\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray(),
                        )
                    }
                }
            }
            val options = SessionOptions(networkAccess = NetworkAccess(setOf(origin)))
            try {
                JavaScriptRuntime.connect(context).use { runtime ->
                    runtime.openSession(options).use { session ->
                        assertEquals("42", session.execute("return (await (await fetch('$origin/')).json()).value"))
                        assertEquals("302", session.execute("return (await fetch('$origin/redirect')).status"))
                        assertEquals("Response body too large", session.evaluate("fetch('$origin/large').catch(e => e.message)"))
                        assertEquals("Network origin denied", session.evaluate("fetch('http://localhost:${server.localPort}').catch(e => e.message)"))
                        val result = session.execute(
                            """
                            return new Promise((resolve, reject) => {
                              require('node:http').get('$origin/node', res => {
                                let data = ''
                                res.setEncoding('utf8')
                                res.on('data', chunk => data += chunk)
                                res.on('end', () => resolve(JSON.parse(data).value))
                              }).on('error', reject)
                            })
                            """.trimIndent(),
                        )
                        assertEquals("42", result)
                        assertEquals("AbortError", session.execute(
                            """
                            const c = new AbortController()
                            c.abort()
                            return fetch('$origin', {signal: c.signal}).catch(e => e.name)
                            """.trimIndent(),
                        ))
                    }
                }
            } finally {
                serving.cancel()
            }
        }
    }
}
