package com.eitanliu.javascript.gecko

import android.app.Activity
import android.app.Application
import android.content.SharedPreferences
import android.os.Build
import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry

fun testProvider() = GeckoProvider(
    GeckoProvider.DEBUG,
    InstrumentationRegistry.getArguments().getString("providerSha256"),
)

class TestApplication : Application() {
    override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences =
        super.getSharedPreferences(WebViewSelection.preferencesName(name), mode)

    override fun onCreate() {
        super.onCreate()
        val options = InstrumentationRegistry.getArguments()
        if (Build.VERSION.SDK_INT >= 28) {
            options.getString("profile")?.let(WebView::setDataDirectorySuffix)
        }
        if (options.getString("initializeFirst") == "true") WebView.enableSlowWholeDocumentDraw()
        val state = WebViewSelection.install(this, testProvider())
        if (state == WebViewSelection.State.GECKO || state == WebViewSelection.State.CHANNEL) {
            WebView.enableSlowWholeDocumentDraw()
            if (options.getString("skipReady") != "true") WebViewSelection.ready(this)
        }
    }
}

class TestActivity : Activity()
