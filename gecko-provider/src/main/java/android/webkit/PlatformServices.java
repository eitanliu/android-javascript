package android.webkit;

import android.content.ContentResolver;

import java.io.OutputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executor;

/** 部分平台基类在 SDK 中只提供同包构造器。每个进程工厂独立持有这些对象。 */
public final class PlatformServices {
    public final WebStorage storage;
    public final GeckoCookies cookies;
    public final WebViewDatabase database = new Database();
    public final GeolocationPermissions geolocation = new LocationPermissions();
    public final WebIconDatabase icons = new Icons();
    public final ServiceWorkerController workers = new Workers();
    public final TracingController tracing = new Tracing();

    public PlatformServices(Runnable clear) {
        storage = new Storage(clear);
        cookies = new GeckoCookies();
    }

    private static final class Storage extends WebStorage {
        private final Runnable clear;

        Storage(Runnable clear) {
            this.clear = clear;
        }

        @Override
        public void deleteAllData() {
            clear.run();
        }

        @Override
        public void getOrigins(ValueCallback<Map> callback) {
            callback.onReceiveValue(Collections.emptyMap());
        }

        @Override
        public void getQuotaForOrigin(String origin, ValueCallback<Long> callback) {
            callback.onReceiveValue(0L);
        }

        @Override
        public void getUsageForOrigin(String origin, ValueCallback<Long> callback) {
            callback.onReceiveValue(0L);
        }
    }

    private static final class LocationPermissions extends GeolocationPermissions {
        @Override
        public void getOrigins(ValueCallback<Set<String>> callback) {
            callback.onReceiveValue(Collections.emptySet());
        }

        @Override
        public void getAllowed(String origin, ValueCallback<Boolean> callback) {
            callback.onReceiveValue(false);
        }
    }

    private static final class Database extends WebViewDatabase {
        private record Realm(String host, String realm) {
        }

        private final Map<Realm, String[]> entries = new HashMap<>();

        @Override
        public synchronized void setHttpAuthUsernamePassword(String host, String realm,
                String username, String password) {
            entries.put(new Realm(host, realm), new String[]{username, password});
        }

        @Override
        public synchronized String[] getHttpAuthUsernamePassword(String host, String realm) {
            String[] entry = entries.get(new Realm(host, realm));
            return entry == null ? null : entry.clone();
        }

        @Override
        public synchronized boolean hasHttpAuthUsernamePassword() {
            return !entries.isEmpty();
        }

        @Override
        public synchronized void clearHttpAuthUsernamePassword() {
            entries.clear();
        }

        @Override
        public boolean hasFormData() {
            return false;
        }

        @Override
        public boolean hasUsernamePassword() {
            return false;
        }

        @Override
        public void clearUsernamePassword() {
        }

        @Override
        public void clearFormData() {
        }
    }

    private static final class Workers extends ServiceWorkerController {
        private final ServiceWorkerWebSettings settings = new WorkerSettings();

        @Override
        public ServiceWorkerWebSettings getServiceWorkerWebSettings() {
            return settings;
        }

        @Override
        public void setServiceWorkerClient(ServiceWorkerClient client) {
            if (client != null) throw new UnsupportedOperationException("Service worker interception unavailable");
        }
    }

    private static final class WorkerSettings extends ServiceWorkerWebSettings {
        private int mode = WebSettings.LOAD_DEFAULT;
        private boolean offline;

        @Override
        public void setCacheMode(int mode) {
            this.mode = mode;
        }

        @Override
        public int getCacheMode() {
            return mode;
        }

        @Override
        public boolean getAllowContentAccess() {
            return false;
        }

        @Override
        public boolean getAllowFileAccess() {
            return false;
        }

        @Override
        public void setAllowContentAccess(boolean allow) {
        }

        @Override
        public void setAllowFileAccess(boolean allow) {
        }

        @Override
        public boolean getBlockNetworkLoads() {
            return offline;
        }

        @Override
        public void setBlockNetworkLoads(boolean flag) {
            offline = flag;
        }
    }

    private static final class Tracing extends TracingController {
        @Override
        public boolean isTracing() {
            return false;
        }

        @Override
        public void start(TracingConfig config) {
            throw new UnsupportedOperationException("Chromium tracing unavailable");
        }

        @Override
        public boolean stop(OutputStream stream, Executor executor) {
            return false;
        }
    }

    private static final class Icons extends WebIconDatabase {
        @Override
        public void open(String path) {
        }

        @Override
        public void close() {
        }

        @Override
        public void removeAllIcons() {
        }

        @Override
        public void requestIconForPageUrl(String url, IconListener listener) {
            if (listener != null) listener.onReceivedIcon(url, null);
        }

        public void bulkRequestIconForPageUrl(ContentResolver resolver, String where, IconListener listener) {
        }

        @Override
        public void retainIconForPageUrl(String url) {
        }

        @Override
        public void releaseIconForPageUrl(String url) {
        }
    }
}
