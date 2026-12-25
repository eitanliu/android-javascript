package com.eitanliu.javascript.webview

import android.content.Context
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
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
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/** 在单独的 WebView 运行宿主提供的可信 HTML。可将 view 挂到界面，关闭时由本对象移除并销毁。 */
class WebPage private constructor(
    val view: WebView,
    private val timeoutMillis: Long,
) : AutoCloseable {
    private val origin = "https://${UUID.randomUUID()}.invalid"
    private val channel = "result_" + UUID.randomUUID().toString().replace("-", "")
    private val loaded = CompletableDeferred<Unit>()
    private val closed = AtomicBoolean()
    private val mutex = Mutex()
    private var pending: CompletableDeferred<String>? = null
    private var token = ""

    companion object {
        /** 启动脚本在页面脚本之前执行。默认不设超时。加载失败、显式超时或取消会回收新建的 WebView。 */
        suspend fun open(
            context: Context,
            html: String,
            documentStart: String = "",
            timeoutMillis: Long = 0,
        ): WebPage = openWith(context, PageEngine.System, html, documentStart, timeoutMillis)

        /** 使用指定的可信页面实现，timeoutMillis 为 0 时不设超时，失败或取消时由 WebPage 销毁视图。 */
        suspend fun openWith(
            context: Context,
            engine: PageEngine,
            html: String,
            documentStart: String = "",
            timeoutMillis: Long = 0,
        ): WebPage {
            require(timeoutMillis >= 0)
            val evaluator = withContext(Dispatchers.IO) {
                context.assets.open("javascript/webview/bootstrap.js").bufferedReader().use { it.readText() }
            }
            var page: WebPage? = null
            try {
                return withContext(Dispatchers.Main.immediate) {
                    val created = WebPage(engine.create(context), timeoutMillis)
                    page = created
                    created.withPageTimeout {
                        created.load(engine, html, documentStart)
                        created.loaded.await()
                        created.installEvaluator(evaluator)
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

    private suspend fun installEvaluator(source: String) {
        val ready = CompletableDeferred<Boolean>()
        val script = """
            (() => {
              $source
              window.${channel}_execute = scriptBody.execute
              return true
            })()
        """.trimIndent()
        view.evaluateJavascript(script) { ready.complete(it == "true") }
        check(ready.await()) { "Could not initialize script evaluator" }
    }

    private fun load(engine: PageEngine, html: String, documentStart: String) {
        view.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            javaScriptEnabled = true
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (request.url.scheme == "data" || request.url.toString() == "$origin/") return null
                return WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), null)
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (loaded.isCompleted || url != "$origin/") fail("Unexpected navigation")
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (url == "$origin/") loaded.complete(Unit)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) fail("WebView ${error.errorCode} (${request.url.scheme}): ${error.description}")
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                fail("WebView renderer exited")
                return true
            }
        }
        engine.prepare(view, origin, channel, documentStart, ::receive)
        view.loadDataWithBaseURL("$origin/", html, "text/html", "utf-8", null)
    }

    private fun receive(data: String) {
        val result = pending ?: return
        val json = runCatching { JSONObject(data) }.getOrNull() ?: return
        if (json.optString("token") != token) return
        if (json.has("error")) result.completeExceptionally(IllegalStateException(json.optString("error")))
        else result.complete(json.optString("value"))
    }

    /** 等待脚本完成值或 Promise，页面脚本错误保留页面，取消或超时销毁页面。 */
    suspend fun evaluate(source: String): String = run(source, body = false)

    /** 支持 await，默认返回最后一个表达式，也可显式 return。 */
    suspend fun execute(body: String): String = run(body, body = true)

    private suspend fun run(source: String, body: Boolean): String = mutex.withLock {
        withContext(Dispatchers.Main.immediate) {
            check(!closed.get()) { "Page closed" }
            val result = CompletableDeferred<String>()
            pending = result
            token = UUID.randomUUID().toString()
            val code = JSONObject.quote(source)
            val script = """
                (async () => {
                  const send = data => window.$channel.postMessage(JSON.stringify({token:'$token', ...data}))
                  try {
                    const value = await ($body ? window.${channel}_execute($code) : (0,eval)($code))
                    send({value: typeof value === 'object' ? JSON.stringify(value) : String(value)})
                  } catch (error) {
                    send({error: String(error)})
                  }
                })()
            """.trimIndent()
            try {
                withPageTimeout {
                    view.evaluateJavascript(script, null)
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
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }
}
