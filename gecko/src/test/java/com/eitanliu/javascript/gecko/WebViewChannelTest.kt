package com.eitanliu.javascript.gecko

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewChannelTest {
    // 设备可以登记多张发行证书，任意一张完整匹配才通过。
    @Test
    fun checkReleaseSigner() {
        val provider = WebViewChannels.Provider("test", "Test", listOf(byteArrayOf(1), byteArrayOf(2, 3)))
        assertTrue(provider.accepts(byteArrayOf(2, 3), false))
        assertFalse(provider.accepts(byteArrayOf(2), false))
        assertFalse(provider.accepts(byteArrayOf(2, 4), true))
        assertFalse(provider.accepts(byteArrayOf(), true))
    }

    // 没有证书信息时，第三方安装的同名应用不能充当预装内核。
    @Test
    fun requirePreinstalledPackage() {
        val provider = WebViewChannels.Provider("test", "Test", emptyList())
        assertTrue(provider.accepts(byteArrayOf(1), true))
        assertFalse(provider.accepts(byteArrayOf(1), false))
    }

    // 工厂类入口在 Android 9 至 13 间多次改变。
    @Test
    fun matchFactoryVersion() {
        assertNull(WebViewSelection.factorySuffix(27))
        assertEquals(
            listOf("P", "Q", "R", "S", "S", "T", "T", "T", "T", "T"),
            (28..37).map(WebViewSelection::factorySuffix),
        )
    }
}
