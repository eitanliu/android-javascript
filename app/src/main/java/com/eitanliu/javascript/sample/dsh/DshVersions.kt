package com.eitanliu.javascript.sample.dsh

import android.content.Context
import android.jsruntime.storage.NodeStorage
import com.eitanliu.javascript.sample.node.NpmRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

data class DshRelease(val version: String, val directory: File)

data class DshChannel(val latest: String, val next: String?)

enum class DshStep { Resolve, Download, Compile, Verify, Start }

data class DshProgress(val step: DshStep, val completed: Int = 0, val total: Int = 0)

/** 安装和更新共用版本目录。只有完成启动检查的版本可以启用，失败或取消保留原选择和用户数据。 */
class DshVersions(
    context: Context,
    private val root: File = context.noBackupFilesDir.resolve("dsh"),
) {
    private val app = context.applicationContext
    private val npm = NpmRegistry(app)
    private val versions = root.resolve("versions")
    private val selection = root.resolve("selected")
    val state = root.resolve("state.json")

    companion object {
        const val PACKAGE = "@deepseek-ai/dsh"
        private val versionPattern = Regex("""\d+\.\d+\.\d+(?:-[\w.-]+)?""")
        private val changes = Mutex()
    }

    private fun installed(version: String): DshRelease? {
        if (!versionPattern.matches(version)) return null
        val dir = versions.resolve(version)
        if (!dir.resolve("ready").isFile || !dir.resolve("host.mjs").isFile ||
            !dir.resolve("android.patch.yml").isFile ||
            !dir.resolve("node_modules/$PACKAGE/package.json").isFile ||
            !dir.resolve("node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html").isFile
        ) return null
        return DshRelease(version, dir)
    }

    suspend fun current() = withContext(Dispatchers.IO) {
        NodeStorage.Disk.read(selection)?.decodeToString()?.let(::installed)
    }

    suspend fun local() = withContext(Dispatchers.IO) {
        versions.list().orEmpty().mapNotNull(::installed).sortedByDescending { it.directory.lastModified() }
    }

    suspend fun published(): DshChannel {
        val info = npm.metadata(PACKAGE)
        val tags = info.getValue("tags").jsonObject
        val available = info.getValue("versions").jsonObject
        fun version(name: String) = tags[name]?.jsonPrimitive?.content?.takeIf {
            versionPattern.matches(it) && it in available
        }
        val latest = checkNotNull(version("latest"))
        return DshChannel(latest, version("next")?.takeUnless { it == latest })
    }

    suspend fun prepare(progress: (DshProgress) -> Unit = {}): DshRelease {
        current()?.let { return it }
        progress(DshProgress(DshStep.Resolve))
        return activate(published().latest, progress)
    }

    suspend fun activate(version: String, progress: (DshProgress) -> Unit = {}): DshRelease =
        withContext(Dispatchers.IO) {
            changes.withLock {
                require(versionPattern.matches(version))
                val release = installed(version) ?: install(version, progress)
                ensureActive()
                NodeStorage.Disk.write(selection, version.encodeToByteArray())
                release
            }
        }

    private suspend fun install(version: String, progress: (DshProgress) -> Unit): DshRelease {
        check(versions.isDirectory || versions.mkdirs())
        versions.listFiles().orEmpty().filter { it.name.startsWith("install-") }.forEach { it.deleteRecursively() }
        val temporary = Files.createTempDirectory(versions.toPath(), "install-").toFile().canonicalFile
        try {
            progress(DshProgress(DshStep.Resolve))
            val locked = app.assets.open("dsh-install/package-lock.json").bufferedReader().use {
                Json.parseToJsonElement(it.readText()).jsonObject.getValue("packages").jsonObject
            }
            val plan = npm.resolve(mapOf(PACKAGE to version), locked)
            progress(DshProgress(DshStep.Download, 0, plan.size))
            npm.install(temporary, plan) { done, total -> progress(DshProgress(DshStep.Download, done, total)) }
            progress(DshProgress(DshStep.Compile))
            val output = DshCompiler(app, temporary).compile(plan.keys)
            progress(DshProgress(DshStep.Verify))
            val work = temporary.resolve("work").apply { mkdir() }
            DshServer.start(app, DshRelease(version, output), temporary.resolve("test.json"), work).use {
                verify(it)
                it.session.execute("await dsh.close()")
            }
            output.resolve("ready").writeText(version)
            val destination = versions.resolve(version)
            if (destination.exists()) check(destination.renameTo(temporary.resolve("incomplete")))
            check(output.renameTo(destination))
            return DshRelease(version, destination)
        } finally {
            temporary.deleteRecursively()
        }
    }

    private suspend fun verify(server: DshServer) {
        val login = URL(server.ownerLink()).openConnection() as HttpURLConnection
        login.instanceFollowRedirects = false
        val cookie = try {
            check(login.responseCode == 303)
            checkNotNull(login.getHeaderField("Set-Cookie")).substringBefore(';')
        } finally {
            login.disconnect()
        }
        val page = URL("http://127.0.0.1:${server.port}/").openConnection() as HttpURLConnection
        try {
            page.instanceFollowRedirects = false
            page.setRequestProperty("Cookie", cookie)
            check(page.responseCode == 200)
            val html = page.inputStream.bufferedReader().use { it.readText() }
            check("__DSH_BOOT__" in html && "@deepseek-ai/dsh-client-ui-chat" in html)
        } finally {
            page.disconnect()
        }
    }
}
