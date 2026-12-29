package com.eitanliu.javascript.sample

import android.jsruntime.webview.WebPage
import android.view.ViewGroup.LayoutParams
import android.webkit.WebView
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
import java.util.UUID

class DshUiTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val editor = "document.querySelector('[data-composer-session] [data-composer-input]')"

    private suspend fun WebView.openChat(first: Boolean) {
        waitFor("location.search === '' && window.__DSH_BOOT__?.entries.length > 0")
        if (first) {
            val dialogs = "Array.from(document.querySelectorAll('[role=dialog][aria-modal=true]'))"
            val notice = "$dialogs.find(d => d.querySelector('h2') && d.querySelectorAll('button').length === 1)"
            waitFor("$notice?.querySelector('button:not(:disabled)')")
            script("$notice.querySelector('button').click()")
        }
        val close = "document.querySelector('[role=dialog][aria-modal=true] h2 + button[aria-label]')"
        waitFor("!document.getElementById('root').inert && $editor?.isContentEditable")
        script("$close?.click()")
        waitFor("!$close && $editor?.isContentEditable")
        script("$editor.focus()")
        waitFor("document.activeElement === $editor")
    }

    private suspend fun WebView.sendMessage() {
        val send = "document.querySelector('[data-composer-session] button[aria-busy]:not([aria-haspopup])')"
        script("document.execCommand('insertText', false, 'sample prompt')")
        waitFor("$send && !$send.disabled")
        script("$send.click()")
        waitFor("document.body.innerText.includes('Hello DSH')")
    }

    // 通过官方页面发消息，要求 read 读取提示之外的随机内容，重开后从会话日志核对回执与回复。
    @Test
    fun onboardingAndWorkspace() = runBlocking {
        val installed = DshVersions(context).current()
        assumeTrue(installed != null || InstrumentationRegistry.getArguments().getString("npmLive") == "true")
        val root = Files.createTempDirectory(context.cacheDir.toPath(), "dsh-web-").toFile()
        val state = root.resolve("state.json")
        val work = root.resolve("work").apply { mkdir() }
        val proof = UUID.randomUUID().toString()
        val note = work.resolve("proof.txt")
        val assets = InstrumentationRegistry.getInstrumentation().context.assets
        val messages = assets.open("dsh-messages.mjs").bufferedReader().use { it.readText() }
        try {
            note.writeText(proof)
            val release = installed ?: DshVersions(context, root).prepare()
            repeat(2) { index ->
                withTimeout(120000) {
                    DshServer.start(context, release, state, work).use { server ->
                        server.session.execute("$messages\nglobalThis.peer = await openDshMessages(dsh.ctx, '$proof'); true")
                        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                            lateinit var activity: MainActivity
                            scenario.onActivity { activity = it }
                            WebPage.openUrl(activity, server.ownerLink()).use { page ->
                                val web = page.view
                                scenario.onActivity {
                                    it.addContentView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
                                }
                                web.openChat(index == 0)
                                if (index == 0) web.sendMessage()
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
                        if (index == 0) {
                            assertEquals("true", server.session.evaluate("peer.status()[1]"))
                            assertEquals("[true,true]", server.session.evaluate("peer.tool()"))
                            server.session.execute("await dsh.ctx.sessionPersistence.flush()")
                            check(note.delete())
                        } else {
                            val restored = server.session.execute(
                                """
                                const store = dsh.ctx.sessionPersistence
                                const sessions = await store.list()
                                let found = false
                                for (const {header} of sessions) {
                                  const reader = await store.open(header.id, 'read')
                                  try {
                                    const events = JSON.stringify((await reader.read()).events)
                                    if (events.includes('sample prompt') && events.includes('Hello DSH') &&
                                        events.includes('$proof')) found = true
                                  } finally {
                                    await reader.close()
                                  }
                                }
                                found
                                """.trimIndent(),
                            )
                            assertEquals("true", restored)
                        }
                        server.session.execute("await peer.close()")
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
