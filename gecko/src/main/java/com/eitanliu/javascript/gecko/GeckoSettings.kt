package com.eitanliu.javascript.gecko

import android.webkit.WebSettings
import androidx.annotation.RequiresApi

/** 每个页面独立保存的原生设置。可直接映射到 Gecko 的字段在变更后立即下发。 */
@Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
@RequiresApi(30)
class GeckoSettings(
    private val internet: Boolean,
    private val defaultAgent: String,
    private val changed: Runnable,
) : WebSettings() {
    private var script = false
    private var userAgent: String? = null
    private var offline = !internet
    private var networkImage = false
    private var images = true
    private var wide = false
    private var overview = false
    private var zoom = 100
    private var cache = LOAD_DEFAULT
    private var storage = false
    private var safe = true
    private var mixed = MIXED_CONTENT_NEVER_ALLOW
    private var file = false
    private var content = false
    private var multiple = false
    private var popup = false
    private var mediaGesture = true
    private var zoomEnabled = true
    private var controls = false
    private var showControls = true
    private var algorithm = LayoutAlgorithm.NORMAL
    private var dark = FORCE_DARK_AUTO
    private var darkening = false
    private var preRaster = false
    private var menuItems = MENU_ITEM_NONE
    private var encoding = "UTF-8"
    private var standard = "sans-serif"
    private var fixed = "monospace"
    private var sans = "sans-serif"
    private var serif = "serif"
    private var cursive = "cursive"
    private var fantasy = "fantasy"
    private var minimum = 8
    private var logical = 8
    private var font = 16
    private var fixedFont = 13

    fun applyTo(page: IGeckoPage) = page.configure(
        script, userAgent, offline || cache == LOAD_CACHE_ONLY, wide, zoom, images,
        networkImage, cache == LOAD_NO_CACHE,
    )

    override fun setJavaScriptEnabled(flag: Boolean) {
        script = flag
        changed.run()
    }

    override fun getJavaScriptEnabled() = script

    override fun setUserAgentString(ua: String?) {
        userAgent = ua?.takeIf { it.isNotEmpty() }
        changed.run()
    }

    override fun getUserAgentString() = userAgent ?: defaultAgent

    override fun setBlockNetworkLoads(flag: Boolean) {
        if (!flag && !internet) throw SecurityException("INTERNET permission required")
        offline = flag
        changed.run()
    }

    override fun getBlockNetworkLoads() = offline

    override fun setBlockNetworkImage(flag: Boolean) {
        networkImage = flag
        changed.run()
    }

    override fun getBlockNetworkImage() = networkImage

    override fun setLoadsImagesAutomatically(flag: Boolean) {
        images = flag
        changed.run()
    }

    override fun getLoadsImagesAutomatically() = images

    override fun setUseWideViewPort(flag: Boolean) {
        wide = flag
        changed.run()
    }

    override fun getUseWideViewPort() = wide

    override fun setTextZoom(textZoom: Int) {
        zoom = textZoom.coerceIn(1, 500)
        changed.run()
    }

    override fun getTextZoom() = zoom

    override fun setCacheMode(mode: Int) {
        cache = mode
        changed.run()
    }

    override fun getCacheMode() = cache

    override fun setDomStorageEnabled(flag: Boolean) {
        storage = flag
    }

    override fun getDomStorageEnabled() = storage

    override fun setAllowFileAccess(allow: Boolean) {
        file = allow
    }

    override fun getAllowFileAccess() = file

    override fun setAllowContentAccess(allow: Boolean) {
        content = allow
    }

    override fun getAllowContentAccess() = content

    override fun setMixedContentMode(mode: Int) {
        mixed = mode
    }

    override fun getMixedContentMode() = mixed

    override fun setSafeBrowsingEnabled(enabled: Boolean) {
        safe = enabled
    }

    override fun getSafeBrowsingEnabled() = safe

    override fun setSupportMultipleWindows(support: Boolean) {
        multiple = support
    }

    override fun supportMultipleWindows() = multiple

    override fun setJavaScriptCanOpenWindowsAutomatically(flag: Boolean) {
        popup = flag
    }

    override fun getJavaScriptCanOpenWindowsAutomatically() = popup

    override fun setMediaPlaybackRequiresUserGesture(require: Boolean) {
        mediaGesture = require
    }

    override fun getMediaPlaybackRequiresUserGesture() = mediaGesture

    override fun setSupportZoom(support: Boolean) {
        zoomEnabled = support
    }

    override fun supportZoom() = zoomEnabled

    override fun setBuiltInZoomControls(enabled: Boolean) {
        controls = enabled
    }

    override fun getBuiltInZoomControls() = controls

    override fun setDisplayZoomControls(enabled: Boolean) {
        showControls = enabled
    }

    override fun getDisplayZoomControls() = showControls

    override fun setLoadWithOverviewMode(enabled: Boolean) {
        overview = enabled
    }

    override fun getLoadWithOverviewMode() = overview

    override fun setLayoutAlgorithm(value: LayoutAlgorithm) {
        algorithm = value
    }

    override fun getLayoutAlgorithm() = algorithm

    override fun setOffscreenPreRaster(enabled: Boolean) {
        preRaster = enabled
    }

    override fun getOffscreenPreRaster() = preRaster

    override fun setDisabledActionModeMenuItems(menuItems: Int) {
        this.menuItems = menuItems
    }

    override fun getDisabledActionModeMenuItems() = menuItems

    override fun setForceDark(mode: Int) {
        dark = mode
    }

    override fun getForceDark() = dark

    override fun setAlgorithmicDarkeningAllowed(allowed: Boolean) {
        darkening = allowed
    }

    override fun isAlgorithmicDarkeningAllowed() = darkening

    override fun setDefaultTextEncodingName(value: String) {
        encoding = value
    }

    override fun getDefaultTextEncodingName() = encoding

    override fun setStandardFontFamily(value: String) {
        standard = value
    }

    override fun getStandardFontFamily() = standard

    override fun setFixedFontFamily(value: String) {
        fixed = value
    }

    override fun getFixedFontFamily() = fixed

    override fun setSansSerifFontFamily(value: String) {
        sans = value
    }

    override fun getSansSerifFontFamily() = sans

    override fun setSerifFontFamily(value: String) {
        serif = value
    }

    override fun getSerifFontFamily() = serif

    override fun setCursiveFontFamily(value: String) {
        cursive = value
    }

    override fun getCursiveFontFamily() = cursive

    override fun setFantasyFontFamily(value: String) {
        fantasy = value
    }

    override fun getFantasyFontFamily() = fantasy

    override fun setMinimumFontSize(value: Int) {
        minimum = value.coerceIn(1, 72)
    }

    override fun getMinimumFontSize() = minimum

    override fun setMinimumLogicalFontSize(value: Int) {
        logical = value.coerceIn(1, 72)
    }

    override fun getMinimumLogicalFontSize() = logical

    override fun setDefaultFontSize(value: Int) {
        font = value.coerceIn(1, 72)
    }

    override fun getDefaultFontSize() = font

    override fun setDefaultFixedFontSize(value: Int) {
        fixedFont = value.coerceIn(1, 72)
    }

    override fun getDefaultFixedFontSize() = fixedFont

    // Chromium 专用和已废弃的开关不扩大 Gecko 的访问范围。
    override fun setAllowFileAccessFromFileURLs(flag: Boolean) = Unit
    override fun getAllowFileAccessFromFileURLs() = false
    override fun setAllowUniversalAccessFromFileURLs(flag: Boolean) = Unit
    override fun getAllowUniversalAccessFromFileURLs() = false
    override fun setGeolocationEnabled(flag: Boolean) = Unit
    override fun setGeolocationDatabasePath(path: String?) = Unit
    override fun setDatabaseEnabled(flag: Boolean) = Unit
    override fun getDatabaseEnabled() = false
    override fun setDatabasePath(path: String?) = Unit
    override fun getDatabasePath(): String? = null
    override fun setSaveFormData(save: Boolean) = Unit
    override fun getSaveFormData() = false
    override fun setSavePassword(save: Boolean) = Unit
    override fun getSavePassword() = false
    override fun setDefaultZoom(zoom: ZoomDensity?) = Unit
    override fun getDefaultZoom() = ZoomDensity.MEDIUM
    override fun setEnableSmoothTransition(enable: Boolean) = Unit
    override fun enableSmoothTransition() = false
    override fun setLightTouchEnabled(enabled: Boolean) = Unit
    override fun getLightTouchEnabled() = false
    override fun setPluginState(state: PluginState?) = Unit
    override fun getPluginState() = PluginState.OFF
    override fun setNeedInitialFocus(flag: Boolean) = Unit
    override fun setRenderPriority(priority: RenderPriority?) = Unit

    // 部分系统仍保留这些只在平台 API 中声明的抽象方法。
    fun setNavDump(enabled: Boolean) = Unit
    fun getNavDump() = false
    fun setPluginsEnabled(enabled: Boolean) = Unit
    fun getPluginsEnabled() = false
    fun setUserAgent(value: Int) = setUserAgentString(null)
    fun getUserAgent() = 0
    fun setVideoOverlayForEmbeddedEncryptedVideoEnabled(enabled: Boolean) = Unit
    fun getVideoOverlayForEmbeddedEncryptedVideoEnabled() = false
}
