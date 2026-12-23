package com.eitanliu.javascript.sample

import android.app.Application
import android.content.Context
import android.os.Build
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.annotation.RequiresApi
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.GeckoWebView
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.webview.PageEngine

class SampleApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 30 && getProcessName() == packageName) {
            val result = WebViewSelection.install(this, sampleProvider)
            if (result == WebViewSelection.State.GECKO) {
                WebSettings.getDefaultUserAgent(this)
                WebViewSelection.ready(this)
            }
        }
    }
}

val sampleProvider = GeckoProvider(if (BuildConfig.DEBUG) GeckoProvider.DEBUG else GeckoProvider.RELEASE)

enum class Kernel {
    System, Page, Process;

    companion object {
        fun selected(context: Context): Kernel = when {
            WebViewSelection.selected(context) != null -> Process
            context.getSharedPreferences("page", Context.MODE_PRIVATE).getBoolean("gecko", false)
                && sampleProvider.available(context) != null -> Page
            else -> System
        }
    }

    fun select(context: Context): Boolean {
        if (this != System && sampleProvider.available(context) == null) return false
        if (!WebViewSelection.select(context, if (this == Process) sampleProvider else null)) return false
        return context.getSharedPreferences("page", Context.MODE_PRIVATE).edit()
            .putBoolean("gecko", this == Page)
            .commit()
    }

    fun needsRestart() = (this == Process) != (WebViewSelection.active != null)

    fun engine(): PageEngine = if (this == Page && Build.VERSION.SDK_INT >= 30) {
        GeckoEngine
    } else {
        PageEngine.System
    }
}

@RequiresApi(30)
private object GeckoEngine : PageEngine {
    override fun create(context: Context) = sampleProvider.create(context)

    override fun prepare(
        view: WebView,
        origin: String,
        channel: String,
        documentStart: String,
        receive: (String) -> Unit,
    ) {
        if (view !is GeckoWebView) {
            PageEngine.System.prepare(view, origin, channel, documentStart, receive)
            return
        }
        view.scripts.addListener(channel, arrayOf(origin)) { _, source, value, _ ->
            if (source.toString() == origin) receive(value)
        }
        if (documentStart.isNotBlank()) view.scripts.addScript(documentStart, arrayOf(origin))
    }
}
