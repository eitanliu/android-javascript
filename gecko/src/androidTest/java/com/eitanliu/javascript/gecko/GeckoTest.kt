package com.eitanliu.javascript.gecko

import android.app.Instrumentation
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.print.PageRange
import android.print.PrintResult
import android.util.Base64
import android.util.Log
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

@SdkSuppress(minSdkVersion = 30)
class GeckoTest {
    private val instrumentation: Instrumentation = InstrumentationRegistry.getInstrumentation()
    private val args = InstrumentationRegistry.getArguments()
    private val context = instrumentation.targetContext
    private val target = testProvider()
    private val explicit = args.getString("mode", "explicit") == "explicit"
    private val loaded = CompletableFuture<String>()
    private val console = CompletableFuture<ConsoleMessage>()
    private val visits = LinkedBlockingQueue<String>()
    private val denied = CompletableFuture<String>()
    private var activity: TestActivity? = null
    private lateinit var web: WebView
    private lateinit var frame: FrameLayout
    private var started = false
    private var title = ""

    private fun main(block: () -> Unit) = instrumentation.runOnMainSync(block)

    @Before
    fun open() {
        if (explicit && !args.containsKey("mode")) assumeTrue(target.available(context) != null)
        val intent = Intent(context, TestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val host = instrumentation.startActivitySync(intent) as TestActivity
        activity = host
        main {
            val original = WebView.getCurrentWebViewPackage()?.packageName
            val expected = args.getString("expected", original)
            frame = FrameLayout(host)
            host.setContentView(frame)
            web = if (explicit) target.create(host, args.getString("profile", "")) else WebView(host)
            assertEquals(expected, WebView.getCurrentWebViewPackage()?.packageName)
            if (explicit) assertEquals(original, WebView.getCurrentWebViewPackage()?.packageName)
            if (args.getString("mode") == "process") assertEquals(target.packageName, WebViewSelection.active)
            Log.i("GeckoTest", "mode=${args.getString("mode")} package=$original state=${WebViewSelection.state}")
            web.webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    started = true
                }

                override fun onPageFinished(view: WebView, url: String) {
                    visits.offer(url)
                    loaded.complete(url)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (request.url.path != "/blocked") return false
                    denied.complete(request.url.toString())
                    return true
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) loaded.completeExceptionally(AssertionError(error.description))
                }

                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    if (request.url.path != "/intercept") return null
                    val html = "<!doctype html><p id=answer>42</p>"
                    return WebResourceResponse("text/html", "utf-8", html.byteInputStream())
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    loaded.completeExceptionally(AssertionError("Renderer exited"))
                    return true
                }
            }
            web.webChromeClient = object : WebChromeClient() {
                override fun onReceivedTitle(view: WebView, value: String?) {
                    title = value.orEmpty()
                }

                override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                    console.complete(message)
                    return true
                }
            }
            web.settings.javaScriptEnabled = true
            frame.addView(web, FrameLayout.LayoutParams(-1, -1))
        }
    }

    @After
    fun close() {
        main {
            if (::web.isInitialized) {
                frame.removeView(web)
                web.destroy()
            }
            activity?.finish()
        }
    }

    private fun load(body: String) {
        main { web.loadDataWithBaseURL("https://example.invalid/", body, "text/html", "utf-8", null) }
        assertEquals("https://example.invalid/", loaded.get(30, TimeUnit.SECONDS))
        assertTrue(started)
    }

    private fun evaluate(script: String): String {
        val value = CompletableFuture<String>()
        main { web.evaluateJavascript(script) { value.complete(it) } }
        return value.get(15, TimeUnit.SECONDS)
    }

    // 使用真实页面校验 SpiderMonkey、脚本、DOM、标题、进度、重挂载和宿主进程内核。
    @Test
    fun renderAndEvaluate() {
        load("""
            <!doctype html><meta name="viewport" content="width=device-width">
            <title>Gecko page</title>
            <button id="counter" style="font-size:48px" onclick="this.textContent=43">42</button>
            <script>window.value=6*7</script>
        """.trimIndent())
        val agent = evaluate("navigator.userAgent")
        Log.i("GeckoTest", "ua=$agent")
        if (args.getString("mode") == "stock" || args.getString("mode") == "channel") {
            assertTrue(agent, agent.contains("Chrome/"))
            if (args.getString("mode") == "channel") {
                val name = args.getString("expected")
                assertEquals(WebViewSelection.State.CHANNEL, WebViewSelection.state)
                assertEquals(name, WebViewSelection.active)
                assertEquals("WebViewChromiumPrefs_$name", WebViewSelection.preferencesName("WebViewChromiumPrefs"))
                assertEquals("page", WebViewSelection.preferencesName("page"))
                val channel = WebViewChannels.installed(context).single { it.packageName == name }
                assertTrue(agent, agent.contains("Chrome/" + channel.version.substringBefore('.') + "."))
            }
            assertEquals("42", evaluate("window.value"))
            assertEquals("true", evaluate("counter.getBoundingClientRect().width > 0"))
            assertEquals("43", evaluate("counter.click(); Number(counter.textContent)"))
            return
        }
        assertTrue(agent, agent.contains("Firefox/"))
        assertEquals("true", evaluate("CSS.supports('-moz-appearance','none')"))
        assertEquals("42", evaluate("window.value"))
        assertEquals("true", evaluate("document.querySelector('button').getBoundingClientRect().width > 0"))
        assertEquals("43", evaluate("counter.click(); Number(counter.textContent)"))
        main {
            assertEquals(100, web.progress)
            assertEquals("Gecko page", title)
            assertTrue(web.contentHeight > 0)
            frame.removeView(web)
            frame.addView(web)
        }
        assertEquals("43", evaluate("Number(counter.textContent)"))
    }

    // 大于内联消息阈值的 HTML、执行脚本和返回值需完整传输。
    @Test
    fun largeUnicodePayload() {
        val text = "中文".repeat(24000)
        load("<p>$text</p>")
        assertEquals("48000", evaluate("document.querySelector('p').textContent.length"))
        assertEquals("\"$text\"", evaluate("'$text'"))
        assertEquals("null", evaluate("throw new Error('expected')"))
    }

    // 控制台按级别通知 WebChromeClient，焦点链接保留地址、标题和图片信息。
    @Test
    fun consoleAndFocus() {
        load("""
            <a id="anchor" href="target">链接</a>
            <script>console.warn('answer',42);anchor.focus()</script>
        """.trimIndent())
        val log = console.get(5, TimeUnit.SECONDS)
        assertEquals("answer 42", log.message())
        assertEquals(ConsoleMessage.MessageLevel.WARNING, log.messageLevel())
        assertEquals("https://example.invalid/", log.sourceId())
        assertEquals("true", evaluate("document.activeElement===anchor"))
        val location = CompletableFuture<String>()
        main {
            val listener = Handler(Looper.getMainLooper()) {
                location.complete(it.data.getString("url"))
                true
            }
            web.requestFocusNodeHref(listener.obtainMessage())
        }
        assertEquals("https://example.invalid/target", location.get(5, TimeUnit.SECONDS))
    }

    // 归档包含修改后的主文档，不应写入宿主注入的桥接脚本。
    @Test
    fun archiveMainDocument() {
        load("<p id='answer'>41</p>")
        evaluate("answer.textContent='结果 42'")
        val saved = CompletableFuture<String?>()
        main { web.saveWebArchive(context.cacheDir.absolutePath, true) { saved.complete(it) } }
        val file = File(checkNotNull(saved.get(10, TimeUnit.SECONDS)))
        try {
            val source = file.readText()
            assertTrue(source.startsWith("MIME-Version: 1.0"))
            val content = source.substringAfter("Content-Transfer-Encoding: base64\r\n\r\n")
                .substringBefore("\r\n--")
            val html = Base64.decode(content, Base64.DEFAULT).decodeToString()
            assertTrue(html.contains("结果 42"))
            assertFalse(html.contains("window.prompt"))
        } finally {
            file.delete()
        }
    }

    class Bridge {
        @JavascriptInterface
        fun sum(a: Int, b: Int) = a + b

        fun hidden() = "hidden"
    }

    class InputEvents {
        val ready = CompletableFuture<Unit>()
        val focus = CompletableFuture<Unit>()
        val input = CompletableFuture<String>()

        @JavascriptInterface
        fun painted() {
            ready.complete(Unit)
        }

        @JavascriptInterface
        fun focused() {
            focus.complete(Unit)
        }

        @JavascriptInterface
        fun changed(value: String) {
            input.complete(value)
        }
    }

    // 真实触摸进入跨进程页面，随后由系统向聚焦的网页输入框派发键盘事件。
    @Test
    fun touchAndKeyboard() {
        val events = InputEvents()
        main { web.addJavascriptInterface(events, "inputEvents") }
        load("""
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <input id="test" placeholder="Gecko" style="position:fixed;inset:0;width:100%;height:100%;font-size:32px"
              onfocus="setTimeout(()=>inputEvents.focused(), 0)" oninput="setTimeout(()=>inputEvents.changed(this.value),0)">
            <script>
              window.addEventListener('keydown', e => window.lastKey = e.key)
              requestAnimationFrame(() => requestAnimationFrame(() => inputEvents.painted()))
            </script>
        """.trimIndent())
        events.ready.get(5, TimeUnit.SECONDS)
        assertEquals("true", evaluate("test.getBoundingClientRect().width > 0"))
        val center = IntArray(2)
        main {
            web.getLocationOnScreen(center)
            center[0] += web.width / 2
            center[1] += web.height / 2
        }
        instrumentation.waitForIdleSync()
        val automation = instrumentation.uiAutomation
        automation.waitForIdle(300, 4000)
        val down = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val event = MotionEvent.obtain(
                down, SystemClock.uptimeMillis(), action, center[0].toFloat(), center[1].toFloat(), 0,
            )
            try {
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                assertTrue(automation.injectInputEvent(event, true))
            } finally {
                event.recycle()
            }
            if (action == MotionEvent.ACTION_DOWN) {
                // 等待当前触摸序列移交给嵌入窗口，不能在同一帧立刻抬起。
                val transferred = CompletableFuture<Unit>()
                main { web.postOnAnimation { web.postOnAnimation { transferred.complete(Unit) } } }
                transferred.get(2, TimeUnit.SECONDS)
            }
        }
        events.focus.get(5, TimeUnit.SECONDS)
        assertEquals("true", evaluate("document.activeElement===test"))
        val keyboard = CompletableFuture<Unit>()
        main {
            val config = web.resources.configuration
            val hardware = config.keyboard != Configuration.KEYBOARD_NOKEYS &&
                config.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO
            fun waitForKeyboard() {
                if (keyboard.isDone || !web.isAttachedToWindow) return
                if (hardware || web.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true) {
                    keyboard.complete(Unit)
                } else {
                    web.postOnAnimation(::waitForKeyboard)
                }
            }
            waitForKeyboard()
        }
        try {
            keyboard.get(8, TimeUnit.SECONDS)
        } finally {
            keyboard.cancel(false)
        }
        automation.waitForIdle(300, 4000)
        val pressed = SystemClock.uptimeMillis()
        for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
            val key = KeyEvent(
                pressed, SystemClock.uptimeMillis(), action, KeyEvent.KEYCODE_4, 0, 0,
                KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD,
            )
            assertTrue(automation.injectInputEvent(key, true))
        }
        val inserted = try {
            events.input.get(6, TimeUnit.SECONDS)
        } catch (timeout: TimeoutException) {
            val state = evaluate("[document.activeElement.id,window.lastKey,test.value,document.hasFocus()]")
            throw AssertionError("Unexpected input state $state", timeout)
        }
        assertEquals("4", inserted)
        assertEquals("\"4\"", evaluate("document.querySelector('input').value"))
    }

    // 只允许调用明确加注解的宿主接口，移除后不得再触达对象。
    @Test
    fun javascriptInterface() {
        main { web.addJavascriptInterface(Bridge(), "nativeBridge") }
        load("<p>Bridge</p>")
        assertEquals("42", evaluate("nativeBridge.sum(20,22)"))
        assertEquals("\"undefined\"", evaluate("typeof nativeBridge.hidden"))
        main { web.removeJavascriptInterface("nativeBridge") }
        assertEquals("null", evaluate("nativeBridge.sum(20,22)"))
    }

    // 原生工厂使用 AndroidX，显式模式使用实例脚本入口，两者都限制主帧来源。
    @Test
    fun documentStartAndMessages() {
        val received = CompletableFuture<String>()
        main {
            val target = Uri.parse("https://example.invalid")
            val origins = setOf(target.toString())
            val view = web
            if (view is GeckoWebView) {
                view.scripts.addListener("events", origins.toTypedArray()) { _, source, data, _ ->
                    if (source == target) received.complete(data)
                }
                view.scripts.addScript("window.seed=41", origins.toTypedArray())
            } else {
                assertTrue(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
                WebViewCompat.addWebMessageListener(view, "events", origins) { _, msg, origin, isMain, _ ->
                    if (isMain && origin == target) received.complete(msg.data)
                }
                WebViewCompat.addDocumentStartJavaScript(view, "window.seed=41", origins)
            }
        }
        load("<script>events.postMessage(String(window.seed+1))</script>")
        assertEquals("42", received.get(5, TimeUnit.SECONDS))
    }

    // 验证通过原生端口和 MessageChannel 双向收发，并拒绝不匹配的目标来源。
    @Test
    fun webMessagePort() {
        val received = CompletableFuture<String>()
        load("""
            <script>
              window.onmessage = e => {
                if (e.data === 'wrong') window.wrong = true
                if (e.ports.length) e.ports[0].onmessage = x => e.ports[0].postMessage(x.data + '!')
              }
            </script>
        """.trimIndent())
        main {
            web.postWebMessage(WebMessage("wrong"), Uri.parse("https://other.invalid"))
            val ports = web.createWebMessageChannel()
            ports[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
                override fun onMessage(port: WebMessagePort, message: WebMessage) {
                    received.complete(message.data)
                }
            })
            web.postWebMessage(WebMessage("open", arrayOf(ports[1])), Uri.parse("https://example.invalid"))
            ports[0].postMessage(WebMessage("42"))
        }
        assertEquals("42!", received.get(8, TimeUnit.SECONDS))
        assertEquals("\"undefined\"", evaluate("typeof wrong"))
    }

    // 真实回环页面检查网络加载、客户端拦截、前进后退与 Gecko 历史快照。
    @Test
    fun networkHistory() {
        LoopbackSite().use { site ->
            val first = "${site.origin}/first"
            val second = "${site.origin}/second"
            main {
                val view = web
                if (view is GeckoWebView) {
                    view.scripts.addScript("window.seed=42", arrayOf(site.origin))
                } else {
                    WebViewCompat.addDocumentStartJavaScript(view, "window.seed=42", setOf(site.origin))
                }
                web.loadUrl(first, mapOf("X-Example" to "abc"))
            }
            assertEquals(first, loaded.get(20, TimeUnit.SECONDS))
            assertEquals(first, visits.poll())
            assertEquals("\"abc\"", evaluate("header.textContent"))
            assertEquals("42", evaluate("window.initial"))
            evaluate("blocked.click()")
            assertEquals("${site.origin}/blocked", denied.get(5, TimeUnit.SECONDS))
            assertEquals("\"/first\"", evaluate("location.pathname"))
            evaluate("link.click()")
            assertEquals(second, visits.poll(10, TimeUnit.SECONDS))
            assertEquals("\"/second\"", evaluate("location.pathname"))
            assertEquals("42", evaluate("window.initial"))
            val count = evaluate("history.length")
            main {
                val history = web.copyBackForwardList()
                assertTrue("DOM $count, native ${history.currentIndex}/${history.size}", web.canGoBack())
                assertFalse(web.canGoForward())
                web.goBack()
            }
            assertEquals(first, visits.poll(10, TimeUnit.SECONDS))
            main {
                assertTrue(web.canGoForward())
                web.goForward()
            }
            assertEquals(second, visits.poll(10, TimeUnit.SECONDS))
            main {
                val history = web.copyBackForwardList()
                assertTrue("history size ${history.size}", history.size >= 2)
                assertEquals(second, history.currentItem?.url)
            }
            assertFalse(site.requests.contains("/blocked"))
        }
    }

    // 销毁页面后在相同宿主和数据分区重建，确认恢复了 Gecko 历史而非仅重载当前网址。
    @Test
    fun restoreNavigationState() {
        LoopbackSite().use { site ->
            val first = "${site.origin}/first"
            val second = "${site.origin}/second"
            val saved = Bundle()
            main { web.loadUrl(first) }
            assertEquals(first, loaded.get(15, TimeUnit.SECONDS))
            visits.clear()
            main { web.loadUrl(second) }
            assertEquals(second, visits.poll(10, TimeUnit.SECONDS))
            main {
                val host = checkNotNull(activity)
                val previous = checkNotNull(web.saveState(saved))
                assertEquals(second, previous.currentItem?.url)
                assertTrue(previous.size >= 2)
                val client = web.webViewClient
                frame.removeView(web)
                web.destroy()
                web = if (explicit) target.create(host, args.getString("profile", "")) else WebView(host)
                web.webViewClient = client
                web.settings.javaScriptEnabled = true
                frame.addView(web, FrameLayout.LayoutParams(-1, -1))
                assertEquals(second, web.restoreState(saved)?.currentItem?.url)
            }
            assertEquals(second, visits.poll(10, TimeUnit.SECONDS))
            main {
                assertTrue(web.canGoBack())
                web.goBack()
            }
            assertEquals(first, visits.poll(10, TimeUnit.SECONDS))
            assertEquals("\"/first\"", evaluate("location.pathname"))
        }
    }

    // 检查表单数据经宿主网络权限提交，且响应页面支持脚本执行。
    @Test
    fun postForm() {
        LoopbackSite().use { site ->
            val url = "${site.origin}/form"
            main { web.postUrl(url, "value=42".encodeToByteArray()) }
            assertEquals(url, loaded.get(15, TimeUnit.SECONDS))
            assertEquals("\"value=42\"", evaluate("echo.textContent"))
        }
    }

    // 通过原生打印接口导出真实 PDF 并验证取消回调。
    @Test
    fun printDocument() {
        load("<h1>Gecko 42</h1><p>可打印文档</p>")
        val file = File.createTempFile("page", ".pdf", context.cacheDir)
        try {
            val result = PrintResult()
            main {
                val output = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_WRITE_ONLY)
                web.createPrintDocumentAdapter("Gecko").onWrite(
                    arrayOf(PageRange.ALL_PAGES), output, CancellationSignal(), result,
                )
            }
            assertTrue(result.result.get(15, TimeUnit.SECONDS))
            val input = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            PdfRenderer(input).use { assertTrue(it.pageCount > 0) }
            val cancelled = PrintResult()
            main {
                val output = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_WRITE_ONLY)
                web.createPrintDocumentAdapter("Gecko").onWrite(
                    arrayOf(PageRange.ALL_PAGES), output, CancellationSignal().apply { cancel() }, cancelled,
                )
            }
            assertTrue(cancelled.result.isCancelled)
        } finally {
            file.delete()
        }
    }

    // 禁网时拒绝顶层导航，并从源站确认没有收到请求。
    @Test
    fun offlinePage() {
        LoopbackSite().use { site ->
            main { web.settings.blockNetworkLoads = true }
            load("""<a href="${site.origin}/blocked">no</a><img src="${site.origin}/image">""")
            evaluate("document.querySelector('a').click()")
            assertEquals("\"no\"", evaluate("document.querySelector('a').textContent"))
            assertTrue(site.requests.poll(250, TimeUnit.MILLISECONDS) == null)
        }
    }

    // 顶层请求可以由宿主返回内容，在禁网状态下仍然不会向服务器发出请求。
    @Test
    fun interceptedRequest() {
        LoopbackSite().use { site ->
            val location = "${site.origin}/intercept"
            main {
                web.settings.blockNetworkLoads = true
                web.loadUrl(location)
            }
            assertEquals(location, loaded.get(15, TimeUnit.SECONDS))
            assertEquals("42", evaluate("Number(answer.textContent)"))
            assertTrue(site.requests.isEmpty())
        }
    }

    // 检查服务端 Cookie、应用写入与 HttpOnly 隔离，显式模式不接管静态 CookieManager。
    @Test
    fun visibleCookies() {
        LoopbackSite().use { site ->
            val location = "${site.origin}/cookies"
            main {
                if (!explicit) {
                    val manager = CookieManager.getInstance()
                    manager.setCookie(location, "host=41; Path=/")
                    manager.setCookie(location, "hidden=secret; Path=/; HttpOnly")
                    assertTrue(manager.getCookie(location).orEmpty().contains("host=41"))
                }
                web.loadUrl(location)
            }
            assertEquals(location, loaded.get(15, TimeUnit.SECONDS))
            val value = evaluate("document.cookie")
            assertTrue(value, value.contains("server=42"))
            assertFalse(value, value.contains("hidden"))
            if (!explicit) {
                assertTrue(value, value.contains("host=41"))
                main {
                    val cookies = CookieManager.getInstance().getCookie(location).orEmpty()
                    assertTrue(cookies, cookies.contains("server=42"))
                }
            }
            evaluate("document.cookie='host=;Max-Age=0;Path=/';document.cookie='server=;Max-Age=0;Path=/'")
        }
    }

    // 直接加载跨站重定向时，应按最终文档来源安装启动脚本，并能向主框架传递消息端口。
    @Test
    fun redirectUsesFinalOrigin() {
        LoopbackSite().use { destination ->
            val finalUrl = "${destination.origin}/second"
            LoopbackSite(redirectTo = finalUrl).use { site ->
                main {
                    val view = web
                    if (view is GeckoWebView) {
                        view.scripts.addScript("window.seed=41", arrayOf(site.origin))
                        view.scripts.addScript("window.seed=42", arrayOf(destination.origin))
                    } else {
                        WebViewCompat.addDocumentStartJavaScript(view, "window.seed=41", setOf(site.origin))
                        WebViewCompat.addDocumentStartJavaScript(view, "window.seed=42", setOf(destination.origin))
                    }
                    view.loadUrl("${site.origin}/redirect")
                }
                assertEquals(finalUrl, loaded.get(20, TimeUnit.SECONDS))
                assertEquals("42", evaluate("window.initial"))
                val received = CompletableFuture<String>()
                evaluate("window.addEventListener('message', e => e.ports[0].postMessage(document.title))")
                main {
                    val ports = web.createWebMessageChannel()
                    ports[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
                        override fun onMessage(port: WebMessagePort, message: WebMessage) {
                            received.complete(message.data)
                            port.close()
                        }
                    })
                    web.postWebMessage(WebMessage("open", arrayOf(ports[1])), Uri.parse(destination.origin))
                }
                assertEquals("/second", received.get(5, TimeUnit.SECONDS))
            }
        }
    }

    // 导航到另一来源时不保留原文档的启动脚本或消息对象。
    @Test
    fun originBoundary() {
        LoopbackSite().use { first ->
            LoopbackSite().use { second ->
                val location = "${first.origin}/first"
                main {
                    val view = web
                    if (view is GeckoWebView) {
                        view.scripts.addScript("window.seed=41", arrayOf(first.origin))
                        view.scripts.addListener("originBridge", arrayOf(first.origin)) { _, _, _, _ -> }
                    } else {
                        WebViewCompat.addDocumentStartJavaScript(view, "window.seed=41", setOf(first.origin))
                        WebViewCompat.addWebMessageListener(view, "originBridge", setOf(first.origin)) { _, _, _, _, _ -> }
                    }
                    web.loadUrl(location)
                }
                assertEquals(location, loaded.get(15, TimeUnit.SECONDS))
                assertEquals("41", evaluate("window.initial"))
                assertEquals("\"object\"", evaluate("typeof originBridge"))
                visits.clear()
                val other = "${second.origin}/other"
                evaluate("location.href='$other'")
                assertEquals(other, visits.poll(10, TimeUnit.SECONDS))
                assertEquals("0", evaluate("window.initial"))
                assertEquals("\"undefined\"", evaluate("typeof originBridge"))
            }
        }
    }

    // 导航脚本应当遵守执行开关和针对当前页面设置的 UA。
    @Test
    fun settingsAndReload() {
        main {
            web.settings.javaScriptEnabled = false
            web.settings.userAgentString = "WebView Test/1"
        }
        load("<title>static</title><script>document.title='active'</script>")
        assertEquals("static", title)
        assertEquals("null", evaluate("1+1"))
        visits.clear()
        main {
            web.settings.javaScriptEnabled = true
            web.reload()
        }
        assertEquals("https://example.invalid/", visits.poll(10, TimeUnit.SECONDS))
        assertEquals("\"active\"", evaluate("document.title"))
        assertEquals("\"WebView Test/1\"", evaluate("navigator.userAgent"))
    }

    // 跨进程复用同一回环来源，检查指定目录的 Cookie 和 localStorage 隔离与持久性。
    @Test
    fun siteProfile() {
        val port = args.getString("sitePort")?.toIntOrNull()
        assumeTrue(port != null)
        LoopbackSite(checkNotNull(port)).use { site ->
            val location = "${site.origin}/profile"
            main {
                web.settings.domStorageEnabled = true
                web.loadUrl(location)
            }
            assertEquals(location, loaded.get(15, TimeUnit.SECONDS))
            val expected = args.getString("expectData", "")
            val actual = evaluate("[localStorage.test||'',document.cookie].join('|')")
            assertEquals(if (expected.isEmpty()) "\"|\"" else "\"$expected|test=$expected\"", actual)
            val next = args.getString("saveData", "")
            if (next.isEmpty()) {
                evaluate("localStorage.clear();document.cookie='test=;Max-Age=0;Path=/'")
            } else {
                require(next.matches(Regex("[a-z]+")))
                assertEquals("\"$next\"", evaluate(
                    "document.cookie='test=$next;Max-Age=3600;Path=/';localStorage.test='$next'",
                ))
            }
            if (args.getString("mode") == "channel") {
                CookieManager.getInstance().flush()
                // Chromium 没有同步提交 localStorage 的公开 API，仪器进程结束前留出异步写盘时间。
                TimeUnit.SECONDS.sleep(6)
            }
        }
    }
}
