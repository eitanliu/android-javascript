package com.eitanliu.javascript.sample.dsh

import android.content.Context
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

/** 每次启动使用一个独立的系统会话。登录地址只交给该页面，关闭后释放本机监听和引擎资源。 */
class DshServer private constructor(
    private val runtime: JavaScriptRuntime,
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

        /** 配置与工作目录独立授权，启动失败或取消时关闭已创建的会话。 */
        suspend fun start(
            context: Context,
            release: DshRelease,
            state: File,
            workspace: File,
            onConsole: (String) -> Unit = {},
        ): DshServer {
            val options = withContext(Dispatchers.IO) {
                val sources = NodeProject.Sources(emptyMap())
                val root = release.directory.canonicalFile
                sources["host.mjs"] = root.resolve("host.mjs").readText()
                sources["android.patch.yml"] = root.resolve("android.patch.yml").readText()
                for (file in root.resolve("node_modules").walkTopDown()) {
                    ensureActive()
                    if (!file.isFile || file.name.startsWith("LICENSE", true) || file.name.startsWith("NOTICE", true)) continue
                    val path = file.relativeTo(root).invariantSeparatorsPath
                    sources.resourceFiles[path] = { file.readBytes() }
                }
                val files = JsonArray(sources.resourceFiles.keys.map(::JsonPrimitive))
                val network = NetworkAccess(setOf("https://api.deepseek.com"))
                SessionOptions(
                    modules = sources,
                    functions = mapOf(
                        "projectFiles" to { files },
                        "modelOrigins" to { args ->
                            val origins = args.single().jsonArray.map { it.jsonPrimitive.content }
                            network.updateOrigins(origins.filter(::allowedOrigin).toSet())
                            JsonNull
                        },
                    ),
                    fileAccess = FileAccess(workspace, writable = true),
                    fileMount = "/workspace",
                    fileMounts = mapOf("/home" to NodeStorage.openSnapshot(state)),
                    preserveMemoryFileCalls = true,
                    processAccess = ProcessAccess(identity = true),
                    useProcessFileOwner = true,
                    useNodeReleaseMetadata = true,
                    networkAccess = network,
                    socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(port = 0))),
                    onConsole = onConsole,
                )
            }
            val runtime = JavaScriptRuntime.connect(context)
            try {
                val session = runtime.openSession(options)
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
                    const { start } = await import('./host.mjs')
                    globalThis.dsh = await start('/workspace', host.modelOrigins)
                    dsh.port
                    """.trimIndent(),
                ).toInt()
                check(session.evaluate("dsh.version") == release.version)
                return DshServer(runtime, session, release.version, port)
            } catch (failure: Throwable) {
                runtime.close()
                throw failure
            }
        }
    }

    suspend fun ownerLink() = session.evaluate("dsh.ownerLink()")

    override fun close() = runtime.close()
}
