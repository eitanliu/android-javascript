package com.eitanliu.javascript.sample

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.annotation.RequiresApi
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.GeckoWebView
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.webview.PageEngine

class SampleApplication : Application() {
    override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences =
        super.getSharedPreferences(WebViewSelection.preferencesName(name), mode)

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 28 && getProcessName() == packageName) {
            val result = WebViewSelection.install(this, sampleProvider)
            if (result == WebViewSelection.State.GECKO || result == WebViewSelection.State.CHANNEL) {
                WebSettings.getDefaultUserAgent(this)
                WebViewSelection.ready(this)
            }
        }
    }
}

val sampleProvider = GeckoProvider(if (BuildConfig.DEBUG) GeckoProvider.DEBUG else GeckoProvider.RELEASE)

sealed class Kernel(val packageName: String?) {
    data object System : Kernel(null)
    data object Page : Kernel(null)
    data object Process : Kernel(sampleProvider.packageName)
    data class Channel(val name: String) : Kernel(name)

    companion object {
        fun selected(context: Context): Kernel = when (val name = WebViewSelection.selected(context)) {
            sampleProvider.packageName -> Process
            null -> {
                val page = context.getSharedPreferences("page", Context.MODE_PRIVATE).getBoolean("gecko", false)
                if (page && sampleProvider.available(context) != null) Page else System
            }
            else -> Channel(name)
        }
    }

    fun select(context: Context): Boolean {
        if (this == Page && sampleProvider.available(context) == null) return false
        val saved = when (this) {
            is Channel -> WebViewSelection.selectChannel(context, name)
            Process -> WebViewSelection.select(context, sampleProvider)
            Page, System -> WebViewSelection.select(context, null)
        }
        if (!saved) return false
        return context.getSharedPreferences("page", Context.MODE_PRIVATE).edit()
            .putBoolean("gecko", this == Page)
            .commit()
    }

    fun needsRestart() = packageName != WebViewSelection.active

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
