package android.jsruntime

import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class NodeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 挂载只转发授权路径。卷内文件保持同步，磁盘文件立即可见，跨卷操作不能误改同名文件。
    @Test
    fun mountDirectoryInMemory() = runBlocking {
        val dir = Files.createTempDirectory(context.cacheDir.toPath(), "mount-").toFile()
        try {
            val options = SessionOptions(
                modules = mapOf("local.cjs" to "module.exports = 42"),
                fileAccess = FileAccess(dir, writable = true),
                memoryFileSystem = true,
                fileMount = "/work",
            )
            assertThrows(IllegalArgumentException::class.java) { options.copy(fileMount = "/") }
            assertThrows(IllegalArgumentException::class.java) { options.copy(fileMount = "/work/../other") }
            assertThrows(IllegalArgumentException::class.java) { options.copy(fileAccess = null) }
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs')
                        const io = fs.promises
                        const assert = require('node:assert/strict')
                        assert.equal(require('./local.cjs'), 42)
                        fs.writeFileSync('/tmp/inside', 'private')
                        const temp = await io.mkdtemp('/work/sub-')
                        assert.ok(temp.startsWith('/work/sub-'))
                        await io.rmdir(temp)
                        const path = '/work/a.txt'
                        await io.writeFile(path, 'first')
                        assert.equal(await io.realpath(path), path)
                        const fd = fs.openSync(path, 'a')
                        fs.writeSync(fd, '!')
                        fs.closeSync(fd)
                        assert.equal(fs.readFileSync(path, 'utf8'), 'first!')
                        await assert.rejects(io.rename('/tmp/inside', path), { code: 'EXDEV' })
                        assert.equal(fs.readFileSync('/tmp/inside', 'utf8'), 'private')
                        await io.rename(path, '/work/renamed.txt')
                        const [entry] = await io.readdir('/work', {withFileTypes:true})
                        assert.equal(entry.name, 'renamed.txt')
                        assert.equal(entry.isFile(), true)
                        await new Promise((resolve, reject) => fs.readFile('/work/renamed.txt', 'utf8',
                          (error, value) => error ? reject(error) : resolve(value)))
                        """.trimIndent(),
                    )
                    assertEquals("first!", result)
                    assertEquals(listOf("renamed.txt"), dir.list()?.toList())
                    val file = File(dir, "renamed.txt")
                    assertEquals("first!", file.readText())
                    file.writeText("outside")
                    assertEquals("outside", session.execute("require('fs').readFileSync('/work/renamed.txt', 'utf8')"))
                }
                val readOnly = options.copy(fileAccess = FileAccess(dir))
                runtime.openSession(readOnly).use { session ->
                    val denied = session.execute(
                        """
                        const fs = require('node:fs')
                        await fs.promises.writeFile('/work/renamed.txt', 'denied').catch(error => error.code)
                        """.trimIndent(),
                    )
                    assertEquals("EACCES", denied)
                    assertEquals("outside", File(dir, "renamed.txt").readText())
                }
            }
        } finally {
            dir.deleteRecursively()
        }
        Unit
    }

    // 静态二进制资源按路径懒加载，源码和目录解析不触发读取，内存卷写入后读回新内容。
    @Test
    fun readProjectResources() = runBlocking {
        val reads = AtomicInteger()
        val modules = NodeProject.Sources(emptyMap())
        modules.resourceFiles["assets/page.bin"] = {
            reads.incrementAndGet()
            byteArrayOf(0, 1, -1)
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(SessionOptions(modules = modules, memoryFileSystem = true)).use { session ->
                assertEquals("/assets/page.bin", session.evaluate("require.resolve('./assets/page.bin')"))
                assertEquals(0, reads.get())
                val result = session.execute(
                    """
                    const fs = require('node:fs')
                    const file = '/assets/page.bin'
                    const pair = await Promise.all([fs.promises.readFile(file), fs.promises.readFile(file)])
                    fs.writeFileSync(file, 'changed')
                    ;[...pair.map(value => [...value]), fs.readFileSync(file, 'utf8')]
                    """.trimIndent(),
                )
                assertEquals("""[[0,1,255],[0,1,255],"changed"]""", result)
                assertEquals(1, reads.get())
            }
        }
    }

    // 独立 WASM 项目只登记路径。两种文件模式都按需读取，首次失败后可重试，导入同一实例只编译一次。
    @Test
    fun loadWasmWhenRequested() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "module").toFile()
        try {
            val folder = root.resolve("node_modules/sample")
            folder.mkdirs()
            folder.resolve("package.json").writeText("""{"exports":{"./answer":"./answer.wasm"}}""")
            val file = folder.resolve("answer.wasm")
            file.writeBytes("0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b".hexToByteArray())
            val modules = NodeProject.load(root) as NodeProject.Sources
            val name = "node_modules/sample/answer.wasm"
            val load = modules.wasmFiles.getValue(name)
            assertTrue(name !in modules)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val reads = AtomicInteger()
                    modules.wasmFiles[name] = {
                        if (reads.incrementAndGet() == 1) throw IOException("temporary failure")
                        load()
                    }
                    runtime.openSession(SessionOptions(modules = modules, memoryFileSystem = memory)).use { session ->
                        assertEquals("/$name", session.execute("require.resolve('sample/answer')"))
                        assertEquals(0, reads.get())
                        val failed = session.execute("await import('sample/answer').catch(error => error.message)")
                        assertTrue(failed.contains("temporary failure"))
                        val result = session.execute(
                            """
                            const fs = require('node:fs')
                            const input = fs.readFileSync(require.resolve('sample/answer'))
                            const first = await import('sample/answer')
                            const second = await import('sample/answer')
                            ;[Buffer.isBuffer(input), WebAssembly.validate(input), first === second, first.answer()]
                            """.trimIndent(),
                        )
                        assertEquals("[true,true,true,42]", result)
                        assertEquals(if (memory) 2 else 3, reads.get())
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 导入后把已登记目录替换为项目外链接，延迟读取不得跟随该链接。
    @Test
    fun rejectRedirectedWasm() = runBlocking {
        val base = Files.createTempDirectory(context.cacheDir.toPath(), "links").toFile()
        try {
            val project = base.resolve("project")
            val folder = project.resolve("pkg")
            folder.mkdirs()
            folder.resolve("module.wasm").writeText("inside")
            val modules = NodeProject.load(project)
            val other = base.resolve("outside")
            other.mkdirs()
            other.resolve("module.wasm").writeText("outside")
            folder.deleteRecursively()
            Files.createSymbolicLink(folder.toPath(), other.toPath())
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals(
                        "EACCES",
                        session.execute("await require('fs/promises').readFile('pkg/module.wasm', 'utf8').catch(error => error.code)"),
                    )
                }
            }
        } finally {
            base.deleteRecursively()
        }
    }

    // APK 项目按目录读取，保留子路径和扩展名，只有显式设置的大小限制生效。
    @Test
    fun loadAssetProject() = runBlocking {
        val root = "npm-fixture/module-sync"
        val assets = context.assets
        val sources = NodeProject.load(assets, "$root/")
        assertTrue("loader/check.cjs" in sources)
        assertTrue("node_modules/module-only/package.json" in sources)
        val size = sources.values.sumOf { it.toByteArray().size }
        assertEquals(sources, NodeProject.load(assets, root, size))
        assertTrue(runCatching { NodeProject.load(assets, root, size - 1) }.exceptionOrNull() is IllegalArgumentException)
        assertTrue(runCatching { NodeProject.load(assets, "$root/missing") }.exceptionOrNull() is IOException)
        assertTrue(runCatching { NodeProject.load(assets, "$root/..") }.exceptionOrNull() is IllegalArgumentException)
    }

    // 两种文件模式都只登记扩展文件名，验证解析、错误码、失败缓存和依赖的脚本回退。
    @Test
    fun disabledNativeAddonsResolveWithoutReadingBinary() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "addons").toFile()
        try {
            val script = context.assets.open("audit/addon.cjs").bufferedReader().use { it.readText() }
            File(root, "entry.cjs").writeText(script)
            File(root, "fallback.js").writeText("module.exports = 42")
            val files = setOf("binding.node", "node_modules/native-package/index.node")
            for (name in files) {
                val binary = File(root, name)
                binary.parentFile?.mkdirs()
                binary.writeBytes(byteArrayOf(0xff.toByte(), 0, 1))
            }
            val sources = NodeProject.load(root)
            assertEquals(setOf("entry.cjs", "fallback.js"), sources.keys)
            assertEquals(files, (sources as NodeProject.Sources).nativeAddons)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val options = SessionOptions(modules = sources, memoryFileSystem = memory)
                    runtime.openSession(options).use { session ->
                        assertEquals("ok", session.evaluate("require('./entry.cjs')()"))
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 实际导入带链接的工作区包。项目外目标、失效和循环链接不产生模块，也不递归清理目标。
    @Test
    fun linkedWorkspaceAndSourceMaps() = runBlocking {
        val destinations = context.assets.open("npm-fixture/links.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "workspace")
        val links = mutableListOf<File>()
        fun link(name: String, target: String) {
            val file = root.resolve(name)
            Files.createDirectories(file.parent)
            val destination = file.parent.relativize(root.resolve(target))
            Files.createSymbolicLink(file, destination)
            links.add(file.toFile())
        }
        try {
            val sources = NodeProject.load(context.assets, "npm-fixture/workspace")
            for ((name, text) in sources) {
                val file = root.resolve(name)
                Files.createDirectories(file.parent)
                file.toFile().writeText(text)
            }
            for ((name, destination) in destinations) link(name, destination.jsonPrimitive.content)
            link("node_modules/outside", "..")
            link("missing.js", "absent.js")
            link("loop.js", "loop.js")
            val modules = NodeProject.load(root.toFile())
            assertEquals(sources.size, modules.size)
            assertEquals(2, (modules as NodeProject.Sources).links.size)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(false, true)) {
                    val options = SessionOptions(modules = modules, memoryFileSystem = memory)
                    runtime.openSession(options).use { session ->
                        assertEquals("ok", session.runModule())
                        assertEquals(
                            "MODULE_NOT_FOUND",
                            session.execute("try { require('outside') } catch (error) { return error.code }"),
                        )
                    }
                }
            }
        } finally {
            for (link in links) Files.deleteIfExists(link.toPath())
            root.toFile().deleteRecursively()
        }
    }

    // 复用原生测试项目，验证同步模块条件、导出缓存、异步依赖拒绝和两种文件模式。
    @Test
    fun requireSynchronousModules() = runBlocking {
        val modules = NodeProject.load(context.assets, "npm-fixture/module-sync")
        JavaScriptRuntime.connect(context).use { runtime ->
            for (memory in listOf(false, true)) {
                val options = SessionOptions(modules = modules, memoryFileSystem = memory)
                runtime.openSession(options).use { session ->
                    assertEquals("ok", session.evaluate("require('./loader/check.cjs')()"))
                    assertEquals("4", session.execute("import { value, advance } from './loader/counter.mjs'; advance(); value"))
                }
            }
        }
    }

    // 读取应用身份与用该身份创建卷文件分别授权。目录和新建的私有文件都使用同一对有效 ID。
    @Test
    fun memoryVolumeOwner() = runBlocking {
        val options = SessionOptions(memoryFileSystem = true, processAccess = ProcessAccess(identity = true))
        assertThrows(IllegalArgumentException::class.java) {
            SessionOptions(memoryFileSystem = true, useProcessFileOwner = true)
        }
        assertThrows(IllegalArgumentException::class.java) {
            options.copy(memoryFileSystem = false, useProcessFileOwner = true)
        }
        JavaScriptRuntime.connect(context).use { runtime ->
            for (useOwner in listOf(true, false)) {
                runtime.openSession(options.copy(useProcessFileOwner = useOwner)).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs')
                        const assert = require('node:assert/strict')
                        const uid = $useOwner ? process.geteuid() : 0
                        const gid = $useOwner ? process.getegid() : 0
                        const dir = '/private'
                        fs.mkdirSync(dir, { mode: 0o700 })
                        const file = dir + '/value'
                        await fs.promises.writeFile(file, 'hello', { mode: 0o600 })
                        for (const path of ['/', dir, file]) {
                          const stat = fs.statSync(path)
                          assert.deepEqual([stat.uid, stat.gid], [uid, gid])
                        }
                        fs.readFileSync(file, 'utf8')
                        """.trimIndent(),
                    )
                    assertEquals("hello", result)
                }
            }
        }
    }

    // 内存卷中的文件与模块共享数据，写入不会落盘或进入其他会话。
    @Test
    fun memoryVolumeIsolation() = runBlocking {
        val options = SessionOptions(
            modules = mapOf("lib/a.js" to "module.exports = 40"),
            memoryFileSystem = true,
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const fs = require('fs')
                    const before = require('./lib/a')
                    fs.writeFileSync('/lib/a.js', 'module.exports = 42')
                    delete require.cache[require.resolve('./lib/a')]
                    await fs.promises.writeFile('/tmp/value.json', '{"n":1}')
                    const text = await require('stream/consumers').text(fs.createReadStream('/tmp/value.json'))
                    ;[before, require('./lib/a'), JSON.parse(text).n]
                    """.trimIndent(),
                )
                assertEquals("[40,42,1]", result)
            }
            runtime.openSession(options).use { session ->
                assertEquals("false", session.execute("require('fs').existsSync('/tmp/value.json')"))
                assertEquals("40", session.execute("require('./lib/a')"))
            }
        }
        assertTrue(runCatching { options.copy(fileAccess = FileAccess(context.cacheDir)) }.isFailure)
    }

    // 从测试 APK 导入真实 npm 包与预打包的 TypeScript 入口，在系统引擎执行。
    @Test
    fun installedNpmAndBundledEsm() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "npm").toFile()
        try {
            val project = NodeProject.load(context.assets, "npm-fixture/project")
            for ((name, source) in project) {
                val file = File(root, name).canonicalFile
                require(file.toPath().startsWith(root.canonicalFile.toPath()))
                file.parentFile?.mkdirs()
                file.writeText(source)
            }
            val modules = NodeProject.load(root)
            assertEquals(project, modules)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(modules = modules)).use { session ->
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    val result = Json.parseToJsonElement(session.runModule()).jsonObject
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    assertEquals("1970-01-02", result.getValue("time").jsonPrimitive.content)
                    assertEquals("42", result.getValue("sum").jsonPrimitive.content)
                    assertEquals("true", result.getValue("match").jsonPrimitive.content)
                    assertEquals("7200000", result.getValue("duration").jsonPrimitive.content)
                    assertEquals("""{"0":[2],"1":[1,3]}""", result.getValue("groups").toString())
                    assertEquals("7200000", session.execute("require('ms')('2h')"))
                    assertEquals("42", session.evaluate("require('lodash-es').add(19, 23)"))
                    assertEquals("60000", session.execute("require('./entry.cjs').default"))
                    assertEquals("true", session.execute("require('ms') === require('ms')"))
                    assertTrue(runCatching { session.execute("require('missing-package')") }.isFailure)
                    assertEquals("1m", session.execute("require('ms')(60000)"))
                }
                val options = SessionOptions(modules = modules, useNodeReleaseMetadata = true)
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const { version, versions, release } = await import('node:process')
                        const semver = require('semver')
                        const assert = require('node:assert/strict')
                        assert.equal(semver.valid(version), versions.node)
                        assert.equal(semver.satisfies(versions.node, version), true)
                        assert.equal(release, process.release)
                        assert.equal(release.name, 'node')
                        assert.equal(process.platform, 'android')
                        assert.equal(versions.modules, undefined)
                        assert.equal(versions.napi, undefined)
                        'ok'
                        """.trimIndent(),
                    )
                    assertEquals("ok", result)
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
                    assertEquals("undefined", session.evaluate("typeof process.mainModule"))
                    assertEquals("42", session.runModule())
                    assertEquals(
                        "true",
                        session.evaluate("process.mainModule === require.main && require.main.loaded && require.main.id === '.'"),
                    )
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
                        await fs.promises.appendFile('boundary', 'x')
                        ;[bytes.length, bytes[0], bytes[bytes.length - 1], fs.statSync('boundary').size]
                        """.trimIndent(),
                    )
                    assertEquals("[1048576,42,42,1048577]", boundary)
                    File(root, "large").writeBytes(ByteArray(1024 * 1024 + 1))
                    assertEquals("1048577", session.execute("(await require('fs/promises').readFile('large')).length"))
                    session.execute("await require('fs/promises').appendFile('large','x')")
                    assertEquals(1048578L, File(root, "large").length())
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

    // 仅向本地测试服务器发请求，验证来源、重定向、大响应、取消和 Node 响应事件。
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
                        assertEquals("1048577", session.execute("(await (await fetch('$origin/large')).arrayBuffer()).byteLength"))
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
