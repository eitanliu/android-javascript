package com.eitanliu.javascript.gecko

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginTest {
    // 标准化端口和域名，拒绝包含用户信息的伪装 URL。
    @Test
    fun normalize() {
        assertEquals("https://example.com", Origin.of("HTTPS://EXAMPLE.COM:443/path?q=1"))
        assertEquals("http://example.com:8443", Origin.of("http://example.com:8443/"))
        assertEquals("null", Origin.of("https://example.com@other.com/"))
        assertEquals("null", Origin.of("data:text/html,test"))
    }

    // 子域规则需要正确的协议、标签边界和端口。
    @Test
    fun matchSubdomain() {
        val rules = Origin.validate(arrayOf("https://*.example.org"))
        assertTrue(Origin.matches("https://a.example.org", rules))
        assertFalse(Origin.matches("http://a.example.org", rules))
        assertFalse(Origin.matches("https://example.org", rules))
        assertFalse(Origin.matches("https://badexample.org", rules))
        assertFalse(Origin.matches("https://a.example.org:8080", rules))
        assertThrows(IllegalArgumentException::class.java) {
            Origin.validate(arrayOf("https://example.org/path"))
        }
    }
}
