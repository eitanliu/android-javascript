package com.eitanliu.javascript.sample

import android.webkit.WebView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

suspend fun WebView.script(code: String) = withContext(Dispatchers.Main) {
    suspendCancellableCoroutine { continuation ->
        evaluateJavascript(code) { if (continuation.isActive) continuation.resume(it) }
    }
}

suspend fun WebView.waitFor(expression: String) {
    // 登录页跳转时旧文档的求值回调可能丢失。只重复只读检查，不重复点击。
    val ready = withTimeoutOrNull(30000) {
        while (withTimeoutOrNull(2000) { script("Boolean($expression)") } != "true") delay(100)
        true
    }
    check(ready == true) { "Web page did not reach $expression" }
}
