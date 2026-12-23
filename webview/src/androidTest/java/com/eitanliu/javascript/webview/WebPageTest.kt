package com.eitanliu.javascript.webview

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WebPageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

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

    // 页面间不共享全局变量，默认拒绝外部读取，不提供宿主函数。
    @Test
    fun pageIsolation() = runBlocking {
        val first = WebPage.open(context, "<p>test</p>")
        first.use { page ->
            assertEquals("undefined", page.evaluate("typeof host"))
            assertEquals("blocked", page.evaluate("fetch('https://example.org/').then(r => r.ok ? 'ok' : 'blocked', () => 'blocked')"))
            page.evaluate("window.secret = 42")
            WebPage.open(context, "<p>new</p>").use { other ->
                assertEquals("undefined", other.evaluate("typeof secret"))
                assertEquals("true", other.evaluate("document.querySelector('p').textContent === 'new'"))
            }
        }
        assertTrue(runCatching { first.evaluate("1") }.isFailure)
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
