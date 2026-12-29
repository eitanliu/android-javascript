package com.android.webview.chromium;

import android.webkit.WebViewDelegate;
import android.webkit.WebViewFactoryProvider;

import com.eitanliu.javascript.gecko.provider.GeckoWebViewFactoryProvider;

/** Android 13 起框架按固定的类名和静态方法加载 APK。 */
public final class WebViewChromiumFactoryProviderForT {
    public static WebViewFactoryProvider create(WebViewDelegate delegate) {
        return new GeckoWebViewFactoryProvider(delegate);
    }
}
