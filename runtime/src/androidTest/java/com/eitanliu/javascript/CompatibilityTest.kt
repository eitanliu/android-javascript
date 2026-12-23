package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.nio.file.Files

@RunWith(Parameterized::class)
class CompatibilityTest(private val script: String) {
    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun scripts(): List<String> {
            val assets = InstrumentationRegistry.getInstrumentation().targetContext.assets
            return listOf("contracts", "host-contracts").flatMap { folder ->
                val files = assets.list(folder).orEmpty().filter { it.endsWith(".js") }
                check(files.isNotEmpty()) { "Missing compatibility tests in $folder" }
                files.sorted().map { "$folder/$it" }
            }
        }
    }

    // 每个模块组都在全新系统沙箱运行与本机脚本测试相同的断言。
    @Test
    fun executeContract() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = context.assets.open(script).bufferedReader().use { it.readText() }
        val reserved = script == "host-contracts/bound-socket.js"
        val root = if (!reserved && script.startsWith("host-contracts/")) {
            Files.createTempDirectory(context.cacheDir.toPath(), "contract").toFile()
        } else null
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(
                    memoryFileSystem = script.startsWith("contracts/parity-memory"),
                    fileAccess = root?.let {
                        FileAccess(it, writable = true, links = true, changeMode = true, changeOwner = true)
                    },
                    socketAccess = if (reserved) SocketAccess(boundSockets = List(2) { ListenEndpoint(0) }) else null,
                )
                runtime.openSession(options).use { session ->
                    assertEquals(script, "ok", session.execute(source))
                }
            }
        } finally {
            root?.deleteRecursively()
        }
    }
}
