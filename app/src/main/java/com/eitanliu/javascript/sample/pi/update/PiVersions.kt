package com.eitanliu.javascript.sample.pi.update

import android.content.Context
import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.storage.FileAccess
import com.eitanliu.javascript.sample.node.Esbuild
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.roam.RoamServer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.nio.file.Files

/** 默认 SDK 从 APK 读取。Roam 的服务、Worker 和资源始终来自同一个安装目录。 */
data class PiRelease(val version: String, val directory: File? = null) {
    suspend fun sdkModules(context: Context): NodeProject.Sources {
        val files = directory?.let { NodeProject.load(it.resolve("pi-ai")) } ?: NodeProject.load(context.assets, "pi-ai")
        return files as NodeProject.Sources
    }

    suspend fun workerModules() = NodeProject.load(checkNotNull(directory).resolve("pi-roam/worker"))

    suspend fun serverModules(): NodeProject.Sources = withContext(Dispatchers.IO) {
        val root = checkNotNull(directory).resolve("pi-roam").canonicalFile
        val files = NodeProject.load(root.resolve("modules")) as NodeProject.Sources
        fun read(name: String): ByteArray {
            val file = root.resolve(name)
            require(file.canonicalFile == file && file.startsWith(root))
            return file.readBytes()
        }
        val index = Json.parseToJsonElement(read("resources.json").decodeToString()).jsonArray
        for (entry in index) {
            val name = entry.jsonPrimitive.content
            files.resourceFiles[name] = { read("resources/$name") }
        }
        files
    }
}

