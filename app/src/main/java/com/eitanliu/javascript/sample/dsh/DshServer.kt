package com.eitanliu.javascript.sample.dsh

import android.content.Context
import android.jsruntime.HostFunction
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.net.URI
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption

/** 每次启动使用一个独立的系统会话。登录地址只交给该页面，关闭后释放本机监听和引擎资源。 */
class DshServer private constructor(
    private val runtime: JavaScriptRuntime,
    private val dataLock: FileChannel,
    val session: JavaScriptSession,
    val version: String,
    val port: Int,
) : AutoCloseable {
    companion object {
        private val localHosts = setOf("127.0.0.1", "localhost", "::1", "10.0.2.2")

        private fun allowedOrigin(value: String): Boolean {
            val url = URI(value)
            val host = url.host?.removeSurrounding("[", "]") ?: return false
            return url.scheme == "https" || url.scheme == "http" && host in localHosts
        }

        /**
         * 配置与工作目录独立授权，启动失败或取消时关闭已创建的会话。
         * functions 只向当前系统会话提供宿主回调，默认不附加。回调不覆盖项目文件和模型来源接口。
         */
        suspend fun start(
            context: Context,
            release: DshRelease,
            state: File,
            workspace: File,
            functions: Map<String, HostFunction> = emptyMap(),
            onConsole: (String) -> Unit = {},
        ): DshServer {
            val runtime = JavaScriptRuntime.connect(context)
            var lock: FileChannel? = null
            try {
                val guard = withContext(Dispatchers.IO) {
                    // 内存卷内的锁仅属于本次启动。独占快照旁的锁文件，避免另一进程打开过期视图。
                    val path = state.toPath().resolveSibling(state.name + ".lock")
                    val channel = FileChannel.open(path, StandardOpenOption.CREATE, StandardOpenOption.WRITE)
                    lock = channel
                    checkNotNull(channel.tryLock()) { "DSH data is in use" }
                    channel
                }
                val session = runtime.openSession(options(release, state, workspace, functions, onConsole))
                val port = session.execute(
                    """
                    process.env.HOME = '/home'
                    process.env.DSH_HOME = '/home/.dsh'
                    process.env.DSH_TELEMETRY_DISABLED = '1'
                    const fs = require('node:fs/promises')
                    const files = await host.projectFiles()
                    for (let i = 0; i < files.length; i += 16) {
                      await Promise.all(files.slice(i, i + 16).map(path => fs.readFile('/' + path)))
                    }
                    const old = '/home/.dsh/.credentials.yaml'
                    const migrate = require('node:fs').existsSync(old)
                    if (migrate) {
                      const { writeFileAtomic } = await import('@deepseek-ai/dsh-atomic-write')
                      const path = '/config/.credentials.yaml'
                      const data = await fs.readFile(old)
                      const existing = await fs.readFile(path).catch(error => {
                        if (error.code !== 'ENOENT') throw error
                      })
                      if (!existing) await writeFileAtomic(path, data, { mode: 0o600, dirMode: 0o700 })
                      else if (!existing.equals(data)) throw Error('Conflicting credential files')
                    }
                    require('node:module').registerHooks({
                      resolve(name, context, next) {
                        if (name === '@deepseek-ai/node-addon-system/flock') {
                          return { url: 'file:///memory-lock.mjs', shortCircuit: true }
                        }
                        return next(name, context)
                      },
                    })
                    const { start } = await import('./host.mjs')
                    globalThis.dsh = await start('/workspace', host.modelOrigins)
                    if (migrate) await fs.unlink(old)
                    dsh.port
                    """.trimIndent(),
                ).toInt()
                check(session.evaluate("dsh.version") == release.version)
                return DshServer(runtime, guard, session, release.version, port)
            } catch (failure: Throwable) {
                try {
                    runtime.close()
                } finally {
                    lock?.close()
                }
                throw failure
            }
        }

        private suspend fun options(
            release: DshRelease,
            state: File,
            workspace: File,
            functions: Map<String, HostFunction>,
            onConsole: (String) -> Unit,
        ) = withContext(Dispatchers.IO) {
            val sources = NodeProject.Sources(emptyMap())
            val root = release.directory.canonicalFile
            sources["memory-lock.mjs"] = "export const tryLockExclusive = host.tryLockExclusive"
            sources["host.mjs"] = root.resolve("host.mjs").readText()
            // 存储位置由宿主决定，已安装的版本也使用同一个官方凭据目录。
            val config = state.resolveSibling("config")
            check(config.isDirectory || config.mkdirs())
            sources["android.patch.yml"] = root.resolve("android.patch.yml").readText() + """

                - id: credentials
                  config:
                    dshHome: /config
            """.trimIndent()
            for (file in root.resolve("node_modules").walkTopDown()) {
                ensureActive()
                if (!file.isFile || file.name.startsWith("LICENSE", true) || file.name.startsWith("NOTICE", true)) continue
                val path = file.relativeTo(root).invariantSeparatorsPath
                sources.resourceFiles[path] = { file.readBytes() }
            }
            val files = JsonArray(sources.resourceFiles.keys.map(::JsonPrimitive))
            val network = NetworkAccess(setOf("https://api.deepseek.com"), retryDefaultTlsSite = true)
            SessionOptions(
                modules = sources,
                functions = functions + mapOf<String, HostFunction>(
                    "projectFiles" to { files },
                    "modelOrigins" to { args ->
                        val origins = args.single().jsonArray.map { it.jsonPrimitive.content }
                        network.updateOrigins(origins.filter(::allowedOrigin).toSet())
                        JsonNull
                    },
                ),
                fileAccess = FileAccess(workspace, writable = true),
                fileMount = "/workspace",
                fileMounts = mapOf(
                    "/home" to NodeStorage.openSnapshot(state),
                    "/config" to FileAccess(config, writable = true),
                ),
                preserveMemoryFileCalls = true,
                memoryFileLocks = true,
                processAccess = ProcessAccess(identity = true),
                useProcessFileOwner = true,
                useNodeReleaseMetadata = true,
                networkAccess = network,
                socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(port = 0))),
                onConsole = onConsole,
            )
        }
    }

    suspend fun ownerLink() = session.evaluate("dsh.ownerLink()")

    /** 等待官方会话日志和配置提交，失败或取消时仍释放引擎和进程锁。 */
    suspend fun stop() {
        try {
            session.execute("await dsh.close()")
        } finally {
            close()
        }
    }

    override fun close() {
        try {
            runtime.close()
        } finally {
            dataLock.close()
        }
    }
}
