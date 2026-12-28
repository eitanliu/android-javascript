package android.jsruntime.compat

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.file.Files

class SnapshotTest {
    private val expected = mapOf(
        "foo/bar/baz/1.json" to "{\n  \"baz\": 9\n}",
        "2.json" to "{\n  \"foo\": 1,\n  \"bar\": 2\n}",
        "3.txt" to "5",
        "4.txt" to "\"[object Object]424242\"",
        "sample.snapshot" to """
            exports[`sample 1`] = `
            {
              "text": "back\\\\slash"
            }
            `;

            exports[`sample 2`] = `
            TEXT
            `;
        """.trimIndent() + "\n",
    )

    // 对照 Node.js 生成的完整内容。在新会话中重新读取，磁盘复验只授予读取权限。
    @Test
    fun snapshotRoundTrip() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "snapshots").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                for (memory in listOf(true, false)) {
                    var files = emptyMap<String, String>()
                    for (update in listOf(true, false)) {
                        val options = SessionOptions(
                            memoryFileSystem = memory,
                            modules = if (memory) files else emptyMap(),
                            fileAccess = if (memory) null else FileAccess(root, writable = update),
                            timeoutMillis = 15000,
                        )
                        runtime.openSession(options).use { session ->
                            val result = session.execute(script(update))
                            files = Json.parseToJsonElement(result).jsonObject.mapValues { it.value.jsonPrimitive.content }
                            assertEquals("memory=$memory update=$update", expected, files)
                        }
                        if (!memory) {
                            for ((name, value) in expected) assertEquals(name, value, root.resolve(name).readText())
                        }
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
    }

    private fun script(update: Boolean) = """
        if ($update) process.execArgv.push('--test-update-snapshots')
        const { test, snapshot } = require('node:test')
        const fs = require('node:fs/promises')
        const finished = Promise.withResolvers()
        const originalWrite = process.stdout.write
        let tap = ''
        process.stdout.write = chunk => {
          tap += chunk
          if (chunk === '1..4\n') finished.resolve()
          return true
        }
        snapshot.setResolveSnapshotPath(() => 'sample.snapshot')
        test('snapshot file path is created', t => {
          t.assert.fileSnapshot({ baz: 9 }, './foo/bar/baz/1.json')
        })
        test('test with plan', t => {
          t.plan(2)
          t.assert.fileSnapshot({ foo: 1, bar: 2 }, '2.json')
          t.assert.fileSnapshot(5, '3.txt')
        })
        test('custom serializers are supported', t => {
          t.assert.fileSnapshot({ foo: 1 }, '4.txt', {
            serializers: [value => value + '424242', value => JSON.stringify(value)],
          })
        })
        test('sample', t => {
          t.assert.snapshot({ text: "back\\slash" })
          t.assert.snapshot('text', { serializers: [String, s => s.toUpperCase()] })
        })
        await finished.promise
        process.stdout.write = originalWrite
        if (process.exitCode || tap.includes('not ok')) throw new Error(tap)
        const files = {}
        for (const name of ['foo/bar/baz/1.json', '2.json', '3.txt', '4.txt', 'sample.snapshot']) {
          files[name] = await fs.readFile(name, 'utf8')
        }
        files
    """.trimIndent()
}
