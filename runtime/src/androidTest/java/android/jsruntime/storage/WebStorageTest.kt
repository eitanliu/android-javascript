package android.jsruntime.storage

import android.jsruntime.JavaScriptExitException
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.util.concurrent.atomic.AtomicInteger

class WebStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun exchangeRoot(): File {
        val root = File(context.cacheDir.canonicalFile, "web-storage-exchange")
        require(root.mkdir() || Files.isDirectory(root.toPath(), NOFOLLOW_LINKS))
        return root
    }

    private fun options(file: File) = SessionOptions(
        experimentalWebStorage = true,
        localStorageFile = file,
    )

    private fun withFixture(block: suspend (JavaScriptRuntime, File) -> Unit) = runBlocking(Dispatchers.IO) {
        val directory = Files.createTempDirectory(exchangeRoot().toPath(), "session-").toFile()
        try {
            JavaScriptRuntime.connect(context).use { runtime -> block(runtime, directory.resolve("android.db")) }
        } finally {
            directory.deleteRecursively()
        }
    }

    // 只启用实验开关不授予文件访问。各隔离会话的 sessionStorage 独立保存同名键。
    @Test
    fun separateSessionsWithoutFile() = runBlocking(Dispatchers.IO) {
        JavaScriptRuntime.connect(context).use { runtime ->
            runtime.openSession().use { session ->
                assertEquals(
                    "undefined,undefined,undefined",
                    session.execute("return [typeof Storage, typeof sessionStorage, typeof localStorage].join(',')"),
                )
            }
            val enabled = SessionOptions(experimentalWebStorage = true)
            runtime.openSession(enabled).use { first ->
                first.execute(
                    """
                    const assert = require('node:assert/strict')
                    assert.throws(() => globalThis.localStorage, { code: 'ERR_INVALID_ARG_VALUE' })
                    sessionStorage.setItem('same', 'first')
                    """.trimIndent(),
                )
                runtime.openSession(enabled).use { second ->
                    assertEquals("0", second.execute("return sessionStorage.length"))
                    second.execute("sessionStorage.setItem('same', 'second')")
                    assertEquals("second", second.execute("return sessionStorage.getItem('same')"))
                    assertEquals("first", first.execute("return sessionStorage.getItem('same')"))
                }
            }
        }
    }

    // 只跨会话保留 localStorage，空键、NUL 和代理码元均应原样读回。清空后的结果也须持久化。
    @Test
    fun reopenAndClear() = withFixture { runtime, file ->
        assertThrows(IllegalArgumentException::class.java) { SessionOptions(localStorageFile = file) }
        assertTrue(Files.notExists(file.toPath(), NOFOLLOW_LINKS))
        runtime.openSession(options(file)).use { session ->
            session.execute(
                """
                localStorage.setItem('', '空键')
                localStorage.setItem('同\0名', '值\0😀\ud800')
                sessionStorage.setItem('', '临时')
                """.trimIndent(),
            )
        }
        assertTrue(file.isFile)
        runtime.openSession(options(file)).use { session ->
            session.execute(
                """
                const assert = require('node:assert/strict')
                assert.equal(sessionStorage.length, 0)
                assert.equal(localStorage.length, 2)
                assert.equal(localStorage.getItem(''), '空键')
                assert.equal(localStorage.getItem('同\0名'), '值\0😀\ud800')
                localStorage.clear()
                """.trimIndent(),
            )
        }
        runtime.openSession(options(file)).use { session ->
            assertEquals("0", session.execute("return localStorage.length"))
        }
    }

    // 损坏的输入必须报错并保留原字节，不能自行删除后重建。
    @Test
    fun preserveMalformedFile() = withFixture { runtime, file ->
        val bytes = ByteArray(4096) { 0x41 }
        file.writeBytes(bytes)
        val failure = runCatching {
            runtime.openSession(options(file)).use { session -> session.execute("return localStorage.length") }
        }.exceptionOrNull()
        if (failure is CancellationException) throw failure
        assertTrue(failure.toString(), generateSequence(failure) { it.cause }.any {
            it.message?.contains("localStorage") == true
        })
        assertArrayEquals(bytes, file.readBytes())
    }

    // 在另一会话提交时继续使用本次求值的视图。下次读取能同时看到两端对不同键的修改。
    @Test
    fun storageAcrossSessions() = withFixture { runtime, file ->
        runtime.openSession(options(file)).use { peer ->
            val first = options(file).copy(functions = mapOf(
                "commitPeer" to {
                    peer.execute("localStorage.setItem('peer', 'two')")
                    JsonNull
                },
            ))
            runtime.openSession(first).use { session ->
                assertEquals("null", session.execute(
                    """
                    globalThis.view = localStorage
                    view.setItem('own', 'one')
                    await host.commitPeer()
                    return view.getItem('peer')
                    """.trimIndent(),
                ))
                assertEquals("""[true,"one","two"]""", session.execute("return [view === localStorage, view.own, view.peer]"))
                assertEquals("one", peer.execute("localStorage.own"))
                peer.execute("localStorage.removeItem('own')")
                assertEquals("undefined", session.execute("view.own"))
            }
        }
    }

    // 两个独立会话首次写同一文件，先同时完成空快照读取，再并发提交不同的键。
    @Test
    fun concurrentFirstCommit() = withFixture { runtime, file ->
        val ready = AtomicInteger()
        val both = CompletableDeferred<Unit>()
        val access = options(file).copy(functions = mapOf(
            "barrier" to {
                if (ready.incrementAndGet() == 2) both.complete(Unit)
                both.await()
                JsonNull
            },
        ))
        withTimeout(15000) {
            coroutineScope {
                listOf("one", "two").map { key ->
                    async {
                        runtime.openSession(access).use { session ->
                            session.execute("await host.barrier(); localStorage.setItem('$key', 'saved')")
                        }
                    }
                }.awaitAll()
            }
        }
        runtime.openSession(options(file)).use { session ->
            assertEquals("""["saved","saved"]""", session.execute("return [localStorage.one, localStorage.two]"))
        }
    }

    // 正常进程退出前先提交已完成的同步写入，原始退出状态仍由会话交付。
    @Test
    fun localStorageOnExit() = withFixture { runtime, file ->
        runtime.openSession(options(file)).use { session ->
            val failure = runCatching {
                session.execute("localStorage.name = 'saved'; process.exit(7)")
            }.exceptionOrNull() as JavaScriptExitException
            assertEquals(7, failure.exitCode)
        }
        runtime.openSession(options(file)).use { session ->
            assertEquals("saved", session.execute("localStorage.name"))
        }
    }

    // 当前视图可写，但另一会话先提交了接近配额的值。事务中第二笔失败时，第一笔也不能落盘。
    @Test
    fun failedCommitDoesNotReplaceFile() = withFixture { runtime, file ->
        runtime.openSession(options(file)).use { peer ->
            val first = options(file).copy(functions = mapOf(
                "fill" to {
                    peer.execute("localStorage.setItem('a', 'x'.repeat(5 * 1024 * 1024 - 4))")
                    JsonNull
                },
            ))
            runtime.openSession(first).use { session ->
                val failure = runCatching {
                    session.execute(
                        """
                        localStorage.setItem('b', '1')
                        localStorage.setItem('c', '2')
                        await host.fill()
                        """.trimIndent(),
                    )
                }.exceptionOrNull()
                if (failure is CancellationException) throw failure
                assertTrue(failure.toString(), generateSequence(failure) { it.cause }.any {
                    it.message?.contains("exceeded the quota") == true
                })
                assertEquals("""[1,5242876,null,null]""", session.execute(
                    "return [localStorage.length, localStorage.a.length, localStorage.getItem('b'), localStorage.getItem('c')]",
                ))
            }
        }
    }

    // 仅处理控制端为本轮准备的目录。会话关闭后重开验证，再将两份文件原地留给 Node 独立读取。
    @Test
    fun exchangeWithNode() = runBlocking(Dispatchers.IO) {
        val argument = InstrumentationRegistry.getArguments().getString("webStorageExchange")
        assumeTrue("No Web Storage exchange fixture", argument != null)
        val name = requireNotNull(argument)
        require(name.isNotBlank() && name != "." && name != ".." && name.none { it == '/' || it == '\\' || it == '\u0000' })
        val directory = exchangeRoot().resolve(name)
        require(Files.isDirectory(directory.toPath(), NOFOLLOW_LINKS))
        val node = directory.resolve("node.db")
        val android = directory.resolve("android.db")
        val update = directory.resolve("update.cjs")
        val create = directory.resolve("create.cjs")
        for (input in listOf(node, update, create)) require(Files.isRegularFile(input.toPath(), NOFOLLOW_LINKS))
        require(Files.notExists(android.toPath(), NOFOLLOW_LINKS))
        JavaScriptRuntime.connect(context).use { runtime ->
            for ((file, script) in listOf(node to update, android to create)) {
                runtime.openSession(options(file)).use { session ->
                    assertEquals("ok", session.execute(script.readText()))
                }
                assertTrue(file.isFile)
                runtime.openSession(options(file)).use { session ->
                    assertEquals("ok", session.execute(checkExchange))
                }
            }
        }
    }

    private val checkExchange = """
        const assert = require('node:assert/strict')
        const store = globalThis.localStorage
        assert.equal(store.length, 5)
        assert.equal(store.getItem(''), '空键😀')
        assert.equal(store.getItem('同名'), '')
        assert.equal(store.getItem('同名\0尾'), '更新\0🐈')
        assert.equal(store.getItem('新增\0🐈'), '已写入')
        assert.equal(store.getItem('删除'), null)
        assert.ok(store.getItem('大值') === '乙🐈\0字'.repeat(262145))
        return 'ok'
    """.trimIndent()
}
