package android.webkit;

import android.os.Handler;
import android.os.Looper;

import java.io.IOException;
import java.net.CookiePolicy;
import java.net.HttpCookie;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.WeakHashMap;

/** 宿主的 CookieManager 兼容存储，不与其他宿主或默认 WebView 共享。 */
public final class GeckoCookies extends CookieManager {
    private record Assignment(HttpCookie cookie, String host, String line) {
    }

    private final java.net.CookieManager jar = new java.net.CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER);
    private final Map<WebView, Boolean> thirdParty = new WeakHashMap<>();
    private final List<Assignment> writes = new ArrayList<>();
    private final Map<String, String> visible = new LinkedHashMap<>();
    private volatile boolean accept = true;

    @Override
    public void setAcceptCookie(boolean enabled) {
        accept = enabled;
    }

    @Override
    public boolean acceptCookie() {
        return accept;
    }

    @Override
    public synchronized void setAcceptThirdPartyCookies(WebView view, boolean enabled) {
        thirdParty.put(view, enabled);
    }

    @Override
    public synchronized boolean acceptThirdPartyCookies(WebView view) {
        return Boolean.TRUE.equals(thirdParty.get(view));
    }

    @Override
    public void setCookie(String url, String value) {
        setCookie(url, value, null);
    }

    @Override
    public synchronized void setCookie(String url, String value, ValueCallback<Boolean> callback) {
        boolean success = false;
        try {
            URI uri = URI.create(url);
            if (accept && value != null && value.length() <= 4096 && uri.getHost() != null
                    && (uri.getScheme().equalsIgnoreCase("https")
                    || uri.getScheme().equalsIgnoreCase("http"))) {
                List<HttpCookie> items = HttpCookie.parse(value);
                for (HttpCookie item : items) {
                    if (item.getSecure() && !uri.getScheme().equalsIgnoreCase("https")) continue;
                    if (item.getDomain() != null && !CookiePolicy.ACCEPT_ORIGINAL_SERVER.shouldAccept(uri, item)) {
                        continue;
                    }
                    item.setVersion(0);
                    if (item.getDomain() == null) item.setDomain(uri.getHost());
                    if (item.getPath() == null) item.setPath("/");
                    jar.getCookieStore().add(uri, item);
                    visible.remove(url);
                    writes.removeIf(entry -> entry.cookie.equals(item));
                    if (!item.isHttpOnly() && items.size() == 1) {
                        writes.add(new Assignment(item, uri.getHost(), value));
                        if (writes.size() > 128) writes.remove(0);
                    }
                    success = true;
                }
            }
        } catch (IllegalArgumentException invalid) {
            success = false;
        }
        deliver(callback, success);
    }

    @Override
    public synchronized String getCookie(String url) {
        try {
            List<String> result = jar.get(URI.create(url), Collections.emptyMap()).get("Cookie");
            Map<String, String> pairs = new LinkedHashMap<>();
            if (result != null) collect(String.join("; ", result), pairs);
            collect(visible.get(url), pairs);
            return pairs.isEmpty() ? null : String.join("; ", pairs.values());
        } catch (IOException | IllegalArgumentException invalid) {
            return null;
        }
    }

    private static void collect(String line, Map<String, String> pairs) {
        if (line == null) return;
        for (String entry : line.split(";")) {
            String field = entry.trim();
            int equals = field.indexOf('=');
            if (equals > 0) pairs.put(field.substring(0, equals), field);
        }
    }

    /** 仅在真实 HTTP 主文档中消费同主机的写入，HttpOnly 永远不下发给页面脚本。 */
    public synchronized String[] forDocument(String url) {
        if (!accept) return null;
        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException invalid) {
            return null;
        }
        List<String> result = new ArrayList<>();
        writes.removeIf(entry -> {
            if (!entry.host.equalsIgnoreCase(uri.getHost())) return false;
            if (entry.cookie.getSecure() && !"https".equalsIgnoreCase(uri.getScheme())) return false;
            if (!entry.cookie.hasExpired() || entry.cookie.getMaxAge() == 0) result.add(entry.line);
            return true;
        });
        return result.toArray(new String[0]);
    }

    public synchronized void update(String url, String value) {
        if (!accept || value.length() > 32768) return;
        visible.put(url, value);
        if (visible.size() > 64) visible.remove(visible.keySet().iterator().next());
    }

    public String getCookie(String url, boolean privateBrowsing) {
        return privateBrowsing ? null : getCookie(url);
    }

    @Override
    public synchronized boolean hasCookies() {
        return !jar.getCookieStore().getCookies().isEmpty() || visible.values().stream().anyMatch(s -> !s.isEmpty());
    }

    public boolean hasCookies(boolean privateBrowsing) {
        return !privateBrowsing && hasCookies();
    }

    @Override
    public void removeAllCookie() {
        removeAllCookies(null);
    }

    @Override
    public synchronized void removeAllCookies(ValueCallback<Boolean> callback) {
        boolean present = hasCookies();
        writes.clear();
        visible.clear();
        jar.getCookieStore().removeAll();
        deliver(callback, present);
    }

    @Override
    public void removeSessionCookie() {
        removeSessionCookies(null);
    }

    @Override
    public synchronized void removeSessionCookies(ValueCallback<Boolean> callback) {
        writes.removeIf(entry -> entry.cookie.getMaxAge() < 0);
        visible.clear();
        boolean removed = false;
        for (HttpCookie cookie : jar.getCookieStore().getCookies()) {
            if (cookie.getMaxAge() < 0) removed |= jar.getCookieStore().remove(null, cookie);
        }
        deliver(callback, removed);
    }

    private static void deliver(ValueCallback<Boolean> callback, boolean value) {
        if (callback == null) return;
        Handler target = new Handler(Looper.myLooper() == null ? Looper.getMainLooper() : Looper.myLooper());
        target.post(() -> callback.onReceiveValue(value));
    }

    @Override
    public void removeExpiredCookie() {
        jar.getCookieStore().getCookies();
    }

    @Override
    public void flush() {
    }

    protected boolean allowFileSchemeCookiesImpl() {
        return false;
    }

    protected void setAcceptFileSchemeCookiesImpl(boolean enabled) {
    }
}
