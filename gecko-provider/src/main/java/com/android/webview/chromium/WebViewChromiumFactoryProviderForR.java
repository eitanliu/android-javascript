package com.android.webview.chromium;

import android.webkit.WebViewDelegate;
import android.webkit.WebViewFactoryProvider;

public final class WebViewChromiumFactoryProviderForR {
    public static WebViewFactoryProvider create(WebViewDelegate delegate) {
        return WebViewChromiumFactoryProviderForT.create(delegate);
    }
}
