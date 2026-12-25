package com.android.webview.chromium;

import android.webkit.WebViewDelegate;
import android.webkit.WebViewFactoryProvider;

/** Android 16 部分系统镜像启用 B 入口。 */
public final class WebViewChromiumFactoryProviderForB {
    public static WebViewFactoryProvider create(WebViewDelegate delegate) {
        return WebViewChromiumFactoryProviderForT.create(delegate);
    }
}
