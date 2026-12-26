package com.eitanliu.javascript.sample

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

class RoamTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 同一系统引擎上启动官方服务、经本地套接字执行插件命令，真实请求网页和静态资源。
    @Test
    fun publishedServer() = runBlocking {
        withTimeout(120000) {
            RoamServer.start(context).use { server ->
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
                server.session.evaluate("server.close()")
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

    // 原始 runner 经 fork 和高级序列化 IPC 启动官方 Worker，收到就绪回执后检查重载和退出。
    @Test
    fun startSessionWorker() = runBlocking {
        withTimeout(90000) {
            val failed = AtomicBoolean()
            RoamServer.start(context) { line ->
                if (line.contains("plugins failed") || line.contains("its close did not finish")) failed.set(true)
            }.use { server ->
                val result = server.session.execute(
                    """
                    import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
                    const { runner, session, release } = await server.startWorker('JavaScript')
                    let outcome
                    try {
                      while (runner.state()[session]?.status === 'starting') await new Promise(r => setTimeout(r, 25))
                      const state = runner.state()[session]
                      outcome = state?.status === 'running' ? (await runner.reload(ctx)).hosts.length : state
                    } finally {
                      release()
                      await runner.stop(session)
                    }
                    ;[outcome, runner.state()[session] === undefined]
                    """.trimIndent(),
                )
                assertEquals("[0,true]", result)
                assertTrue(!failed.get())
            }
        }
        Unit
    }
}
