package com.eitanliu.javascript.sample

import android.jsruntime.webview.WebPage
import android.view.ViewGroup.LayoutParams
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.dsh.DshServer
import com.eitanliu.javascript.sample.dsh.DshVersions
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.nio.file.Files

class DshUiTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    // 仅在测试专用配置内操作首次使用说明。重开后核对官方设置、默认工作区和会话编辑器。
    @Test
    fun onboardingAndWorkspace() = runBlocking {
        val installed = DshVersions(context).current()
        assumeTrue(installed != null || InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "dsh-web-").toFile()
        val state = root.resolve("state.json")
        val work = root.resolve("work").apply { mkdir() }
        try {
            val release = installed ?: DshVersions(context, root).prepare()
            repeat(2) { index ->
                withTimeout(120000) {
                    DshServer.start(context, release, state, work).use { server ->
                        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                            lateinit var activity: MainActivity
                            scenario.onActivity { activity = it }
                            WebPage.openUrl(activity, server.ownerLink()).use { page ->
                                val web = page.view
                                scenario.onActivity {
                                    it.addContentView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
                                }
                                web.waitFor("location.search === '' && window.__DSH_BOOT__?.entries.length > 0")
                                val dialogs = "Array.from(document.querySelectorAll('[role=dialog][aria-modal=true]'))"
                                if (index == 0) {
                                    val notice = "$dialogs.find(d => d.querySelector('h2') && d.querySelectorAll('button').length === 1)"
                                    web.waitFor("$notice?.querySelector('button:not(:disabled)')")
                                    web.script("$notice.querySelector('button').click()")
                                }
                                val close = "document.querySelector('[role=dialog][aria-modal=true] h2 + button[aria-label]')"
                                web.waitFor("!document.getElementById('root').inert && $close")
                                web.script("$close.click()")
                                val editor = "document.querySelector('[data-composer-session] [data-composer-input]')"
                                web.waitFor("!$close && $editor?.isContentEditable")
                                web.script("$editor.focus()")
                                web.waitFor("document.activeElement === $editor")
                            }
                        }
                        val saved = server.session.execute(
                            """
                            const root = '/home/.dsh/'
                            const fs = require('node:fs')
                            const config = fs.readFileSync(root + 'profiles/web/cordis.patch.yml', 'utf8')
                            const work = JSON.parse(fs.readFileSync(root + 'storages/workspace.json', 'utf8'))
                            ;[config.includes('welcomeNoticeVersion'), work.global.workspaceIds.length]
                            """.trimIndent(),
                        )
                        assertEquals("[true,1]", saved)
                        server.session.execute("await dsh.close()")
                    }
                }
            }
        } finally {
            root.deleteRecursively()
        }
        Unit
    }
}
