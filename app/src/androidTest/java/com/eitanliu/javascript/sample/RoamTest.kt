package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.NodeStorage
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean

class RoamTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val directory = Files.createTempDirectory(context.cacheDir.toPath(), "roam-test-").toFile()
    private val settings = PiSettings(context, "test_pi_connection", directory)
    private val data = directory.resolve("state")

    // 仅移除本用例创建的服务数据。
    @After
    fun releaseStorage() {
        context.deleteSharedPreferences("test_pi_connection")
        directory.deleteRecursively()
    }

    // 从同一份 Android 配置恢复三个入口，通过官方模型账户取得鉴权结果，只回报匹配状态。
    @Test
    fun inheritSavedModel() = runBlocking {
        try {
            for (protocol in PiProtocol.entries) {
                val profile = PiConnection("https://api.example.com/v1", "!sample\$KEY", "example-model", protocol)
                val first = PiChatViewModel()
                first.save(settings, profile)
                val restored = PiChatViewModel()
                restored.restore(settings)
                assertTrue(restored.state.connection.sameAs(profile))
                assertTrue(restored.durable.connection === restored.state.connection)
                withTimeout(30000) {
                    RoamServer.start(context, settings, data).use { server ->
                        val check = server.session.execute(
                            """
                            import { endpoint } from './endpoint.mjs'
                            const cfg = ${profile.fields()}
                            await server.verifyConnection({ ...cfg, baseUrl: endpoint(cfg.baseUrl, cfg.api) })
                            """.trimIndent(),
                        )
                        assertEquals("true", check)
                        server.session.evaluate("server.close()")
                    }
                }
            }
        } finally {
            settings.save(null)
        }
        assertTrue(settings.read().apiKey.isEmpty())
    }

    // 同一系统引擎上启动官方服务、经本地套接字执行插件命令，真实请求网页和静态资源。
    @Test
    fun publishedServer() = runBlocking {
        withTimeout(120000) {
            val failures = StringBuffer()
            RoamServer.start(context, settings, data) { line ->
                if (line.startsWith("Roam:")) failures.appendLine(line.take(160))
            }.use { server ->
                val origin = "http://127.0.0.1:${server.port}"
                assertTrue(server.ownerLink().startsWith("$origin/"))
                val page = URL("$origin/").readText()
                assertTrue(page.contains("Pi Roam"))
                assertTrue(URL("$origin/manifest.webmanifest").readText().contains("Pi Roam"))
                val result = server.session.execute(
                    """
                    const { plugins } = await server.command('plugin-list')
                    const workers = await server.workerScripts()
                    ;[plugins.length, plugins.some(p => p.name === 'pi.files'), workers.length]
                    """.trimIndent(),
                )
                assertEquals("[44,true,29]", result)
                verifyFiles(server)
                assertTrue(failures.toString(), failures.isEmpty())
                server.session.evaluate("server.close()")
                assertTrue(data.resolve("roam/server/search.sqlite").length() > 0)
            }
        }
        Unit
    }

    private suspend fun verifyFiles(server: RoamServer) {
        val file = File.createTempFile("roam-", ".txt", Workspace.directory(context))
        try {
            file.writeText("from Android")
            val entered = server.session.execute(
                """
                import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/server'
                import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
                const env = new NodeExecutionEnv({ cwd: process.env.HOME })
                const initial = await env.readTextFile('${file.name}', ctx)
                if (!initial.ok) throw initial.error
                const changed = await env.writeFile('${file.name}', 'from Roam', ctx)
                if (!changed.ok) throw changed.error
                initial.value
                """.trimIndent(),
            )
            assertEquals("from Android", entered)
            assertEquals("from Roam", file.readText())
            file.writeText("live")
            assertEquals("live", server.session.execute("require('fs').readFileSync('/home/${file.name}', 'utf8')"))
            val plugin = server.session.execute(
                """
                await server.withFiles(async (files, ctx) => {
                  const path = '/home/${file.name}'
                  const { text } = await files.read({ path }, ctx)
                  await files.makeFolder({ path: path + '.dir' }, ctx)
                  return text
                })
                """.trimIndent(),
            )
            assertEquals("live", plugin)
            assertTrue(File(file.path + ".dir").isDirectory)
        } finally {
            File(file.path + ".dir").delete()
            file.delete()
        }
    }

    // 临时授权跨服务重开，工作目录仍是实盘，数据库不写入应用目录。
    @Test
    fun temporarySessionWorker() = runBlocking {
        val files = NodeStorage(PiStorage.Memory)
        checkWorkerStorage(files)
        assertTrue(!data.exists())
    }

    // 新建和重开同一会话都必须收到官方 Worker 就绪回执，并能重载和退出。
    @Test
    fun startSessionWorker() = runBlocking {
        checkWorkerStorage(NodeStorage.Disk)
    }

    private suspend fun checkWorkerStorage(files: NodeStorage) {
        withTimeout(90000) {
            val failed = AtomicBoolean()
            suspend fun checkWorker(id: String? = null) = RoamServer.start(context, settings, data, files) { line ->
                if (line.contains("plugins failed") || line.contains("its close did not finish")) failed.set(true)
            }.use { server ->
                val result = server.session.execute(
                    """
                    import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
                    const id = ${JsonPrimitive(id)}
                    const { runner, session, release } = await (id ? server.openWorker(id) : server.startWorker('JavaScript'))
                    try {
                      while (runner.state()[session]?.status === 'starting') await new Promise(r => setTimeout(r, 25))
                      if (runner.state()[session]?.status !== 'running') throw Error('Worker failed to start')
                      if ((await runner.reload(ctx)).hosts.length !== 0) throw Error('Unexpected Worker reload')
                    } finally {
                      release()
                      await runner.stop(session)
                    }
                    if (runner.state()[session] !== undefined) throw Error('Worker shutdown failed')
                    session
                    """.trimIndent(),
                )
                assertTrue(!failed.get())
                server.session.evaluate("server.close()")
                result
            }
            val sessionId = checkWorker()
            assertTrue(files.read(data.resolve("roam/workers/$sessionId/store.sqlite"))?.isNotEmpty() == true)
            assertEquals(sessionId, checkWorker(sessionId))
        }
    }
}
