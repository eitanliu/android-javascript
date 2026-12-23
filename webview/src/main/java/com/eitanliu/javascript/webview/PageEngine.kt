package com.eitanliu.javascript.webview

import android.content.Context
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** 可信宿主的页面创建与启动脚本接口。调用均发生在主线程，每次创建必须交付全新视图。 */
interface PageEngine {
    fun create(context: Context): WebView

    /** 只允许指定来源主框架的字符串消息。无法满足来源隔离或启动时序时应在加载前抛错。 */
    fun prepare(view: WebView, origin: String, channel: String, documentStart: String, receive: (String) -> Unit)

    /** 使用当前进程的 WebView 工厂及其 AndroidX WebKit 功能。 */
    object System : PageEngine {
        override fun create(context: Context): WebView {
            checkNotNull(WebViewCompat.getCurrentWebViewPackage(context)) { "No WebView provider installed" }
            return WebView(context)
        }

        override fun prepare(
            view: WebView,
            origin: String,
            channel: String,
            documentStart: String,
            receive: (String) -> Unit,
        ) {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.addWebMessageListener(view, channel, setOf(origin)) { _, message, source, main, _ ->
                    if (main && source.toString() == origin && message.type == WebMessageCompat.TYPE_STRING) {
                        receive(message.data.orEmpty())
                    }
                }
            } else {
                throw UnsupportedOperationException("WebView message listener unsupported")
            }
            if (documentStart.isNotBlank()) {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                    WebViewCompat.addDocumentStartJavaScript(view, documentStart, setOf(origin))
                } else {
                    error("Document start scripts unsupported")
                }
            }
        }
    }
}
