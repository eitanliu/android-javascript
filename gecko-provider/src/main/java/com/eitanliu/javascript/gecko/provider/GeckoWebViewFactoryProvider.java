package com.eitanliu.javascript.gecko.provider;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PlatformServices;
import android.webkit.ServiceWorkerController;
import android.webkit.TokenBindingService;
import android.webkit.TracingController;
import android.webkit.ValueCallback;
import android.webkit.WebIconDatabase;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebView$PrivateAccess;
import android.webkit.WebViewDatabase;
import android.webkit.WebViewDelegate;
import android.webkit.WebViewFactoryProvider;
import android.webkit.WebViewProvider;

import org.mozilla.geckoview.GeckoSession;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;
import java.util.WeakHashMap;

/** 系统只创建一次工厂。此处不初始化 GeckoRuntime，也不读取宿主的 Chromium 数据目录。 */
public final class GeckoWebViewFactoryProvider implements WebViewFactoryProvider {
    private static final WeakHashMap<WebView, WeakReference<GeckoWebViewProvider>> pages =
            new WeakHashMap<>();
    private final String suffix;
    private final PlatformServices services = new PlatformServices(GeckoWebViewFactoryProvider::clearData);
    private final Statics statics = new GeckoStatics();

    public GeckoWebViewFactoryProvider(WebViewDelegate delegate) {
        String directory = delegate.getDataDirectorySuffix();
        suffix = directory == null ? "default" : "profile/" + directory;
    }

    public static synchronized GeckoWebViewProvider find(WebView view) {
        WeakReference<GeckoWebViewProvider> item = pages.get(view);
        return item == null ? null : item.get();
    }

    static synchronized void forget(WebView view) {
        pages.remove(view);
    }

    private static void clearData() {
        List<WeakReference<GeckoWebViewProvider>> current;
        synchronized (GeckoWebViewFactoryProvider.class) {
            current = new ArrayList<>(pages.values());
        }
        for (WeakReference<GeckoWebViewProvider> reference : current) {
            GeckoWebViewProvider page = reference.get();
            if (page != null && !page.isPrivateBrowsingEnabled()) {
                page.clearStorage();
                return;
            }
        }
    }

    @Override
    public WebViewProvider createWebView(WebView view, WebView$PrivateAccess access) {
        GeckoWebViewProvider page = new GeckoWebViewProvider(view, access, suffix, services);
        synchronized (GeckoWebViewFactoryProvider.class) {
            pages.put(view, new WeakReference<>(page));
        }
        return page;
    }

    @Override
    public ClassLoader getWebViewClassLoader() {
        return GeckoWebViewFactoryProvider.class.getClassLoader();
    }

    @Override
    public Statics getStatics() {
        return statics;
    }

    @Override
    public CookieManager getCookieManager() {
        return services.cookies;
    }

    @Override
    public WebStorage getWebStorage() {
        return services.storage;
    }

    @Override
    public GeolocationPermissions getGeolocationPermissions() {
        return services.geolocation;
    }

    @Override
    public WebViewDatabase getWebViewDatabase(Context context) {
        return services.database;
    }

    @Override
    public WebIconDatabase getWebIconDatabase() {
        return services.icons;
    }

    @Override
    public ServiceWorkerController getServiceWorkerController() {
        return services.workers;
    }

    @Override
    public TracingController getTracingController() {
        return services.tracing;
    }

    @Override
    public TokenBindingService getTokenBindingService() {
        return null;
    }

    private static final class GeckoStatics implements Statics {
        @Override
        public String getDefaultUserAgent(Context context) {
            return GeckoSession.getDefaultUserAgent();
        }

        @Override
        public Uri[] parseFileChooserResult(int resultCode, Intent intent) {
            if (resultCode != Activity.RESULT_OK || intent == null) return null;
            ClipData clip = intent.getClipData();
            if (clip == null) return intent.getData() == null ? null : new Uri[]{intent.getData()};
            List<Uri> result = new ArrayList<>();
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) result.add(uri);
            }
            return result.toArray(new Uri[0]);
        }

        @Override
        public void clearClientCertPreferences(Runnable callback) {
            if (callback != null) callback.run();
        }

        @Override
        public void initSafeBrowsing(Context context, ValueCallback<Boolean> callback) {
            if (callback != null) callback.onReceiveValue(false);
        }

        @Override
        public void setSafeBrowsingWhitelist(List<String> hosts, ValueCallback<Boolean> callback) {
            if (callback != null) callback.onReceiveValue(false);
        }

        @Override
        public Uri getSafeBrowsingPrivacyPolicyUrl() {
            return Uri.parse("https://www.mozilla.org/privacy/firefox/");
        }

        @Override
        public String findAddress(String address) {
            return null;
        }

        @Override
        public void setWebContentsDebuggingEnabled(boolean enabled) {
            // 不允许一个宿主打开整个共享渲染服务的远程调试。
        }

        @Override
        public void enableSlowWholeDocumentDraw() {
        }

        @Override
        public void freeMemoryForTests() {
        }
    }
}
