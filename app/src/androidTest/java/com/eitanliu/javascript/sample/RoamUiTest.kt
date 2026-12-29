package com.eitanliu.javascript.sample

import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.WebView
import androidx.core.view.descendants
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import com.eitanliu.javascript.sample.pi.roam.RoamViewModel
import com.eitanliu.javascript.sample.pi.update.PiVersions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test
import kotlin.coroutines.resume

class RoamUiTest {
    private suspend fun WebView.script(code: String) = withContext(Dispatchers.Main) {
        suspendCancellableCoroutine { continuation ->
            evaluateJavascript(code) { if (continuation.isActive) continuation.resume(it) }
        }
    }

    private suspend fun WebView.waitFor(expression: String) {
        // 登录页跳转时旧文档的求值回调可能丢失。只重复只读检查，不重复点击。
        val ready = withTimeoutOrNull(30000) {
            while (withTimeoutOrNull(2000) { script("Boolean($expression)") } != "true") delay(100)
            true
        }
        check(ready == true) { "Web page did not reach $expression" }
    }

    private suspend fun ActivityScenario<MainActivity>.awaitPage(model: RoamViewModel): WebView {
        var page: WebView? = null
        while (page == null) {
            onActivity { activity ->
                check(model.failure == null) { model.failure.orEmpty() }
                page = activity.window.decorView.findViewById<ViewGroup>(android.R.id.content)
                    .descendants.filterIsInstance<WebView>().firstOrNull()
            }
            delay(100)
        }
        return checkNotNull(page)
    }

    // 首次安装时重建页面并保留进度，已有版本直接启动，再操作真实账户及偏好面板。
    @Test
    fun interactWithWebPage() = runBlocking {
        val versions = PiVersions(InstrumentationRegistry.getInstrumentation().targetContext)
        val initial = versions.current()
        val needsInstall = versions.local().none { it.version == initial.version }
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var model: RoamViewModel
            scenario.onActivity { activity ->
                model = ViewModelProvider(activity)[RoamViewModel::class.java]
                model.start()
            }
            if (needsInstall) {
                withTimeout(30000) {
                    while (model.progress == null) {
                        check(model.failure == null) { model.failure.orEmpty() }
                        delay(100)
                    }
                }
                scenario.recreate()
                scenario.onActivity { activity ->
                    assertSame(model, ViewModelProvider(activity)[RoamViewModel::class.java])
                }
                withTimeout(1800000) {
                    while (model.progress != null) delay(100)
                }
            }
            withTimeout(90000) {
                val web = scenario.awaitPage(model)
                assertEquals(initial, versions.current())
                assertEquals(initial.version, versions.prepareRoam { error("Unexpected reinstall") }.version)
                web.waitFor("location.pathname === '/' && document.querySelector('main')?.clientHeight > 0")
                web.waitFor("document.querySelector('[data-account]')")
                if (web.script("!!document.querySelector('[data-act-sheet]')") == "true") {
                    scenario.onActivity {
                        web.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ESCAPE))
                        web.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ESCAPE))
                    }
                    web.waitFor("!document.querySelector('[data-act-sheet]')")
                }
                web.script("document.querySelector('[data-account]').click()")
                web.waitFor("document.querySelector('[data-me-section=preferences]')")
                web.script("document.querySelector('[data-me-section=preferences]').click()")
                web.waitFor("document.querySelector('[data-preferences] [data-preference-choice]')")
                scenario.onActivity { model.close() }
            }
        }
        Unit
    }
}
