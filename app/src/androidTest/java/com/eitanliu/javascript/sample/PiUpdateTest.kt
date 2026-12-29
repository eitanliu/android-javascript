package com.eitanliu.javascript.sample

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.SessionOptions
import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.roam.RoamServer
import com.eitanliu.javascript.sample.pi.update.PiCatalog
import com.eitanliu.javascript.sample.pi.update.PiProgress
import com.eitanliu.javascript.sample.pi.update.PiRelease
import com.eitanliu.javascript.sample.pi.update.PiStep
import com.eitanliu.javascript.sample.pi.update.PiVersions
import com.eitanliu.javascript.sample.pi.update.PiVersionsState
import com.eitanliu.javascript.sample.pi.update.piChoices
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.net.URL
import java.nio.file.Files

class PiUpdateTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val args = InstrumentationRegistry.getArguments()
    private val catalog = PiCatalog(context)

    // SDK 本身不代表已安装 Roam，同版本只展示一次，缺少 Roam 时允许单独安装。
    @Test
    fun distinguishSdkFromRoam() {
        val sdk = PiRelease("1.12.0")
        val installed = PiRelease(sdk.version, context.cacheDir.resolve(sdk.version))
        val available = listOf(sdk.version, "1.11.0")
        val fresh = piChoices(sdk, sdk, emptyList(), available)
        assertEquals(available, fresh.map { it.version })
        assertFalse(fresh.first().hasRoam)
        assertTrue(PiVersionsState(sdk, fresh.first(), fresh).canApply)
        val ready = piChoices(sdk, sdk, listOf(installed), available)
        assertEquals(available, ready.map { it.version })
        assertTrue(ready.first().hasRoam)
        assertFalse(PiVersionsState(sdk, ready.first(), ready).canApply)
        val other = PiRelease("1.11.0", context.cacheDir.resolve("1.11.0"))
        val offline = piChoices(other, sdk, listOf(other))
        assertEquals(sdk, offline.single { it.version == sdk.version }.installed)
    }

    // 取消、失败和尝试选择未安装的版本都保留原选择，重新打开时不会出现半成品。
    @Test
    fun preserveSelectionOnFailure() = runBlocking {
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "pi-rollback-").toFile()
        val name = "test_pi_rollback"
        try {
            val versions = PiVersions(context, root, name)
            val initial = versions.current()
            assertTrue(context.assets.list("pi-roam").isNullOrEmpty())
            assertTrue(context.assets.list("pi-update").isNullOrEmpty())
            assertTrue(context.assets.list("pi-ai/node_modules/@earendil-works/pi-roam").isNullOrEmpty())
            assertTrue("chat.mjs" in initial.sdkModules(context))
            assertTrue(versions.local().isEmpty())
            val cancelled = runCatching {
                versions.prepareRoam { throw CancellationException("cancel") }
            }
            assertTrue(cancelled.exceptionOrNull() is CancellationException)
            val failed = runCatching { versions.install("1.11.0") { error("build interrupted") } }
            assertTrue(failed.isFailure)
            assertFalse(runCatching { versions.select(PiRelease("1.11.0", root)) }.isSuccess)
            assertEquals(initial, PiVersions(context, root, name).current())
            assertTrue(root.list().orEmpty().isEmpty())
        } finally {
            context.deleteSharedPreferences(name)
            root.deleteRecursively()
        }
        Unit
    }

    // 实际安装后重建管理器，验证磁盘版本、默认沙箱、网页及 Worker。回退时仍保留已安装的目录。
    @Test
    fun updateAndReopen() = runBlocking {
        assumeTrue(args.getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "pi-update-").toFile()
        val prefs = "test_pi_versions"
        fun versions() = PiVersions(context, root, prefs)
        try {
            val current = versions()
            val bundled = current.bundled()
            val requested = args.getString("piVersion") ?: bundled.version
            // 缺少 Worker 的同名目录不能作为可用版本，验证通过后由完整安装替换。
            val incomplete = root.resolve(bundled.version)
            for (path in listOf("ready", "pi-ai/chat.mjs", "pi-roam/resources/cache/manifest.json")) {
                val file = incomplete.resolve(path)
                file.parentFile?.mkdirs()
                file.writeText(bundled.version)
            }
            assertTrue(current.local().isEmpty())
            val started = SystemClock.elapsedRealtime()
            var last: PiStep? = null
            val progress: (PiProgress) -> Unit = { event ->
                if (last != event.step || event.completed % 10 == 0 || event.completed == event.total) {
                    val elapsed = SystemClock.elapsedRealtime() - started
                    Log.i("PiUpdateTest", "$requested $elapsed ${event.step} ${event.completed}/${event.total}")
                    last = event.step
                }
            }
            val release = withTimeout(1800000) {
                if (requested == bundled.version) current.prepareRoam(progress = progress)
                else current.install(requested, progress)
            }
            Log.i("PiUpdateTest", "Installed $requested " + (SystemClock.elapsedRealtime() - started))
            assertEquals(PiStep.Verify, last)
            assertEquals(requested, release.version)
            assertEquals(bundled, current.current())
            if (requested == bundled.version) {
                assertEquals(release, versions().prepareRoam { error("Unexpected reinstall") })
            }
            val directory = checkNotNull(release.directory)
            val manifest = directory.resolve("pi-roam/resources/cache/manifest.json")
            val data = Json.parseToJsonElement(manifest.readText()).jsonObject
            Log.i("PiUpdateTest", "Native esbuild: " + data.getValue("native"))
            val pages = data.getValue("base").jsonObject.getValue("files").jsonArray
            val scripts = directory.resolve("pi-roam/resources/cache/facets").listFiles().orEmpty()
            Log.i("PiUpdateTest", "Artifacts ${scripts.size} ${pages.size} " + data.getValue("base").jsonObject["hash"])
            assertTrue(scripts.isNotEmpty() && pages.isNotEmpty())
            current.select(release)
            val active = versions().current()
            assertEquals(release, active)
            assertEquals(release, current.install(requested) { error("Already installed") })
            assertEquals(active, versions().prepareRoam { error("Unexpected reinstall") })
            val options = SessionOptions(modules = active.sdkModules(context))
            JavaScriptRuntime.connect(context).use { runtime ->
                runtime.openSession(options).use { session ->
                    val result = session.execute(
                        """
                        import { fauxProvider } from '@earendil-works/pi-ai'
                        import { lookup } from './lookup.mjs'
                        import { codeModeDemo } from './codemode.mjs'
                        const model = await lookup(fauxProvider(), 'openai', 'gpt-4o-mini')
                        const completed = await codeModeDemo()
                        ;[model, completed]
                        """.trimIndent(),
                    )
                    check(result.contains(requested) && result.contains("42")) { result.take(200) }
                }
            }
            val state = root.resolve("check")
            val profile = PiSettings(context, prefs + "_roam", state)
            val home = state.resolve("work").apply { mkdirs() }
            RoamServer.start(context, profile, state.resolve("roam"), workspace = home, release = active).use { server ->
                assertTrue(URL("http://127.0.0.1:${server.port}/").readText().contains("Pi Roam"))
                val result = server.session.execute(
                    """
                    const { runner, session, release } = await server.startWorker('Version check')
                    try {
                      while (runner.state()[session]?.status === 'starting') await new Promise(r => setTimeout(r, 25))
                      if (runner.state()[session]?.status !== 'running') throw Error('Worker failed to start')
                    } finally {
                      release()
                      await runner.stop(session)
                    }
                    await server.close()
                    'running'
                    """.trimIndent(),
                )
                assertEquals("running", result)
            }
            current.select(bundled)
            assertEquals(bundled, versions().current())
            assertTrue(release in versions().local())
        } finally {
            context.deleteSharedPreferences(prefs)
            context.deleteSharedPreferences(prefs + "_roam")
            root.deleteRecursively()
        }
        Unit
    }

    // 使用真实 npm 源下载选中版本的依赖树，只清理本次解包目录。
    @Test
    fun resolvePublishedVersion() = runBlocking {
        assumeTrue(args.getString("npmLive") == "true")
        val versions = catalog.versions()
        val version = args.getString("piVersion") ?: versions.first()
        assertTrue(version in versions)
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "catalog-").toFile()
        try {
            val packages = catalog.dependencies(version)
            Log.i("PiUpdateTest", "Resolved $version: " + packages.size)
            catalog.npm.install(root, packages) { done, total ->
                if (done % 20 == 0 || done == total) Log.i("PiUpdateTest", "Downloaded $done/$total")
            }
            assertTrue(root.resolve("node_modules/@earendil-works/pi-roam/dist/worker.js").isFile)
        } finally {
            root.deleteRecursively()
        }
        Unit
    }
}
