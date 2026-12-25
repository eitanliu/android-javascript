package com.eitanliu.javascript.webview

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.net.IDN
import java.net.URL
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** 在单独的 WebView 打开 HTML 或网址。可将 view 挂到界面，关闭时由本对象移除并销毁。 */
class WebPage private constructor(
    val view: WebView,
    private val timeoutMillis: Long,
    private val evaluator: String,
) : AutoCloseable {
    private val channel = "result_" + UUID.randomUUID().toString().replace("-", "")
    private var loaded = CompletableDeferred<String>()
    private var port: WebMessagePort? = null
    private var initialized = false
    private val closed = AtomicBoolean()
    private val mutex = Mutex()
    private var pending: CompletableDeferred<String>? = null
    private var token = ""

    /** 关闭或渲染进程退出后为 true，此时不能再使用视图或执行脚本。 */
    val isClosed: Boolean get() = closed.get()

    companion object {
        /** 打开本地 HTML，允许加载网络资源和跳转。启动脚本只在初始来源执行，超时或取消会回收视图。 */
        suspend fun open(
            context: Context,
            html: String,
            documentStart: String = "",
            timeoutMillis: Long = 0,
        ): WebPage = openWith(context, PageEngine.System, html, documentStart, timeoutMillis)

        /** 使用指定的页面引擎。timeoutMillis 为 0 时不设超时，加载失败或取消时由 WebPage 销毁视图。 */
        suspend fun openWith(
            context: Context,
            engine: PageEngine,
            html: String,
            documentStart: String = "",
            timeoutMillis: Long = 0,
        ): WebPage {
            val origin = "https://${UUID.randomUUID()}.invalid"
            return create(context, engine, origin, documentStart, timeoutMillis) {
                loadDataWithBaseURL("$origin/", html, "text/html", "utf-8", "$origin/")
            }
        }

        /**
         * 使用宿主的 INTERNET 权限打开 HTTP 或 HTTPS 网址，等待重定向后的主文档加载完成。
         * 启动脚本仅匹配入口来源。默认不设超时，加载失败、超时或取消会销毁视图，成功后由调用方关闭。
         */
        suspend fun openUrl(
            context: Context,
            url: String,
            documentStart: String = "",
            timeoutMillis: Long = 0,
            engine: PageEngine = PageEngine.System,
        ): WebPage {
            val address = url.trim()
            val origin = requireNotNull(webOrigin(address)) { "Expected an HTTP or HTTPS URL" }
            return create(context, engine, origin, documentStart, timeoutMillis) {
                loadUrl(address)
            }
        }

        private fun webOrigin(address: String): String? {
            val url = runCatching { URL(address) }.getOrNull() ?: return null
            if (url.protocol != "http" && url.protocol != "https") return null
            if (url.host.isNullOrBlank() || url.userInfo != null || url.port > 65535) return null
            val host = runCatching { IDN.toASCII(url.host).lowercase() }.getOrNull() ?: return null
            val port = if (url.port < 0 || url.port == url.defaultPort) "" else ":${url.port}"
            return "${url.protocol}://$host$port"
        }

        private suspend fun create(
            context: Context,
            engine: PageEngine,
            origin: String,
            documentStart: String,
            timeoutMillis: Long,
            load: WebView.() -> Unit,
        ): WebPage {
            require(timeoutMillis >= 0)
            val evaluator = withContext(Dispatchers.IO) {
                context.assets.open("javascript/webview/bootstrap.js").bufferedReader().use { it.readText() }
            }
            var page: WebPage? = null
            try {
                return withContext(Dispatchers.Main.immediate) {
                    val created = WebPage(engine.create(context), timeoutMillis, evaluator)
                    page = created
                    created.withPageTimeout {
                        created.prepare(engine, origin, documentStart)
                        created.view.load()
                        created.loaded.await()
                    }
                    created
                }
            } catch (error: Throwable) {
                page?.close()
                throw error
            }
        }
    }

    private suspend fun <T> withPageTimeout(
        block: suspend () -> T
    ): T = if (timeoutMillis == 0L) block() else withTimeout(timeoutMillis) { block() }

    private fun prepare(engine: PageEngine, origin: String, documentStart: String) {
        view.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            javaScriptEnabled = true
            domStorageEnabled = true
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                request.isForMainFrame && webOrigin(request.url.toString()) == null

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (closed.get()) return
                if (loaded.isCompleted) loaded = CompletableDeferred()
                releaseDocument()
                pending?.completeExceptionally(IllegalStateException("Page navigated"))
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (closed.get() || loaded.isCompleted || view.url != url) return
                val current = webOrigin(url)
                if (current == null) fail("Unsupported document URL") else loaded.complete(current)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) fail("WebView ${error.errorCode} (${request.url.scheme}): ${error.description}")
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                // 部分提供程序取消握手后只通知加载结束，不能把证书错误页当成目标文档。
                if (!closed.get() && view.url?.substringBefore('#') == error.url.substringBefore('#')) {
                    fail("WebView $ERROR_FAILED_SSL_HANDSHAKE (https): certificate error ${error.primaryError}")
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                fail("WebView renderer exited")
                return true
            }
        }
        engine.prepare(view, origin, channel, documentStart, ::receive)
    }

    private fun receive(data: String) {
        val result = pending ?: return
        val json = runCatching { JSONObject(data) }.getOrNull() ?: return
        if (json.optString("token") != token) return
        if (json.has("error")) result.completeExceptionally(IllegalStateException(json.optString("error")))
        else result.complete(json.optString("value"))
    }

    /** 等待当前主文档加载和脚本完成值或 Promise。导航中断旧调用，脚本错误保留页面，取消或超时销毁页面。 */
    suspend fun evaluate(source: String): String = run(source, body = false)

    /** 支持 await，默认返回最后一个表达式，也可显式 return。 */
    suspend fun execute(body: String): String = run(body, body = true)

    private suspend fun run(source: String, body: Boolean): String = mutex.withLock {
        withContext(Dispatchers.Main.immediate) {
            check(!closed.get()) { "Page closed" }
            try {
                withPageTimeout {
                    val origin = loaded.await()
                    check(!closed.get()) { "Page closed" }
                    val result = CompletableDeferred<String>()
                    pending = result
                    token = UUID.randomUUID().toString()
                    evaluateInDocument(source, body, origin, result)
                    result.await()
                }
            } catch (cancelled: CancellationException) {
                close()
                throw cancelled
            } finally {
                pending = null
            }
        }
    }

    private fun evaluateInDocument(
        source: String,
        body: Boolean,
        origin: String,
        result: CompletableDeferred<String>,
    ) {
        val code = JSONObject.quote(source)
        val install = if (body && !initialized) {
            initialized = true
            "$evaluator\nwindow.${channel}_execute = scriptBody.execute"
        } else ""
        val expression = if (body) "window.${channel}_execute($code)" else "(0,eval)($code)"
        val receiver = if (port == null) "window.$channel" else "window.${channel}_port"
        val script = """
            (() => {
              $install
              const run = async reply => {
                const send = data => reply.postMessage(JSON.stringify({token:'$token', ...data}))
                try {
                  const value = await $expression
                  send({value: typeof value === 'object' ? JSON.stringify(value) : String(value)})
                } catch (error) {
                  send({error: String(error)})
                }
              }
              const reply = $receiver
              if (reply) {
                run(reply)
                return true
              }
              function connect(event) {
                if (event.data !== '$token' || event.ports.length !== 1) return
                window.removeEventListener('message', connect)
                window.${channel}_port = event.ports[0]
                run(event.ports[0])
              }
              window.addEventListener('message', connect)
              return false
            })()
        """.trimIndent()
        view.evaluateJavascript(script) { status ->
            if (pending !== result || closed.get() || result.isCompleted) return@evaluateJavascript
            when (status) {
                "true" -> Unit
                "false" -> connectDocument(origin, result)
                else -> {
                    initialized = false
                    result.completeExceptionally(IllegalStateException("Could not initialize script evaluator"))
                }
            }
        }
    }

    // 跨来源文档没有入口的消息对象。仅向当前主文档的确切来源交付端口，导航后关闭。
    private fun connectDocument(origin: String, result: CompletableDeferred<String>) {
        try {
            port?.close()
            val (local, remote) = view.createWebMessageChannel()
            port = local
            local.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
                override fun onMessage(port: WebMessagePort, message: WebMessage) {
                    if (port === this@WebPage.port) receive(message.data.orEmpty())
                }
            })
            view.postWebMessage(WebMessage(token, arrayOf(remote)), Uri.parse(origin))
        } catch (error: Exception) {
            releaseDocument()
            result.completeExceptionally(error)
        }
    }

    private fun releaseDocument() {
        port?.close()
        port = null
        initialized = false
    }

    private fun fail(reason: String) {
        val error = IllegalStateException(reason)
        loaded.completeExceptionally(error)
        pending?.completeExceptionally(error)
        close()
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        if (Looper.myLooper() == Looper.getMainLooper()) destroy()
        else Handler(Looper.getMainLooper()).post { destroy() }
    }

    private fun destroy() {
        val error = IllegalStateException("Page closed")
        loaded.completeExceptionally(error)
        pending?.completeExceptionally(error)
        releaseDocument()
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }
}
