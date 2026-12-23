package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class HostFilesTest {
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
                        const outside = await io.copyFile(file, '/outside/value').catch(e => e.code)
                        const escaped = await io.rename(file, '../value').catch(e => e.code)
                        const root = await io.rm('/', {recursive: true}).catch(e => e.code)
                        await io.rm(folder, {recursive: true})
                        const missing = await io.readFile(file).catch(e => e.code)
                        ;[text, files.sort(), outside, escaped, root, missing]
                        """.trimIndent(),
                    )
                    assertEquals("""["hello",["moved","value.txt"],"EACCES","EACCES","EACCES","ENOENT"]""", result)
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
