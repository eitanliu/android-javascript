package com.eitanliu.javascript.sample

import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.WebView
import androidx.core.view.descendants
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import com.eitanliu.javascript.sample.pi.roam.RoamViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Test
import kotlin.coroutines.resume

class RoamUiTest {
    private suspend fun WebView.script(code: String) = withContext(Dispatchers.Main) {
        suspendCancellableCoroutine { continuation ->
            evaluateJavascript(code) { if (continuation.isActive) continuation.resume(it) }
        }
    }

    private suspend fun WebView.waitFor(expression: String) {
        repeat(150) {
            if (script("Boolean($expression)") == "true") return
            delay(100)
        }
        error("Web page did not reach $expression")
    }

    // 在正式页面打开官方网页，等待插件和首页布局就绪，再操作实际账户及偏好面板。
    @Test
    fun interactWithWebPage() = runBlocking {
        withTimeout(90000) {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                lateinit var model: RoamViewModel
                scenario.onActivity { activity ->
                    model = ViewModelProvider(activity)[RoamViewModel::class.java]
                    model.start()
                }
                var page: WebView? = null
                while (page == null) {
                    scenario.onActivity { activity ->
                        check(model.failure == null) { model.failure.orEmpty() }
                        page = activity.window.decorView.findViewById<ViewGroup>(android.R.id.content)
                            .descendants.filterIsInstance<WebView>().firstOrNull()
                    }
                    delay(100)
                }
                val web = checkNotNull(page)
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
