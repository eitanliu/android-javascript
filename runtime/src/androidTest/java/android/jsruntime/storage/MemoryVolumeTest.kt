package android.jsruntime.storage

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.process.ProcessAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class MemoryVolumeTest {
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
}
