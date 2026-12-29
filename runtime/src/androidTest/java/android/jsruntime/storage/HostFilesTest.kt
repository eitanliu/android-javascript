package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.process.ProcessAccess
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.AccessDeniedException
import java.nio.file.Files

class HostFilesTest {
    // 只有显式授权才返回实际规范路径。该路径可以回传给文件 API，不能向上跨越授权根或放宽写权限。
    @Test
    fun exposeRealPathsBySession() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val work = Files.createTempDirectory(context.cacheDir.toPath(), "realpath").toFile()
        val root = work.resolve("project").apply { mkdir() }
        val child = root.resolve("内容.txt").apply { writeText("example") }
        work.resolve("outside").writeText("private")
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                for (expose in listOf(false, true, false)) {
                    val options = SessionOptions(fileAccess = FileAccess(root, exposeRealPaths = expose))
                    runtime.openSession(options).use { session ->
                        val actual = session.execute(
                            """
                            const assert = require('node:assert/strict')
                            const fs = require('node:fs')
                            const { pathToFileURL } = require('node:url')
                            const base = await fs.promises.realpath('/')
                            const name = fs.realpathSync('内容.txt')
                            const url = pathToFileURL(name)
                            assert.equal(await fs.promises.readFile(url, 'utf8'), 'example')
                            assert.equal(fs.readFileSync(Buffer.from(name), 'utf8'), 'example')
                            assert.equal(fs.realpathSync(name), name)
                            await assert.rejects(fs.promises.readFile(base + '/../outside'), { code: 'EACCES' })
                            await assert.rejects(fs.promises.writeFile(url, 'no'), { code: 'EACCES' })
                            name
                            """.trimIndent(),
                        )
                        assertEquals(if (expose) child.canonicalPath else "/内容.txt", actual)
                    }
                }
            }
            assertEquals("example", child.readText())
        } finally {
            work.deleteRecursively()
        }
    }

    // 同一授权目录下的路径和句柄仅在当前会话获准读取应用身份时才返回归属。
    @Test
    fun ownerFieldsFollowSessionIdentity() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "identity").toFile()
        try {
            val file = File(root, "item").apply { writeText("value") }
            val owner = Os.lstat(file.path)
            val access = FileAccess(root)
            JavaScriptRuntime.connect(context).use { runtime ->
                for (identity in listOf(false, true, false)) {
                    val options = SessionOptions(fileAccess = access, processAccess = ProcessAccess(identity = identity))
                    runtime.openSession(options).use { session ->
                        val result = session.execute(
                            """
                            const fs = require('fs')
                            const handle = await fs.promises.open('item')
                            try {
                              const stats = [fs.statSync('item'), fs.lstatSync('item'), await handle.stat()]
                              return stats.every(value => $identity
                                ? value.uid === ${owner.st_uid} && value.gid === ${owner.st_gid}
                                : !('uid' in value) && !('gid' in value))
                            } finally {
                              await handle.close()
                            }
                            """.trimIndent(),
                        )
                        assertEquals("true", result)
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 文件归属变更需独立授权，已授权时返回 Android 对当前文件和目标身份的实际判断。
    @Test
    fun ownerChangesRequirePermission() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "owner").toFile()
        val file = File(root, "item").also { it.writeText("info") }
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    assertEquals("EACCES", session.execute("require('fs/promises').chown('item', -1, -1).catch(e => e.code)"))
                }
                val access = FileAccess(root, writable = true, changeOwner = true)
                runtime.openSession(SessionOptions(fileAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const io = require('fs/promises')
                        const handle = await io.open('item', 'r+')
                        await io.chown('item', ${Os.geteuid()}, -1)
                        await handle.chown(-1, ${Os.getegid()})
                        const user = await io.chown('item', ${Os.geteuid() + 1}, -1).catch(e => e.code)
                        const group = await handle.chown(-1, ${Os.getegid() + 1}).catch(e => e.code)
                        await handle.close()
                        ;[user, group]
                        """.trimIndent(),
                    )
                    assertEquals("""["EPERM","EPERM"]""", result)
                }
            }
            val result = Os.lstat(file.path)
            assertEquals(Os.geteuid(), result.st_uid)
            assertEquals(Os.getegid(), result.st_gid)
        } finally {
            root.deleteRecursively()
        }
    }

    // 注册前后立即取消都要释放监听，关闭会话不能让遗留等待阻塞下一个会话。
    @Test
    fun watchesStopAndStayInsideRoot() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "watch").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(fileAccess = FileAccess(root))
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const { once } = require('events')
                        const wait = require('timers/promises').setTimeout
                        const denied = await once(fs.watch('../outside'), 'error')
                        const missing = await once(fs.watch('missing'), 'error')
                        const start = fs.watch('.')
                        start.close()
                        const controller = new AbortController()
                        const active = fs.watch('.', { signal: controller.signal })
                        const stopped = once(active, 'close')
                        await wait(50)
                        controller.abort()
                        await stopped
                        for (let i = 0; i < 100 && process.getActiveResourcesInfo().includes('FSEventWrap'); i++) await wait(10)
                        ;[denied[0].code, missing[0].code, process.getActiveResourcesInfo().includes('FSEventWrap')]
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES","ENOENT",false]""", result)
                    session.execute("require('fs').watch('.'); await require('timers/promises').setTimeout(40)")
                }
                runtime.openSession(options).use { session ->
                    assertEquals("[]", session.evaluate("process.getActiveResourcesInfo()"))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 系统策略可能禁止应用创建硬链接，桥接结果应与同一目录的系统调用一致。
    @Test
    fun hardLinksFollowDevicePolicy() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "hardlink").toFile()
        val file = File(root, "file").also { it.writeText("same") }
        try {
            val expected = try {
                val probe = Files.createLink(root.toPath().resolve("probe"), file.toPath())
                Files.delete(probe)
                "same"
            } catch (_: AccessDeniedException) {
                "EACCES"
            }
            JavaScriptRuntime.connect(context).use { runtime ->
                val access = FileAccess(root, writable = true, links = true)
                runtime.openSession(SessionOptions(fileAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const code = await new Promise(resolve => fs.link('file', 'copy', err => resolve(err?.code)))
                        code ?? await fs.promises.readFile('copy', 'utf8')
                        """.trimIndent(),
                    )
                    assertEquals(expected, result)
                    val copy = root.toPath().resolve("copy")
                    assertEquals(expected == "same", Files.exists(copy) && Files.isSameFile(copy, file.toPath()))
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    // 普通写权限不包含链接和改权。文件被替换后只能通过原句柄修改旧对象。
    @Test
    fun metadataAndLinkBoundaries() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "links").toFile()
        val outside = root.toPath().resolve("outside")
        try {
            Files.createSymbolicLink(outside, context.cacheDir.toPath())
            File(root, "item").writeText("original")
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    val denied = session.execute(
                        """
                        const fs = require('fs/promises')
                        const code = error => error.code
                        await Promise.all([
                          fs.chmod('item', 0o400).catch(code),
                          fs.link('item', 'hard').catch(code),
                          fs.symlink('item', 'sym').catch(code),
                          fs.statfs('outside').catch(code)
                        ])
                        """.trimIndent(),
                    )
                    assertEquals("""["EACCES","EACCES","EACCES","EACCES"]""", denied)
                }
                val access = FileAccess(root, writable = true, links = true, changeMode = true)
                runtime.openSession(SessionOptions(fileAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs/promises')
                        const code = error => error.code
                        const file = await fs.open('item', 'r+')
                        await fs.unlink('item')
                        await fs.writeFile('item', 'new')
                        await fs.symlink('item', 'sym')
                        const errors = await Promise.all([
                          fs.chmod('item', 0o640).then(async () => (await fs.stat('item')).mode & 0o777),
                          fs.symlink('../escape', 'relative').catch(code),
                          fs.symlink('/item', 'absolute').then(async () => fs.readlink('absolute')),
                          fs.link('item', 'outside/link').catch(code),
                          fs.readlink('outside').catch(code),
                          fs.readFile('outside/secret').catch(code),
                          fs.readFile('sym', 'utf8'),
                          fs.lutimes('sym', 1, 2).then(async () => (await fs.lstat('sym')).mtimeMs),
                          file.utimes(3, 4),
                          file.chmod(0o400)
                        ])
                        const previous = await file.stat()
                        await file.close()
                        await fs.unlink('sym')
                        const replacement = await fs.stat('item')
                        ;[...errors, previous.mtimeMs, previous.mode & 0o777, previous.nlink,
                          await fs.readFile('item', 'utf8'), replacement.mtimeMs > 4000, replacement.mode & 0o777]
                        """.trimIndent(),
                    )
                    assertEquals(
                        """[416,"EACCES","/item","EACCES","EACCES","EACCES","new",2000,null,null,4000,256,0,"new",true,416]""",
                        result,
                    )
                }
            }
        } finally {
            Files.deleteIfExists(outside)
            root.deleteRecursively()
        }
    }

    // 句柄按会话隔离；验证定位读写、跨缓冲读写、只读权限和关闭后失效。
    @Test
    fun fileHandlesAreScoped() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "io").toFile()
        try {
            val access = FileAccess(root, writable = true)
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(fileAccess = access)).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('fs')
                        const io = fs.promises
                        const file = await io.open('record', 'w+')
                        await file.writev([Buffer.from('ab'), Buffer.from('cd')])
                        await file.write('X', 1)
                        await file.sync()
                        const buffers = [Buffer.alloc(1), Buffer.alloc(3)]
                        const {bytesRead} = await file.readv(buffers, 0)
                        await file.truncate(3)
                        const {size} = await file.stat()
                        await file.close()
                        const status = await file.stat().catch(e => e.code)
                        const id = await new Promise((resolve, reject) => {
                          fs.open('record', 'r', (error, fd) => error ? reject(error) : resolve(fd))
                        })
                        const text = await new Promise((resolve, reject) => {
                          fs.read(id, Buffer.alloc(3), 0, 3, 0, (error, count, data) => error ? reject(error) : resolve(data.toString()))
                        })
                        globalThis.previousId = id
                        ;[bytesRead, Buffer.concat(buffers).toString(), size, status, text]
                        """.trimIndent(),
                    )
                    assertEquals("""[4,"aXcd",3,"EBADF","aXc"]""", result)
                    val previous = session.evaluate("previousId").toInt()
                    runtime.openSession(SessionOptions(fileAccess = access)).use { other ->
                        assertEquals("EBADF", other.execute("new Promise(r => require('fs').fstat($previous, err => r(err.code)))"))
                    }
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root))).use { session ->
                    assertEquals("EACCES", session.execute("require('fs/promises').open('record', 'w').catch(e => e.code)"))
                    assertEquals(
                        "EACCES",
                        session.execute(
                            """
                            const fs = require('fs')
                            const { O_WRONLY, O_TRUNC } = fs.constants
                            await fs.promises.open('record', O_WRONLY | O_TRUNC).catch(e => e.code)
                            """.trimIndent(),
                        ),
                    )
                    assertEquals("EACCES", session.execute("require('fs/promises').open('../other', 'r').catch(e => e.code)"))
                }
            }
            assertEquals("aXc", File(root, "record").readText())
        } finally {
            root.deleteRecursively()
        }
    }

    // 限定根目录内验证流式接口、改名、截断、目录和拒绝路径，不触碰宿主已有文件。
    @Test
    fun fileOperationsAndBoundaries() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "private").toFile()
        val link = File(root, "outside").toPath()
        try {
            Files.createSymbolicLink(link, context.cacheDir.toPath())
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root, writable = true))).use { session ->
                    val result = session.execute(
                        """
                        const fs = require('node:fs')
                        const io = fs.promises
                        const folder = await io.mkdtemp('/work-')
                        const file = folder + '/value.txt'
                        const output = fs.createWriteStream(file)
                        output.end('hello world')
                        await require('stream/promises').finished(output)
                        await io.copyFile(file, folder + '/copy')
                        await io.rename(folder + '/copy', folder + '/moved')
                        await io.truncate(folder + '/moved', 5)
                        const text = await require('stream/consumers').text(fs.createReadStream(folder + '/moved'))
                        const files = []
                        for await (const item of await io.opendir(folder)) files.push(item.name)
                        await io.cp(folder, '/copy', {recursive: true})
                        await io.utimes('/copy/moved', 1000, 1001)
                        const modified = (await io.stat('/copy/moved')).mtimeMs
                        const copy = await io.readFile('/copy/moved', 'utf8')
                        await io.rm('/copy', {recursive: true})
                        const outside = await io.copyFile(file, '/outside/value').catch(e => e.code)
                        const escaped = await io.rename(file, '../value').catch(e => e.code)
                        const root = await io.rm('/', {recursive: true}).catch(e => e.code)
                        await io.rm(folder, {recursive: true})
                        const missing = await io.readFile(file).catch(e => e.code)
                        ;[text, files.sort(), outside, escaped, root, missing, modified, copy]
                        """.trimIndent(),
                    )
                    assertEquals("""["hello",["moved","value.txt"],"EACCES","EACCES","EACCES","ENOENT",1001000,"hello"]""", result)
                }
                runtime.openSession(SessionOptions(fileAccess = FileAccess(root))).use { session ->
                    assertEquals("EACCES", session.execute("require('fs/promises').access('/', 2).catch(e => e.code)"))
                    assertEquals("EACCES", session.execute("require('fs/promises').rm('a').catch(e => e.code)"))
                }
            }
            assertTrue(root.isDirectory)
        } finally {
            Files.deleteIfExists(link)
            root.deleteRecursively()
        }
    }
}
