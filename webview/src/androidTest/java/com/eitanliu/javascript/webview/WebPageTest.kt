package com.eitanliu.javascript.webview

import android.app.Activity
import android.content.Intent
import android.os.SystemClock
import android.view.MotionEvent
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageTestActivity : Activity()

class WebPageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private suspend fun WebPage.awaitUrl(url: String) = withTimeout(10000) {
        withContext(Dispatchers.Main) {
            while (view.url != url) delay(20)
        }
    }

    // 启动脚本应早于文档脚本，可访问 DOM 和事件，异步结果可回传。
    @Test
    fun documentAndEvents() = runBlocking {
        val html = """
            <button id="test">0</button>
            <script>
              const button = document.getElementById('test')
              button.textContent = String(window.seed)
              button.onclick = () => button.textContent = Number(button.textContent) + 1
            </script>
        """.trimIndent()
        WebPage.open(context, html, "window.seed = 41").use { page ->
            assertEquals("41", page.evaluate("document.querySelector('button').textContent"))
            assertEquals("42", page.execute(
                """
                document.querySelector('button').click()
                await new Promise(resolve => setTimeout(resolve, 5))
                document.body.querySelector('#test').innerText
                """.trimIndent(),
            ))
            assertEquals("""{"n":42}""", page.evaluate("Promise.resolve({n:42})"))
            assertEquals("42", page.execute("return 42"))
            assertTrue(runCatching { page.evaluate("throw Error('oops')") }.exceptionOrNull()?.message?.contains("oops") == true)
            assertEquals("42", page.evaluate("6 * 7"))
        }
    }

    // 本地页面使用不同的来源，不能共享全局变量、宿主函数或文件读取权限。
    @Test
    fun pageIsolation() = runBlocking {
        val first = WebPage.open(context, "<p>test</p>")
        first.use { page ->
            assertEquals("undefined", page.evaluate("typeof host"))
            val origin = page.evaluate("location.origin")
            withContext(Dispatchers.Main) {
                assertFalse(page.view.settings.allowFileAccess)
                assertFalse(page.view.settings.allowContentAccess)
            }
            page.evaluate("window.secret = 42")
            WebPage.open(context, "<p>new</p>").use { other ->
                assertTrue(origin != other.evaluate("location.origin"))
                assertEquals("undefined", other.evaluate("typeof secret"))
                assertEquals("true", other.evaluate("document.querySelector('p').textContent === 'new'"))
            }
        }
        assertTrue(runCatching { first.evaluate("1") }.isFailure)
    }

    // 本地页面可以加载外部脚本、发起请求并点击链接，跨站后不再注入原来源的启动脚本。
    @Test
    fun localPageLoadsResourcesAndFollowsLinks() = runBlocking {
        PageSite().use { site ->
            val html = """
                <script src="${site.origin}/asset.js"></script>
                <a href="${site.origin}/start">Open</a>
            """.trimIndent()
            WebPage.open(context, html, "window.seed = 41", timeoutMillis = 10000).use { page ->
                assertEquals("42", page.evaluate("loadedAsset"))
                assertEquals("42", page.execute("await (await fetch('${site.origin}/value')).text()"))
                page.execute("document.querySelector('a').click()")
                page.awaitUrl("${site.origin}/start")
                assertEquals("[0,42]", page.execute("[initial, loadedAsset]"))
                assertEquals("undefined", page.evaluate("typeof host"))
                assertEquals("42", page.execute("await Promise.resolve(6 * 7)"))
            }
        }
    }

    // 直接加载网址并跟随重定向，验证同源启动脚本、相对地址、片段、存储和后退。
    @Test
    fun openUrlAndNavigate() = runBlocking {
        PageSite().use { site ->
            WebPage.openUrl(context, "${site.origin}/redirect", "window.seed = 41", 10000).use { page ->
                assertEquals("/start", page.evaluate("document.title"))
                assertEquals("[41,42]", page.execute("[initial, loadedAsset]"))
                page.execute("localStorage.setItem('test','saved'); document.querySelector('a').click()")
                page.awaitUrl("${site.origin}/next?x=1#part")
                assertEquals("""[41,"#part","saved"]""", page.execute("[initial, location.hash, localStorage.getItem('test')]"))
                assertEquals("2", page.evaluate("history.length"))
                page.evaluate("history.back()")
                page.awaitUrl("${site.origin}/start")
                assertEquals("/start", page.execute("document.title"))
            }
        }
    }

    // 用触摸事件点击真实链接，原生后退需要返回本地 HTML 并恢复当前文档的脚本能力。
    @Test
    fun touchLinkAndGoBack() = runBlocking {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(context, PageTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent)
        try {
            PageSite().use { site ->
                val html = """
                    <title>Local</title>
                    <a href="${site.origin}/start" style="position:fixed;inset:0">Open</a>
                """.trimIndent()
                WebPage.open(activity, html, timeoutMillis = 10000).use { page ->
                    val local = withContext(Dispatchers.Main) {
                        activity.setContentView(page.view)
                        checkNotNull(page.view.url)
                    }
                    page.execute("await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                    val center = IntArray(2)
                    withContext(Dispatchers.Main) {
                        page.view.getLocationOnScreen(center)
                        center[0] += page.view.width / 2
                        center[1] += page.view.height / 2
                    }
                    val down = SystemClock.uptimeMillis()
                    for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                        val event = MotionEvent.obtain(
                            down, SystemClock.uptimeMillis(), action, center[0].toFloat(), center[1].toFloat(), 0,
                        )
                        try {
                            instrumentation.sendPointerSync(event)
                        } finally {
                            event.recycle()
                        }
                    }
                    page.awaitUrl("${site.origin}/start")
                    assertEquals("/start", page.execute("document.title"))
                    withContext(Dispatchers.Main) {
                        assertTrue(page.view.canGoBack())
                        page.view.goBack()
                    }
                    page.awaitUrl(local)
                    assertEquals("Local", page.execute("document.title"))
                }
            }
        } finally {
            withContext(Dispatchers.Main) { activity.finish() }
        }
    }

    // 请求跨来源重定向后只使用最终文档，重复跳转不能复用失效的结果端口。
    @Test
    fun redirectedOriginCanReturnPromises() = runBlocking {
        PageSite().use { destination ->
            PageSite("${destination.origin}/start").use { site ->
                WebPage.openUrl(context, "${site.origin}/redirect", "window.seed = 41", 10000).use { page ->
                    assertEquals(destination.origin, page.evaluate("location.origin"))
                    assertEquals("0", page.execute("await Promise.resolve(initial)"))
                    page.evaluate("document.querySelector('a').click()")
                    page.awaitUrl("${destination.origin}/next?x=1#part")
                    assertEquals("42", page.execute("await (await fetch('/value')).text()"))
                }
            }
        }
    }

    // 导航使旧文档内挂起的调用立即失败，不销毁视图或把旧结果送到新文档。
    @Test
    fun navigationInterruptsPreviousScript() = runBlocking {
        PageSite().use { site ->
            WebPage.open(context, "<p>old</p>", timeoutMillis = 10000).use { page ->
                val error = runCatching {
                    page.execute("location.href = '${site.origin}/start'; await new Promise(() => {})")
                }.exceptionOrNull()
                assertEquals("Page navigated", error?.message)
                assertEquals("/start", page.evaluate("Promise.resolve(document.title)"))
            }
        }
    }

    // 网页入口不把本地 URI、可执行伪协议或无主机地址交给 WebView。
    @Test
    fun rejectNonWebUrls() = runBlocking {
        for (url in listOf("file:///tmp/test", "content://local/test", "javascript:1", "https://", "/relative")) {
            assertTrue(runCatching { WebPage.openUrl(context, url).close() }.exceptionOrNull() is IllegalArgumentException)
        }
    }

    // 取消等待中的页面脚本后旧页面失效，异步结果不进入新页面。
    @Test
    fun cancellationDisposesPage() = runBlocking {
        WebPage.open(context, "<p>before</p>").use { page ->
            val pending = async(start = CoroutineStart.UNDISPATCHED) {
                page.execute("await new Promise(resolve => setTimeout(resolve, 5000)); 'old'")
            }
            delay(100)
            pending.cancelAndJoin()
            assertTrue(runCatching { page.evaluate("document.title") }.isFailure)
        }
        WebPage.open(context, "<title>after</title>").use { page ->
            assertEquals("after", page.evaluate("document.title"))
        }
    }

    // 未完成的 Promise 超时后，原页面不可复用。
    @Test
    fun timeoutClosesPage() = runBlocking {
        WebPage.open(context, "<p>test</p>", timeoutMillis = 1500).use { page ->
            val error = runCatching { page.evaluate("new Promise(() => {})") }.exceptionOrNull()
            assertTrue(error is TimeoutCancellationException)
            assertTrue(runCatching { page.evaluate("1") }.isFailure)
        }
    }
}
