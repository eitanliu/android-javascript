package com.eitanliu.javascript.sample.pi.roam

import android.content.Context
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.net.ListenEndpoint
import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.process.NodeCommands
import android.jsruntime.process.ProcessAccess
import android.jsruntime.process.ScriptCommand
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeStorage
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.update.PiProgress
import com.eitanliu.javascript.sample.pi.update.PiRelease
import com.eitanliu.javascript.sample.pi.update.PiVersions
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.File

/** 一个页面独占一个本机服务。一次性登录链接只交给当前 WebView。关闭时释放系统会话和监听端口。 */
class RoamServer private constructor(
    private val runtime: JavaScriptRuntime,
    val session: JavaScriptSession,
    val port: Int,
) : AutoCloseable {
    companion object {
        private const val WORKER = "/node_modules/@earendil-works/pi-roam/dist/worker.js"

        /**
         * 首次使用时安装所选版本。准备完成后调用 onProgress(null) 并启动服务，取消或失败会释放临时资源。
         * Roam 可启动本机程序和工作目录内的 Node 脚本。Shell 具有应用自身权限。
         */
        suspend fun start(
            context: Context,
            settings: PiSettings = PiSettings(context),
            storage: File = File(context.noBackupFilesDir, "pi/roam"),
            files: NodeStorage = NodeStorage.Disk,
            workspace: File? = null,
            release: PiRelease? = null,
            onProgress: (PiProgress?) -> Unit = {},
            onConsole: (String) -> Unit = {},
        ): RoamServer {
            val selected = PiVersions(context).prepareRoam(release, onProgress)
            onProgress(null)
            val profile = settings.synchronize().takeIf { it.model.isNotBlank() }
            val home = workspace ?: Workspace.directory(context)
            val network = profile?.network() ?: NetworkAccess(emptySet())
            val modules = selected.serverModules()
            val worker = selected.workerModules()
            val (directory, commands) = withContext(Dispatchers.IO) {
                FileAccess(home, writable = true, exposeRealPaths = true) to NodeCommands(home, "/home", network)
            }
            val (state, workers, configuration) = withContext(Dispatchers.IO) {
                Triple(
                    files.writableDirectory(storage, links = true, changeMode = true),
                    files.writableDirectory(storage.resolve("roam/workers"), changeMode = true),
                    settings.models.readOnly(),
                )
            }
            val runtime = JavaScriptRuntime.connect(context)
            try {
                val workerCommands = runtime.scriptProcesses(commands, commands::script)
                val children = runtime.scriptProcesses(commands) { request ->
                    if (!request.ipc) return@scriptProcesses commands.script(request)
                    if (request.file != "/android-javascript" || request.arguments != listOf(WORKER) ||
                        !request.detached || request.serialization != "advanced" ||
                        request.stdio != listOf("ignore", "pipe", "pipe", "ipc") || request.cwd != "/"
                    ) return@scriptProcesses null
                    ScriptCommand(
                        arguments = request.arguments,
                        modules = worker,
                        environment = mapOf("HOME" to "/home"),
                        ipc = true,
                        fileAccess = directory,
                        fileMount = "/home",
                        fileMounts = mapOf("/state/roam/workers" to workers),
                        networkAccess = network,
                        childProcessAccess = workerCommands,
                    )
                }
                val options = SessionOptions(
                    modules = modules,
                    fileAccess = directory,
                    fileMount = "/home",
                    fileMounts = mapOf("/state" to state, "/pi" to configuration),
                    synchronousDatabases = setOf("/state/roam/server/search.sqlite"),
                    networkAccess = network,
                    functions = mapOf(
                        "mcpOrigins" to { args ->
                            network.updateOrigins(args.single().jsonArray.map { it.jsonPrimitive.content }.toSet())
                            JsonNull
                        },
                    ),
                    processAccess = ProcessAccess(identity = true),
                    useProcessFileOwner = true,
                    useNodeReleaseMetadata = true,
                    childProcessAccess = children,
                    socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(port = 0))),
                    onConsole = onConsole,
                )
                val session = runtime.openSession(options)
                val port = session.execute(
                    """
                    import { start } from './android.mjs'
                    globalThis.server = await start()
                    server.port
                    """.trimIndent(),
                ).toInt()
                return RoamServer(runtime, session, port)
            } catch (error: Throwable) {
                runtime.close()
                throw error
            }
        }
    }

    suspend fun ownerLink() = session.evaluate("server.owner()")

    override fun close() = runtime.close()
}
