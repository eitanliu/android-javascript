package com.eitanliu.javascript.sample

import android.jsruntime.storage.NodeStorage
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.PiChatViewModel
import com.eitanliu.javascript.sample.pi.PiConnection
import com.eitanliu.javascript.sample.pi.PiProtocol
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.PiStorage
import com.eitanliu.javascript.sample.pi.normalized
import com.eitanliu.javascript.sample.pi.roam.RoamServer
import com.eitanliu.javascript.sample.pi.update.PiVersions
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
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
    private val scripts = InstrumentationRegistry.getInstrumentation().context.assets
    private fun script(name: String) = scripts.open(name).bufferedReader().use { it.readText() }

    // MCP 服务仅接收 POST，GET 的 405 说明请求已经到达服务，EACCES 则来自运行库。
    private val checkOrigin = """
        async function checkOrigin(url, enabled) {
          for (let i = 0; i < 100; i++) {
            const actual = await fetch(url).then(async response => {
              await response.text()
              return response.status
            }, error => error.code)
            if (actual === (enabled ? 405 : 'EACCES')) return
            await new Promise(resolve => setTimeout(resolve, 50))
          }
          throw Error('Unexpected MCP permission: ' + enabled)
        }
    """.trimIndent()

    // 首次下载与编译不计入各服务行为的超时。
    @Before
    fun prepareRelease() = runBlocking {
        withTimeout(1800000) { PiVersions(context).prepareRoam() }
        Unit
    }

    // 仅移除本用例创建的服务数据。
    @After
    fun releaseStorage() {
        context.deleteSharedPreferences("test_pi_connection")
        directory.deleteRecursively()
    }

    // 实际机器配置默认启用，项目文件按官方开关生效。Worker 停止后应收回两个来源。
    @Test
    fun workerMcpFileSettings() = runBlocking {
        val home = directory.resolve("home").apply { mkdir() }
        withTimeout(90000) {
            RoamServer.start(context, settings, data, workspace = home).use { server ->
                val result = server.session.execute(
                    """
                    import { McpFilesKind } from './node_modules/@earendil-works/pi-roam/dist/plugins/mcp/files-kind.js'
                    import { McpFileStatus } from './node_modules/@earendil-works/pi-roam/dist/plugins/mcp/file-status.js'
                    ${script("http-mcp.mjs")}
                    ${script("mcp-files.mjs")}
                    $checkOrigin
                    await globalThis.verifyMcpFiles(server, '/home', { McpFilesKind, McpFileStatus }, checkOrigin)
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
                server.session.evaluate("server.close()")
            }
        }
        Unit
    }

    // 在服务运行时用正式接口新增、修改和删除 MCP 服务，直接请求实际回环地址核对授权生效与撤销。
    @Test
    fun changeConfiguredMcpOrigins() = runBlocking {
        val home = directory.resolve("home").apply { mkdir() }
        home.resolve("workspace-mcp.mjs").writeText(script("workspace-mcp.mjs"))
        withTimeout(60000) {
            RoamServer.start(context, settings, data, workspace = home).use { server ->
                val result = server.session.execute(
                    """
                    import { BACKGROUND_CONTEXT as context, withTicks } from '@earendil-works/pi-roam/v1'
                    import { makeThing, People, Things } from '@earendil-works/pi-roam/v1/server'
                    import { McpServerKind } from '@earendil-works/pi-roam/v1/mcp'
                    ${script("http-mcp.mjs")}
                    ${script("mcp-clients.mjs")}
                    $checkOrigin
                    const first = await openTestMcp()
                    const second = await openTestMcp()
                    const transport = service => ({ kind: 'http', url: service.url })
                    try {
                      await checkOrigin(first.url, false)
                      await server.host.root(async root => {
                        const { person, name } = await (await root.get(People, {})).owner({}, root)
                        const things = await root.get(Things, {})
                        const workspace = await things.pi({}, root)
                        const { thing } = await makeThing(things, McpServerKind, {
                          workspace, name: 'Counter', by: { kind: 'person', person },
                          input: { transport: transport(first) },
                        }, root)
                        await checkOrigin(first.url, true)
                        await checkOrigin(second.url, false)
                        await verifyMcpClients('/home', first)
                        await server.host.root(async ctx => {
                          const ref = await ctx.get(McpServerKind.contract, { workspace, thing })
                          await withTicks(ref, 'configure').setTransport({ transport: transport(second) }, ctx)
                          await checkOrigin(second.url, true)
                          await checkOrigin(first.url, false)
                        }, root, { principal: { kind: 'person', person, name } })
                        await things.remove({ thing }, root)
                        await checkOrigin(second.url, false)
                      }, context)
                    } finally {
                      await Promise.all([first.close(), second.close()])
                    }
                    'ok'
                    """.trimIndent(),
                )
                assertEquals("ok", result)
                server.session.evaluate("server.close()")
            }
        }
        Unit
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
                assertTrue(restored.state.connection.sameAs(profile.normalized()))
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
                    const state = name => plugins.find(plugin => plugin.name === name).state
                    ;[plugins.length, state('pi.files'), state('pi.search'), state('pi.context'), workers.length]
                    """.trimIndent(),
                )
                assertEquals("""[44,"loaded","loaded","loaded",29]""", result)
                verifyFiles(server)
                verifySearchIndex(server)
                assertTrue(failures.toString(), failures.isEmpty())
                server.session.evaluate("server.close()")
                assertTrue(data.resolve("roam/server/search.sqlite").length() > 0)
            }
        }
        Unit
    }

    // 在插件创建的索引上通过动态代码同步开库，检查写入触发器、全文检索和事务回滚。
    private suspend fun verifySearchIndex(server: RoamServer) {
        val result = server.session.execute(
            """
            const verify = Function('DatabaseSync', `
              const db = new DatabaseSync('/state/roam/server/search.sqlite')
              try {
                const query = db.prepare('SELECT count(*) n FROM message_search WHERE message_search MATCH ?')
                const hits = () => query.get('jsruntimeprobe').n
                const before = hits()
                db.exec('BEGIN')
                db.prepare('INSERT INTO messages(session,conversation,entry,role,messageAt,text) VALUES(?,?,?,?,?,?)')
                  .run('test', 'test', 1, 'user', 1, 'jsruntimeprobe')
                const during = hits()
                db.exec('ROLLBACK')
                return [before, during, hits()]
              } finally {
                db.close()
              }
            `)
            verify(require('node:sqlite').DatabaseSync)
            """.trimIndent(),
        )
        assertEquals("[0,1,0]", result)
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
