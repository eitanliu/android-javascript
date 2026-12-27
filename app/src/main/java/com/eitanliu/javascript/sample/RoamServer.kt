package com.eitanliu.javascript.sample

import android.content.Context
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.JavaScriptSession
import com.eitanliu.javascript.ListenEndpoint
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.NodeStorage
import com.eitanliu.javascript.ProcessAccess
import com.eitanliu.javascript.ScriptCommand
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.SocketAccess
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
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

        suspend fun start(
            context: Context,
            connection: PiConnection = PiConnection(),
            storage: File = File(context.noBackupFilesDir, "pi/roam"),
            files: NodeStorage = NodeStorage.Disk,
            workspace: FileAccess? = null,
            onConsole: (String) -> Unit = {},
        ): RoamServer {
            val profile = connection.takeIf { it.model.isNotBlank() }
            val network = profile?.network()
            val assets = context.assets
            val modules = NodeProject.load(assets, "pi-roam/modules") as NodeProject.Sources
            withContext(Dispatchers.IO) {
                val index = assets.open("pi-roam/resources.json").bufferedReader().use { it.readText() }
                for (entry in Json.parseToJsonElement(index).jsonArray) {
                    val name = entry.jsonPrimitive.content
                    modules.resourceFiles[name] = { assets.open("pi-roam/resources/$name").use { it.readBytes() } }
                }
            }
            val worker = NodeProject.load(assets, "pi-roam/worker")
            val directory = workspace ?: Workspace.access(context)
            val (state, workers) = withContext(Dispatchers.IO) {
                files.writableDirectory(storage, links = true, changeMode = true) to
                    files.writableDirectory(storage.resolve("roam/workers"), changeMode = true)
            }
            val runtime = JavaScriptRuntime.connect(context)
            try {
                val children = runtime.scriptProcesses { request ->
                    if (request.file != "/android-javascript" || request.arguments != listOf(WORKER) ||
                        !request.ipc || !request.detached || request.serialization != "advanced" ||
                        request.stdio != listOf("ignore", "pipe", "pipe", "ipc") || request.cwd != "/"
                    ) return@scriptProcesses null
                    ScriptCommand(
                        arguments = request.arguments,
                        modules = worker,
                        environment = mapOf("HOME" to "/home"),
                        ipc = true,
                        memoryFileSystem = true,
                        fileAccess = directory,
                        fileMount = "/home",
                        fileMounts = mapOf("/state/roam/workers" to workers),
                        networkAccess = network,
                    )
                }
                val options = SessionOptions(
                    modules = modules,
                    memoryFileSystem = true,
                    fileAccess = directory,
                    fileMount = "/home",
                    fileMounts = mapOf("/state" to state),
                    synchronousDatabases = setOf("/state/roam/server/search.sqlite"),
                    networkAccess = network,
                    functions = mapOf("profile" to { profile?.fields() ?: JsonNull }),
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
                    globalThis.server = await start(await host.profile())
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
