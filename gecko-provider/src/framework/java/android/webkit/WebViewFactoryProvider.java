/*
 * Copyright (C) 2012 The Android Open Source Project
 * SPDX-License-Identifier: Apache-2.0
 */
package android.webkit;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import java.util.List;

/** AOSP WebView 提供程序的编译期接口。保留系统调用的完整方法描述符。 */
public interface WebViewFactoryProvider {
    interface Statics {
        String findAddress(String address);
        String getDefaultUserAgent(Context context);
        void freeMemoryForTests();
        void setWebContentsDebuggingEnabled(boolean enable);
        void clearClientCertPreferences(Runnable onCleared);
        void enableSlowWholeDocumentDraw();
        Uri[] parseFileChooserResult(int resultCode, Intent intent);
        void initSafeBrowsing(Context context, ValueCallback<Boolean> callback);
        void setSafeBrowsingWhitelist(List<String> hosts, ValueCallback<Boolean> callback);
        Uri getSafeBrowsingPrivacyPolicyUrl();
    }

    Statics getStatics();
    WebViewProvider createWebView(WebView view, WebView$PrivateAccess access);
    GeolocationPermissions getGeolocationPermissions();
    CookieManager getCookieManager();
    TokenBindingService getTokenBindingService();
    TracingController getTracingController();
    ServiceWorkerController getServiceWorkerController();
    WebIconDatabase getWebIconDatabase();
    WebStorage getWebStorage();
    WebViewDatabase getWebViewDatabase(Context context);
    ClassLoader getWebViewClassLoader();
}