/** 发行目录与连接、工作区和会话分开保存。下载与编译失败或取消时，不改变已选择的版本。 */
class PiVersions(
    context: Context,
    private val root: File = context.noBackupFilesDir.resolve("pi/versions/sqlite-native-wasm"),
    private val preferencesName: String = "pi_versions",
) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)
    private val catalog = PiCatalog(app)

    companion object {
        private val changes = Mutex()
    }

    suspend fun bundled() = withContext(Dispatchers.IO) {
        val path = "pi-ai/node_modules/" + PiCatalog.AI + "/package.json"
        val manifest = app.assets.open(path).bufferedReader().use { Json.parseToJsonElement(it.readText()) }
        PiRelease(manifest.jsonObject.getValue("version").jsonPrimitive.content)
    }

    private fun installed(version: String): PiRelease? {
        if (!PiCatalog.stable.matches(version)) return null
        val home = root.resolve(version)
        if (!home.resolve("ready").isFile || !home.resolve("pi-ai/chat.mjs").isFile ||
            !home.resolve("pi-roam/modules/android.mjs").isFile ||
            !home.resolve("pi-roam/worker/node_modules/${PiCatalog.ROAM}/dist/worker.js").isFile ||
            !home.resolve("pi-roam/resources.json").isFile ||
            !home.resolve("pi-roam/resources/cache/manifest.json").isFile
        ) return null
        return PiRelease(version, home)
    }

    suspend fun current(): PiRelease = withContext(Dispatchers.IO) {
        preferences.getString("version", null)?.let(::installed) ?: bundled()
    }

    /** 首次打开 Roam 才安装与当前 SDK 同版的程序，保留原来的 SDK 选择。 */
    suspend fun prepareRoam(release: PiRelease? = null, progress: (PiProgress) -> Unit = {}): PiRelease {
        val selected = release ?: current()
        return if (selected.directory != null) selected else install(selected.version, progress)
    }

    suspend fun local(): List<PiRelease> = withContext(Dispatchers.IO) {
        root.list().orEmpty().mapNotNull(::installed)
    }

    suspend fun published() = catalog.versions()

    /** 已安装的版本可直接重用。新版本先在临时工作区内启动测试，再以一次目录改名交付。 */
    suspend fun install(version: String, progress: (PiProgress) -> Unit = {}): PiRelease =
        withContext(Dispatchers.IO) {
            changes.withLock {
                require(PiCatalog.stable.matches(version))
                installed(version)?.let { return@withLock it }
                check(root.isDirectory || root.mkdirs())
                // 同一进程内串行安装。上次被系统终止时留下的临时目录不会被当成可用版本。
                root.listFiles().orEmpty().filter { it.name.startsWith("install-") }.forEach { it.deleteRecursively() }
                val temporary = Files.createTempDirectory(root.toPath(), "install-").toFile().canonicalFile
                try {
                    progress(PiProgress(PiStep.Sources))
                    val scripts = catalog.sources.scripts()
                    progress(PiProgress(PiStep.Resolve))
                    val packages = catalog.dependencies(version)
                    progress(PiProgress(PiStep.Download, 0, packages.size))
                    catalog.npm.install(temporary, packages) { count, total ->
                        progress(PiProgress(PiStep.Download, count, total))
                    }
                    progress(PiProgress(PiStep.Compiler))
                    val esbuild = packages.getValue("node_modules/esbuild").jsonObject.getValue("version").jsonPrimitive.content
                    val compiler = Esbuild.prepare(app, esbuild)
                    PiCompiler(app, temporary, compiler, scripts, progress).compile(version, packages)
                    val output = temporary.resolve("release")
                    progress(PiProgress(PiStep.Verify))
                    validate(PiRelease(version, output), temporary.resolve("validation"))
                    currentCoroutineContext().ensureActive()
                    output.resolve("ready").writeText(version)
                    output.resolve("packages.json").writeText(packages.toString())
                    val destination = root.resolve(version)
                    // 同名但缺少入口的旧目录在新版本验证成功后才移出，随临时目录清理。
                    if (destination.exists()) check(destination.renameTo(temporary.resolve("incomplete")))
                    check(output.renameTo(destination))
                    PiRelease(version, destination)
                } finally {
                    temporary.deleteRecursively()
                }
            }
        }

    /** 只有成功校验过的本地版本或随包版本可以启用。持久化成功后新打开的三个入口共用同一选择。 */
    suspend fun select(release: PiRelease) = withContext(Dispatchers.IO) {
        changes.withLock {
            if (release.directory == null) require(release == bundled())
            else require(release == installed(release.version))
            currentCoroutineContext().ensureActive()
            check(preferences.edit().putString("version", release.directory?.name).commit())
        }
    }

    private suspend fun validate(release: PiRelease, root: File) {
        val home = root.resolve("home")
        check(home.mkdirs())
        val options = SessionOptions(
            modules = release.sdkModules(app),
            fileAccess = FileAccess(home, writable = true),
        )
        JavaScriptRuntime.connect(app).use { runtime ->
            runtime.openSession(options).use { session ->
                val version = session.execute(
                    """
                    import { PI_AI_VERSION } from '@earendil-works/pi-ai'
                    import { quickStart } from './quick-start.mjs'
                    import { codeModeDemo } from './codemode.mjs'
                    const answer = await quickStart('ready')
                    if (answer.status !== 'done' || answer.text !== 'Echo · ready') throw Error('Durable startup failed')
                    const demo = await codeModeDemo()
                    if (demo.status !== 'done' || demo.answer !== '42') throw Error('Code Mode startup failed')
                    PI_AI_VERSION
                    """.trimIndent(),
                )
                check(version == release.version)
            }
        }
        val validation = preferencesName + "_validation"
        try {
            val settings = PiSettings(app, validation, root)
            RoamServer.start(app, settings, root.resolve("state"), workspace = home, release = release).use { server ->
                check(server.session.evaluate("server.version") == release.version)
                val response = server.session.execute(
                    """
                    const { plugins } = await server.command('plugin-list')
                    if (!plugins.some(plugin => plugin.name === 'pi.sign-in')) throw Error('Missing sign-in plugin')
                    await server.owner()
                    const { runner, session, release } = await server.startWorker('Version check')
                    try {
                      while (runner.state()[session]?.status === 'starting') await new Promise(resolve => setTimeout(resolve, 25))
                      if (runner.state()[session]?.status !== 'running') throw Error('Worker startup failed')
                    } finally {
                      release()
                      await runner.stop(session)
                    }
                    await server.close()
                    'ready'
                    """.trimIndent(),
                )
                check(response == "ready")
            }
        } finally {
            app.deleteSharedPreferences(validation)
        }
    }
}
