package com.eitanliu.javascript.gecko

import android.content.Context
import android.content.pm.PackageInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.webkit.DownloadListener
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebViewRenderProcessClient
import androidx.annotation.RequiresApi
import java.util.concurrent.Executor

/**
 * 显式页面使用系统构造器提供原生 View 容器，加载和回调交给指定的 Gecko 服务。
 * WebView 的静态方法和 AndroidX 的全局特性查询仍属于当前进程工厂。
 */
@RequiresApi(30)
@Suppress("OVERRIDE_DEPRECATION")
class GeckoWebView private constructor(
    context: Context,
    provider: PackageInfo,
    profile: String,
) : WebView(context) {
    private val page = GeckoPage(
        this,
        provider.packageName,
        "explicit/$profile",
        defaultAgent(provider.versionName.orEmpty()),
    )

    init {
        page.init(null, false)
    }

    /** 在首次 load 前注册，仅作用于此页面，随 destroy 释放。 */
    val scripts: PageScripts
        get() = page.scripts()

    companion object {
        fun create(context: Context, target: GeckoProvider, profile: String): WebView {
            val provider = checkNotNull(target.available(context)) { "Unavailable provider" }
            if (getCurrentWebViewPackage()?.packageName == provider.packageName) {
                require(profile.isEmpty()) { "Set WebView.setDataDirectorySuffix before process initialization" }
                return WebView(context)
            }
            return GeckoWebView(context, provider, profile)
        }

        private fun defaultAgent(versionName: String): String {
            val version = versionName.substringBefore('.') + ".0"
            return "Mozilla/5.0 (Android ${Build.VERSION.RELEASE}; Mobile; rv:$version) Gecko/$version Firefox/$version"
        }
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        page.measureSurface(measuredWidth, measuredHeight)
    }

    override fun loadUrl(url: String) = page.loadUrl(url)

    override fun loadUrl(url: String, additionalHttpHeaders: Map<String, String>) =
        page.loadUrl(url, additionalHttpHeaders)

    override fun postUrl(url: String, postData: ByteArray) = page.postUrl(url, postData)

    override fun loadData(data: String, mimeType: String?, encoding: String?) =
        page.loadData(data, mimeType, encoding)

    override fun loadDataWithBaseURL(
        baseUrl: String?,
        data: String,
        mimeType: String?,
        encoding: String?,
        historyUrl: String?,
    ) = page.loadDataWithBaseURL(baseUrl, data, mimeType, encoding, historyUrl)

    override fun evaluateJavascript(script: String, resultCallback: ValueCallback<String>?) =
        page.evaluateJavaScript(script, resultCallback)

    override fun addJavascriptInterface(obj: Any, interfaceName: String) =
        page.addJavascriptInterface(obj, interfaceName)

    override fun removeJavascriptInterface(interfaceName: String) = page.removeJavascriptInterface(interfaceName)

    override fun postWebMessage(message: WebMessage, targetOrigin: Uri) =
        page.postMessageToMainFrame(message, targetOrigin)

    override fun createWebMessageChannel() = page.createWebMessageChannel()

    override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) =
        page.insertVisualStateCallback(requestId, callback)

    override fun setWebViewClient(client: WebViewClient) = page.setWebViewClient(client)
    override fun getWebViewClient() = page.webViewClient
    override fun setWebChromeClient(client: WebChromeClient?) = page.setWebChromeClient(client)
    override fun getWebChromeClient() = page.webChromeClient
    override fun setDownloadListener(listener: DownloadListener?) = page.setDownloadListener(listener)
    override fun getSettings() = page.settings
    override fun getUrl() = page.url
    override fun getOriginalUrl() = page.originalUrl
    override fun getTitle() = page.title
    override fun getCertificate() = page.certificate
    override fun createPrintDocumentAdapter(documentName: String) = page.createPrintDocumentAdapter(documentName)
    override fun createPrintDocumentAdapter() = page.createPrintDocumentAdapter(page.title ?: "WebView")
    override fun getProgress() = page.progress
    override fun getContentHeight() = page.contentHeight
    override fun getScale() = page.scale
    override fun canGoBack() = page.canGoBack()
    override fun canGoForward() = page.canGoForward()
    override fun canGoBackOrForward(steps: Int) = page.canGoBackOrForward(steps)
    override fun goBack() = page.goBack()
    override fun goForward() = page.goForward()
    override fun goBackOrForward(steps: Int) = page.goBackOrForward(steps)
    override fun reload() = page.reload()
    override fun stopLoading() = page.stopLoading()
    override fun clearHistory() = page.clearHistory()
    override fun copyBackForwardList() = page.copyBackForwardList()
    override fun saveState(outState: Bundle) = page.saveState(outState)
    override fun restoreState(inState: Bundle) = page.restoreState(inState)
    override fun pageUp(top: Boolean) = page.pageUp(top)
    override fun pageDown(bottom: Boolean) = page.pageDown(bottom)
    override fun flingScroll(vx: Int, vy: Int) = page.flingScroll(vx, vy)
    override fun documentHasImages(response: Message) = page.documentHasImages(response)
    override fun getHitTestResult() = page.hitTestResult
    override fun requestFocusNodeHref(message: Message?) = page.requestFocusNodeHref(message)
    override fun requestImageRef(message: Message) = page.requestImageRef(message)
    override fun setFindListener(listener: FindListener?) = page.setFindListener(listener)
    override fun findAll(find: String) = page.findAll(find)
    override fun findAllAsync(find: String) = page.findAllAsync(find)
    override fun findNext(forward: Boolean) = page.findNext(forward)
    override fun clearMatches() = page.clearMatches()
    override fun canZoomIn() = page.canZoomIn()
    override fun canZoomOut() = page.canZoomOut()
    override fun zoomIn() = page.zoomIn()
    override fun zoomOut() = page.zoomOut()

    override fun zoomBy(zoomFactor: Float) {
        page.zoomBy(zoomFactor)
    }

    override fun setWebViewRenderProcessClient(client: WebViewRenderProcessClient?) =
        page.setWebViewRenderProcessClient(null, client)

    override fun setWebViewRenderProcessClient(executor: Executor, client: WebViewRenderProcessClient) =
        page.setWebViewRenderProcessClient(executor, client)

    override fun getWebViewRenderProcessClient() = page.webViewRenderProcessClient
    override fun getWebViewRenderProcess() = page.webViewRenderProcess
    override fun onPause() = page.onPause()
    override fun onResume() = page.onResume()
    override fun pauseTimers() = page.onPause()
    override fun resumeTimers() = page.onResume()
    override fun clearView() = page.loadUrl("about:blank")
    override fun setNetworkAvailable(networkUp: Boolean) = page.setNetworkAvailable(networkUp)
    override fun setInitialScale(scaleInPercent: Int) = page.setInitialScale(scaleInPercent)

    override fun setRendererPriorityPolicy(rendererRequestedPriority: Int, waivedWhenNotVisible: Boolean) =
        page.setRendererPriorityPolicy(rendererRequestedPriority, waivedWhenNotVisible)

    override fun getRendererRequestedPriority() = page.rendererRequestedPriority
    override fun getRendererPriorityWaivedWhenNotVisible() = page.rendererPriorityWaivedWhenNotVisible

    // 显式页面不应把不支持的存储操作转交给系统容器，避免清除其他页面的数据。
    override fun clearCache(includeDiskFiles: Boolean) = Unit
    override fun clearFormData() = Unit
    override fun clearSslPreferences() = Unit
    override fun getHttpAuthUsernamePassword(host: String, realm: String): Array<String>? = null
    override fun setHttpAuthUsernamePassword(host: String, realm: String, username: String?, password: String?) = Unit
    override fun savePassword(host: String, username: String, password: String) = Unit
    override fun saveWebArchive(filename: String) = page.saveWebArchive(filename)

    override fun saveWebArchive(basename: String, autoname: Boolean, callback: ValueCallback<String>?) =
        page.saveWebArchive(basename, autoname, callback)

    override fun destroy() {
        page.destroy()
        super.destroy()
    }
}
