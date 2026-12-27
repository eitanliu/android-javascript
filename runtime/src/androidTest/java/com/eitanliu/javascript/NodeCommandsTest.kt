package com.eitanliu.javascript

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class NodeCommandsTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = Files.createTempDirectory(context.cacheDir.toPath(), "commands-").toFile()
    private val work = root.resolve("project").apply { mkdir() }

    // 只清理独立的测试工作目录。
    @After
    fun removeWork() {
        root.deleteRecursively()
    }

    // 两个真实进程依次改写同一文件。Node 入口、相对路径、切换目录和命令标准流使用同一份工作区。
    @Test
    fun commandCwdAndPipes() = runBlocking {
        work.resolve("input.txt").writeText("host")
        work.resolve("task.mjs").writeText(
            """
            import fs from 'node:fs/promises'
            import { createInterface } from 'node:readline'
            for await (const line of createInterface({ input: process.stdin })) {
              const prior = await fs.readFile('input.txt', 'utf8')
              await fs.writeFile('output.txt', prior + ':' + line)
              process.stdout.write(process.cwd() + ':' + process.argv[2])
              process.chdir('..')
              process.stderr.write(process.cwd() + ':' + await fs.readFile('project/input.txt', 'utf8'))
            }
            """.trimIndent(),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            val commands = NodeCommands(root, "/work")
            val options = SessionOptions(
                childProcessAccess = runtime.scriptProcesses(commands, commands::script),
                timeoutMillis = 20000,
            )
            runtime.openSession(options).use { session ->
                val result = session.execute(
                    """
                    const assert = require('node:assert/strict')
                    const { spawn } = require('node:child_process')
                    const { once } = require('node:events')
                    const { text } = require('node:stream/consumers')
                    const count = () => process.getActiveResourcesInfo().filter(name => name === 'PipeWrap').length
                    const initial = count()
                    const child = spawn('node', ['task.mjs', 'arg'], { cwd: '/work/project' })
                    const closed = once(child, 'close')
                    assert.equal(count(), initial + 3)
                    for (const stream of child.stdio) assert.equal(stream.unref(), stream)
                    assert.equal(count(), initial)
                    for (const stream of child.stdio) assert.equal(stream.ref(), stream)
                    const read = Promise.all([text(child.stdout), text(child.stderr)])
                    child.stdin.end('line\n')
                    const output = await read
                    assert.deepEqual(await closed, [0, null], output[1])
                    assert.deepEqual(output, ['/project:arg', '/:host'])
                    const shell = spawn('sh', ['-c', 'cat output.txt; printf :shell >> output.txt'], { cwd: '/work/project' })
                    const done = once(shell, 'close')
                    const reply = await text(shell.stdout)
                    assert.deepEqual(await done, [0, null])
                    reply
                    """.trimIndent(),
                )
                assertEquals("host:line", result)
                assertEquals("host:line:shell", work.resolve("output.txt").readText())
            }
        }
    }

    // 子脚本只在显式授权后才能运行真实系统命令。失败退出码、错误输出和缺失程序均传回调用者。
    @Test
    fun grantCommandsOnlyToSelectedScripts() = runBlocking {
        JavaScriptRuntime.connect(context).use { runtime ->
            val commands = NodeCommands(root)
            val script = """
                const cp = require('node:child_process')
                try {
                  const reply = cp.spawnSync('sh', ['-c', 'printf failure >&2; exit 7'])
                  const missing = cp.spawnSync('no-such-application-test-command', [])
                  process.stdout.write([reply.status, reply.stderr.toString(), missing.error.code].join(':'))
                } catch (error) {
                  process.stdout.write(error.code)
                }
            """.trimIndent()
            val access = runtime.scriptProcesses { request ->
                ScriptCommand(
                    arguments = request.arguments,
                    modules = mapOf("run.cjs" to script),
                    childProcessAccess = if (request.arguments.last() == "allowed") commands else null,
                )
            }
            runtime.openSession(SessionOptions(childProcessAccess = access, timeoutMillis = 20000)).use { session ->
                val result = session.execute(
                    """
                    const { spawnSync } = require('node:child_process')
                    const one = spawnSync(process.execPath, ['run.cjs', 'denied'])
                    const two = spawnSync(process.execPath, ['run.cjs', 'allowed'])
                    ;[one.stdout.toString(), two.stdout.toString(), two.stderr.toString()]
                    """.trimIndent(),
                )
                assertEquals("""["ERR_ACCESS_DENIED","7:failure:ENOENT",""]""", result)
            }
        }
    }

    // 命令的初始目录不得经挂载前缀或软链接意外越出工作区。
    @Test
    fun rejectForeignCwd() {
        val commands = NodeCommands(work, "/work")
        val request = ChildProcessRequest("sh", listOf("-c", "pwd"), "/work", emptyMap(), false, listOf("ignore", "pipe", "pipe"))
        assertEquals(work.canonicalFile, commands.prepare(request)?.directory())
        Files.createSymbolicLink(work.resolve("out").toPath(), root.toPath())
        for (cwd in listOf("/worker", "/work/..", "/work/out")) {
            assertTrue(runCatching { commands.prepare(request.copy(cwd = cwd)) }.exceptionOrNull() is SecurityException)
        }
    }
}
