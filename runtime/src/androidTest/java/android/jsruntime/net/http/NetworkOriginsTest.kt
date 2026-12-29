package android.jsruntime.net.http

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class NetworkOriginsTest {
    private fun request(url: String, proxy: String? = null) = buildJsonArray {
        add(url)
        add("GET")
        addJsonObject {}
        add("")
        if (proxy != null) addJsonObject { put("origin", proxy) }
    }

    // 更新只替换额外来源，非法配置整组拒绝，清空后仍保留初始来源且不影响其他实例。
    @Test
    fun replaceOrigins() {
        val fixed = "https://example.org"
        val access = NetworkAccess(setOf(fixed))
        val other = NetworkAccess(setOf(fixed))
        val first = request("https://one.example.org/path")
        val second = request("https://two.example.org:8443/path")
        access.updateOrigins(setOf("https://ONE.example.org:443"))
        assertEquals("one.example.org", access.authorize(first).host)
        assertThrows(SecurityException::class.java) { other.authorize(first) }
        assertThrows(IllegalArgumentException::class.java) {
            access.updateOrigins(setOf("https://two.example.org:8443", "https://example.org/path"))
        }
        assertEquals("one.example.org", access.authorize(first).host)
        assertThrows(SecurityException::class.java) { access.authorize(second) }
        access.updateOrigins(setOf("https://two.example.org:8443"))
        assertThrows(SecurityException::class.java) { access.authorize(first) }
        assertEquals(8443, access.authorize(second).port)
        access.updateOrigins(emptySet())
        assertThrows(SecurityException::class.java) { access.authorize(second) }
        assertEquals("example.org", access.authorize(request(fixed)).host)
    }

    // 目标授权不允许脚本把同一地址用作未授权的代理。
    @Test
    fun destinationDoesNotGrantProxy() {
        val fixed = "https://example.org"
        val extra = "http://127.0.0.1:8080"
        val access = NetworkAccess(setOf(fixed))
        access.updateOrigins(setOf(extra))
        val failure = assertThrows(SecurityException::class.java) {
            runBlocking { access.fetch(request(fixed, extra)) }
        }
        assertEquals("Network proxy denied", failure.message)
    }
}
