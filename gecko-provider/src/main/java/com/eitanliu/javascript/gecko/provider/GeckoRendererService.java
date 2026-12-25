package com.eitanliu.javascript.gecko.provider;

import android.Manifest;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Binder;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.RemoteException;

import com.eitanliu.javascript.gecko.IGeckoEvents;
import com.eitanliu.javascript.gecko.IGeckoPage;
import com.eitanliu.javascript.gecko.IGeckoRenderer;

import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoRuntimeSettings;
import org.mozilla.geckoview.WebExtension;

import java.util.HashSet;
import java.util.Set;

/** Gecko 留在拥有其资源、原生库和私有子进程服务的 APK 内，每个调用者只持有自己的页面句柄。 */
public final class GeckoRendererService extends Service {
    private static GeckoRuntime runtime;
    private static GeckoResult<WebExtension> bridge;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Set<RendererPage> pages = new HashSet<>();

    private final IGeckoRenderer.Stub renderer = new IGeckoRenderer.Stub() {
        @Override
        public IGeckoPage open(IGeckoEvents client, String profile, boolean privateBrowsing)
                throws RemoteException {
            if (client == null || profile == null || !profile.matches("[a-z0-9]{64}")) {
                throw new IllegalArgumentException("Invalid WebView session");
            }
            int uid = Binder.getCallingUid();
            boolean internet = checkPermission(Manifest.permission.INTERNET, Binder.getCallingPid(), uid)
                    == PackageManager.PERMISSION_GRANTED;
            RendererPage page;
            synchronized (pages) {
                long count = pages.stream().filter(item -> item.uid == uid).count();
                if (count >= 64) throw new IllegalStateException("Too many WebViews");
                page = new RendererPage(GeckoRendererService.this, client, main, uid, profile,
                        internet, privateBrowsing);
                client.asBinder().linkToDeath(page, 0);
                pages.add(page);
            }
            main.post(page::start);
            return page;
        }

        @Override
        public String save(IGeckoPage handle, String url) {
            if (!(handle instanceof RendererPage page)) return null;
            synchronized (pages) {
                if (!pages.contains(page)) return null;
            }
            return page.save(url);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return renderer;
    }

    GeckoRuntime runtime() {
        if (runtime == null) {
            GeckoRuntimeSettings settings = new GeckoRuntimeSettings.Builder()
                    .configFilePath("")
                    .remoteDebuggingEnabled(false)
                    .isolatedProcessEnabled(true)
                    .build();
            runtime = GeckoRuntime.create(getApplicationContext(), settings);
        }
        return runtime;
    }

    GeckoResult<WebExtension> documentExtension() {
        if (bridge == null) {
            bridge = runtime().getWebExtensionController().ensureBuiltIn(
                    "resource://android/assets/webview/", "webview@eitanliu.com");
        }
        return bridge;
    }

    void released(RendererPage page) {
        synchronized (pages) {
            pages.remove(page);
        }
    }

    @Override
    public void onDestroy() {
        RendererPage[] remaining;
        synchronized (pages) {
            remaining = pages.toArray(new RendererPage[0]);
        }
        for (RendererPage page : remaining) page.release();
        super.onDestroy();
    }
}
