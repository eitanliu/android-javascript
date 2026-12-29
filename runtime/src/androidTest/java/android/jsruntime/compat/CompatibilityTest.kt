package android.jsruntime.compat

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.SocketEndpoint
import android.jsruntime.net.Transport
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.storage.FileAccess
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.net.InetAddress
import java.nio.file.Files

@RunWith(Parameterized::class)
class CompatibilityTest(private val script: String, private val memory: Boolean) {
    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}, memory={1}")
        fun scripts(): List<Array<Any>> {
            val assets = InstrumentationRegistry.getInstrumentation().targetContext.assets
            return listOf("contracts", "host-contracts").flatMap { folder ->
                val files = assets.list(folder).orEmpty().filter { it.endsWith(".js") }
                check(files.isNotEmpty()) { "Missing compatibility tests in $folder" }
                files.sorted().flatMap { name ->
                    val modes = when {
                        name.startsWith("parity-memory") -> listOf(true)
                        name.startsWith("parity-") || name in setOf(
                            "bound-socket.js", "process-query.js", "udp-sync.js", "file-streams.js",
                            "indirect-files.js", "glob.js", "timestamps.js", "child-commands.js",
                        ) ->
                            listOf(false, true)
                        else -> listOf(false)
                    }
                    modes.map { arrayOf<Any>("$folder/$name", it) }
                }
            }
        }
    }

    // 每个模块组都在全新系统沙箱运行与本机脚本测试相同的断言。
    @Test
    fun executeContract() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val source = context.assets.open(script).bufferedReader().use { it.readText() }
        val reserved = script == "host-contracts/bound-socket.js"
        val process = script == "host-contracts/process-query.js"
        val datagram = script == "host-contracts/udp-sync.js"
        val commands = script == "host-contracts/child-commands.js"
        val inspectorResource = script == "host-contracts/parity-inspector-network-resource.js"
        val root = if (commands || !memory && !reserved && !process && !datagram && !inspectorResource && script.startsWith("host-contracts/")) {
            Files.createTempDirectory(context.cacheDir.toPath(), "contract").toFile()
        } else null
        try {
            JavaScriptRuntime.connect(context).use { runtime ->
                val options = SessionOptions(
                    pseudoTerminal = script in setOf("host-contracts/parity-tty-loopback.js", "host-contracts/parity-tty-cancel.js"),
                    allowWorkerInspector = if (script == "host-contracts/parity-inspector-worker.js") {
                        { worker -> worker.evaluate }
                    } else null,
                    timeoutMillis = if (script.endsWith("parity-x509.js")) 45_000 else 10_000,
                    memoryFileSystem = memory,
                    coverageDirectory = if (script == "host-contracts/parity-memory-v8-coverage.js") "coverage" else null,
                    fileAccess = root?.takeUnless { memory }?.let {
                        FileAccess(it, writable = true, links = true, changeMode = true, changeOwner = true)
                    },
                    socketAccess = when {
                        reserved -> SocketAccess(boundSockets = List(4) { ListenEndpoint(0) })
                        datagram -> SocketAccess(
                            endpoints = setOf(SocketEndpoint("127.0.0.1", 7, Transport.UDP)),
                            datagramListeners = setOf(ListenEndpoint(0), ListenEndpoint(0, "::1")),
                            multicastGroups = setOf(InetAddress.getByName("239.255.42.17"), InetAddress.getByName("ff02::123")),
                        )
                        else -> null
                    },
                    processAccess = ProcessAccess(identity = process, resources = process),
                    childProcessAccess = if (commands) {
                        ChildProcessAccess { command ->
                            val allowed = when (command.file) {
                                "cat" -> command.arguments.isEmpty()
                                "sleep" -> command.arguments == listOf("5")
                                "sh", "/system/bin/sh" -> command.arguments in listOf(
                                    listOf("-c", "printf done"),
                                    listOf("-c", "printf out; printf err >&2; exit 3"),
                                )
                                else -> false
                            }
                            if (!allowed || command.environment.isNotEmpty()) return@ChildProcessAccess null
                            val executable = "/system/bin/" + command.file.substringAfterLast('/')
                            ProcessBuilder(listOf(executable) + command.arguments).directory(root).apply {
                                environment().clear()
                            }
                        }
                    } else null,
                )
                runtime.openSession(options).use { session ->
                    if (script == "host-contracts/parity-inspector-protocol.js") {
                        session.execute("process.execArgv.push('--experimental-network-inspection', '--experimental-storage-inspection')")
                    } else if (inspectorResource) {
                        session.execute("process.execArgv.push('--experimental-inspector-network-resource')")
                    }
                    assertEquals(script, "ok", session.execute(source))
                }
            }
        } finally {
            root?.deleteRecursively()
        }
    }
}
