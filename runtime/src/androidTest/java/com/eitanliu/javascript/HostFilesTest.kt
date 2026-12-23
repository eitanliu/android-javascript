package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class HostFilesTest {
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
