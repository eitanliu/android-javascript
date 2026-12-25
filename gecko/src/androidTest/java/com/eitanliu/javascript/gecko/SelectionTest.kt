package com.eitanliu.javascript.gecko

import android.util.Log
import android.webkit.WebView
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

@SdkSuppress(minSdkVersion = 30)
class SelectionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val target = testProvider()

    // 对比系统资源和实际候选配置，核对可见安装包及签名，禁止从任意包名加载。
    @Test
    fun discoverOfficialChannels() {
        val configured = WebViewChannels.configured().associateBy { it.packageName }
        val resources = WebViewChannels.resources().associateBy { it.packageName }
        assertTrue(resources.isNotEmpty())
        assertEquals(resources.keys, configured.keys)
        for ((name, expected) in resources) {
            val provider = configured.getValue(name)
            assertEquals(expected.description, provider.description)
            assertEquals(expected.certificates.size, provider.certificates.size)
            for (certificate in expected.certificates) assertTrue(provider.accepts(certificate, false))
        }
        val installed = WebViewChannels.installed(context)
        Log.i("WebViewChannels", "configured=${configured.size} installed=$installed")
        assertEquals(installed.size, installed.distinctBy { it.packageName }.size)
        for (item in installed) {
            val info = checkNotNull(resources.getValue(item.packageName).installed(context))
            assertEquals(info.versionName ?: info.longVersionCode.toString(), item.version)
        }
        val before = WebViewSelection.selected(context)
        assertFalse(WebViewSelection.selectChannel(context, context.packageName))
        assertFalse(WebViewSelection.selectChannel(context, target.packageName))
        assertEquals(before, WebViewSelection.selected(context))
    }

    // 选择已验证的官方包只影响下次启动，当前进程继续使用原有工厂。
    @Test
    fun selectOfficialChannel() {
        val name = InstrumentationRegistry.getArguments().getString("channel")
        assumeTrue(name != null)
        val current = WebView.getCurrentWebViewPackage()?.packageName
        assertTrue(WebViewChannels.installed(context).any { it.packageName == name })
        assertTrue(WebViewSelection.selectChannel(context, checkNotNull(name)))
        assertEquals(name, WebViewSelection.selected(context))
        assertEquals(current, WebView.getCurrentWebViewPackage()?.packageName)
    }

    // 错误证书和没有提供服务的应用均不得作为候选内核。
    @Test
    fun rejectUntrusted() {
        val before = WebViewSelection.selected(context)
        assertNull(GeckoProvider(context.packageName).available(context))
        assertFalse(WebViewSelection.select(context, target.copy(certificateSha256 = "00".repeat(32))))
        assertEquals(before, WebViewSelection.selected(context))
    }

    // 显式通过仪器参数保存选择，验证本进程已经加载的包不会被替换。
    @Test
    fun selectNextProcess() {
        val name = InstrumentationRegistry.getArguments().getString("select")
        assumeTrue(name == "gecko" || name == "system")
        val before = WebView.getCurrentWebViewPackage()?.packageName
        val next = if (name == "gecko") target else null
        assertTrue(WebViewSelection.select(context, next))
        assertEquals(next?.packageName, WebViewSelection.selected(context))
        assertEquals(before, WebView.getCurrentWebViewPackage()?.packageName)
    }

    // 提供程序失效、工厂已初始化或上次启动中断时，保留系统包并清除失效的选择。
    @Test
    fun verifyFallback() {
        val expected = InstrumentationRegistry.getArguments().getString("fallback")
        assumeTrue(expected != null)
        assertEquals(WebViewSelection.State.FAILED, WebViewSelection.state)
        assertNull(WebViewSelection.active)
        assertNull(WebViewSelection.selected(context))
        assertEquals(expected, WebView.getCurrentWebViewPackage()?.packageName)
    }
}
