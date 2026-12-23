package com.eitanliu.javascript.gecko;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.print.PrintDocumentAdapter;
import android.view.SurfaceControlViewHost;
import android.webkit.ConsoleMessage;
import android.webkit.DownloadListener;
import android.webkit.GeckoHitTestResult;
import android.webkit.GeckoMessagePort;
import android.webkit.GeckoResourceError;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebViewRenderProcess;
import android.webkit.WebViewRenderProcessClient;

import androidx.annotation.RequiresApi;

import org.json.JSONArray;
import org.json.JSONException;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.Supplier;

/** 系统入口和显式入口共用的原生 WebView 行为。所有宿主回调回到创建 WebView 的线程。 */
@RequiresApi(30)
public class GeckoPage {
    private final Handler handler = new Handler(Objects.requireNonNull(Looper.myLooper()));
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService calls = Executors.newSingleThreadExecutor();
    private final String packageName;
    private final String suffix;
    private final GeckoSettings settings;
    private final PageScripts scripts = new PageScripts();
    private final Map<Integer, ValueCallback<String>> pending = new HashMap<>();
    private final Events events = new Events();
    private WebView webView;
    private WebViewClient client = new WebViewClient();
    private WebChromeClient chrome;
    private WebViewRenderProcessClient renderClient;
    private DownloadListener download;
    private WebView.FindListener finder;
    private PageConnection connection;
    private Future<?> request;
    private PageLoader.Load local;
    private NavigationHistory history = new NavigationHistory(new String[0], new String[0], -1);
    private int sequence;
    private int navigation;
    private int progress;
    private int scrollX;
    private int scrollY;
    private int contentWidth;
    private int contentHeight;
    private String url;
    private String original;
    private String title;
    private SslCertificate certificate;
    private GeckoHitTestResult hit = new GeckoHitTestResult(null, null, null);
    private boolean back;
    private boolean forward;
    private boolean privateMode;
    private boolean paused;
    private boolean networkUp = true;
    private boolean finished;
    private boolean gone;
    private float scale = 1f;
    private float initialScale = 1f;
    private int priority = WebView.RENDERER_PRIORITY_IMPORTANT;
    private boolean waived;

    public GeckoPage(WebView view, String packageName, String suffix, String agent) {
        this.webView = view;
        this.packageName = packageName;
        this.suffix = suffix;
        boolean internet = view.getContext().checkSelfPermission(Manifest.permission.INTERNET)
                == PackageManager.PERMISSION_GRANTED;
        settings = new GeckoSettings(internet, agent, this::configure);
    }

    public void init(Map<String, Object> interfaces, boolean privateBrowsing) {
        privateMode = privateBrowsing;
        if (interfaces != null) interfaces.forEach((name, object) -> scripts.addInterface(object, name));
        connection = new PageConnection(webView, packageName, suffix, privateMode, events, handler,
                () -> exited(true));
        configure();
    }

    private void configure() {
        if (Looper.myLooper() != handler.getLooper()) {
            handler.post(this::configure);
        } else if (connection != null && !gone) {
            connection.send(settings::applyTo);
        }
    }

    public final PageScripts scripts() {
        return scripts;
    }

    protected String[] documentCookies(String url) {
        return null;
    }

    protected void receivedCookies(String url, String cookies) {
    }

    void updateCookies(String address, String value) {
        if (!privateMode && local == null && Objects.equals(address, url)) receivedCookies(address, value);
    }

    public final WebView view() {
        return webView;
    }

    public final void measureSurface(int width, int height) {
        if (connection != null) connection.measure(width, height);
    }

    private void post(Runnable callback) {
        handler.post(() -> {
            if (webView != null && !gone) callback.run();
        });
    }

    private void cancelRequest() {
        navigation++;
        if (request != null) request.cancel(true);
        request = null;
    }

    private void start(String location) {
        cancelRequest();
        original = location;
        progress = 0;
        finished = false;
    }

    private void submit(PageLoader.Load load) {
        submit(load, false, null);
    }

    private void submit(PageLoader.Load load, boolean replace, String snapshot) {
        local = load.body() == null ? null : load;
        TextPayload startup = settings.getJavaScriptEnabled() && load.body() != null
                ? scripts.startup(load.url(), null, chrome != null) : null;
        connection.send(remote -> load.submit(remote, startup, replace, snapshot));
    }

    public void loadUrl(String url) {
        loadUrl(url, Collections.emptyMap());
    }

    public void loadUrl(String url, Map<String, String> headers) {
        if (webView == null || url == null) return;
        if (url.regionMatches(true, 0, "javascript:", 0, 11)) {
            evaluateJavaScript(Uri.decode(url.substring(11)), null);
        } else if (url.regionMatches(true, 0, "data:", 0, 5)) {
            start("about:blank");
            try {
                submit(PageLoader.dataUri(url));
            } catch (IllegalArgumentException error) {
                loadError(original, WebViewClient.ERROR_BAD_URL, error.getMessage());
            }
        } else if (url.isEmpty() || url.equals("about:blank")) {
            loadData("", "text/html", null);
        } else {
            request(url, headers == null ? Collections.emptyMap() : new HashMap<>(headers), null, null);
        }
    }

    public void postUrl(String url, byte[] postData) {
        if (webView == null || url == null) return;
        if ("null".equals(Origin.of(url))) loadUrl(url);
        else request(url, Collections.emptyMap(), postData == null ? new byte[0] : postData.clone(), null);
    }

    private void request(String url, Map<String, String> headers, byte[] postData, String snapshot) {
        start(url);
        int serial = navigation;
        Context context = webView.getContext().getApplicationContext();
        WebViewClient current = client;
        boolean offline = settings.getBlockNetworkLoads() || settings.getCacheMode() == WebSettings.LOAD_CACHE_ONLY;
        boolean content = settings.getAllowContentAccess();
        request = io.submit(() -> {
            try {
                PageLoader.Load load = PageLoader.request(context, current, this, url, headers, postData,
                        offline, content);
                post(() -> {
                    if (navigation == serial) submit(load, false, snapshot);
                });
            } catch (IOException | RuntimeException error) {
                post(() -> {
                    if (navigation == serial) loadError(url, WebViewClient.ERROR_IO, error.getMessage());
                });
            }
        });
    }

    public void loadData(String data, String mime, String encoding) {
        loadDataWithBaseURL(null, data, mime, encoding, null);
    }

    public void loadDataWithBaseURL(String base, String data, String mime, String encoding, String historyUrl) {
        if (webView == null) return;
        start(base == null ? "about:blank" : base);
        try {
            submit(PageLoader.data(base, data, mime, encoding, historyUrl));
        } catch (IllegalArgumentException error) {
            loadError(original, WebViewClient.ERROR_BAD_URL, error.getMessage());
        }
    }

    private void loadError(String location, int code, String reason) {
        if (webView == null) return;
        String address = location == null ? "about:blank" : location;
        client.onReceivedError(webView, new PageRequest(address, false, false, "GET", Collections.emptyMap()),
                new GeckoResourceError(code, reason == null ? "WebView error" : reason));
    }

    public void evaluateJavaScript(String script, ValueCallback<String> callback) {
        if (webView == null || gone || !TextPayload.fits(script)) {
            if (callback != null) handler.post(() -> callback.onReceiveValue("null"));
            return;
        }
        int id = callback != null ? ++sequence : 0;
        if (callback != null) {
            pending.put(id, callback);
            handler.postDelayed(() -> complete(id, "null"), 10000);
        }
        connection.send(remote -> remote.evaluate(id, new TextPayload(script)));
    }

    private void complete(int id, String result) {
        ValueCallback<String> callback = pending.remove(id);
        if (callback != null) callback.onReceiveValue(result);
    }

    private void cancelScripts() {
        for (Integer id : new ArrayList<>(pending.keySet())) complete(id, "null");
    }

    void reply(int id, String value) {
        connection.send(remote -> remote.reply(id, new TextPayload(value)));
    }

    void asyncReply(int id, Supplier<String> result) {
        calls.submit(() -> {
            String value = result.get();
            post(() -> reply(id, value));
        });
    }

    public void addJavascriptInterface(Object object, String name) {
        scripts.addInterface(object, name);
    }

    public void removeJavascriptInterface(String name) {
        scripts.removeInterface(name);
    }

    public WebMessagePort[] createWebMessageChannel() {
        return GeckoMessagePort.pair();
    }

    public void postMessageToMainFrame(WebMessage message, Uri target) {
        if (message == null || target == null) return;
        String origin = Origin.of(url);
        if (!target.equals(Uri.EMPTY) && !"*".equals(target.toString())
                && (origin.equals("null") || !origin.equals(Origin.of(target.toString())))) return;
        scripts.transfer(this, message, origin);
    }

    void deliver(String script) {
        post(() -> evaluateJavaScript(script, null));
    }

    public void insertVisualStateCallback(long id, WebView.VisualStateCallback callback) {
        if (webView == null) return;
        evaluateJavaScript("document.readyState", ignored -> {
            if (webView != null) handler.post(() -> {
                if (webView != null) callback.onComplete(id);
            });
        });
    }

    public String getUrl() {
        return url;
    }

    public String getOriginalUrl() {
        return original;
    }

    public String getTitle() {
        return title;
    }

    public int getProgress() {
        return progress;
    }

    public Bitmap getFavicon() {
        return null;
    }

    public WebSettings getSettings() {
        return settings;
    }

    public SslCertificate getCertificate() {
        return certificate;
    }

    public PrintDocumentAdapter createPrintDocumentAdapter(String documentName) {
        return new GeckoPrintAdapter(connection, documentName, handler);
    }

    public void saveWebArchive(String filename) {
        saveWebArchive(filename, false, null);
    }

    public void saveWebArchive(String basename, boolean auto, ValueCallback<String> callback) {
        if (!settings.getJavaScriptEnabled() || !finished || webView == null || gone) {
            if (callback != null) handler.post(() -> callback.onReceiveValue(null));
            return;
        }
        String address = url;
        int serial = navigation;
        String script = "(document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '')"
                + "+document.documentElement.outerHTML";
        evaluateJavaScript(script, value -> {
            if (webView == null || gone || serial != navigation || !Objects.equals(address, url)) {
                if (callback != null) callback.onReceiveValue(null);
                return;
            }
            io.execute(() -> {
                String path = PageArchive.write(basename, auto, address, value);
                if (callback != null) handler.post(() -> callback.onReceiveValue(path));
            });
        });
    }

    void console(String level, String address, String text) {
        if (chrome == null || !Objects.equals(address, url)) return;
        ConsoleMessage.MessageLevel severity = switch (level) {
            case "error" -> ConsoleMessage.MessageLevel.ERROR;
            case "warn" -> ConsoleMessage.MessageLevel.WARNING;
            case "debug" -> ConsoleMessage.MessageLevel.DEBUG;
            case "info" -> ConsoleMessage.MessageLevel.TIP;
            default -> ConsoleMessage.MessageLevel.LOG;
        };
        chrome.onConsoleMessage(new ConsoleMessage(text, address, 0, severity));
    }

    public void setWebViewClient(WebViewClient value) {
        client = value != null ? value : new WebViewClient();
    }

    public WebViewClient getWebViewClient() {
        return client;
    }

    public void setWebChromeClient(WebChromeClient value) {
        chrome = value;
    }

    public WebChromeClient getWebChromeClient() {
        return chrome;
    }

    public void setDownloadListener(DownloadListener value) {
        download = value;
    }

    public void setFindListener(WebView.FindListener listener) {
        finder = listener;
    }

    public int findAll(String text) {
        findAllAsync(text);
        return 0;
    }

    public void findAllAsync(String text) {
        connection.send(remote -> remote.find(text == null ? "" : text, false));
    }

    public void findNext(boolean forward) {
        connection.send(remote -> remote.find(null, !forward));
    }

    public void clearMatches() {
        findAllAsync("");
    }

    public void stopLoading() {
        cancelRequest();
        connection.send(IGeckoPage::stop);
    }

    public void reload() {
        cancelRequest();
        if (local != null && local.url().equals(url)) submit(local, true, null);
        else connection.send(IGeckoPage::reload);
    }

    public boolean canGoBack() {
        return back;
    }

    public boolean canGoForward() {
        return forward;
    }

    public boolean canGoBackOrForward(int steps) {
        if (steps == 1) return forward;
        if (steps == -1) return back;
        int target = history.getCurrentIndex() + steps;
        return target >= 0 && target < history.getSize();
    }

    public void goBackOrForward(int steps) {
        if (canGoBackOrForward(steps)) {
            cancelRequest();
            connection.send(remote -> remote.navigate(steps));
        }
    }

    public void goBack() {
        goBackOrForward(-1);
    }

    public void goForward() {
        goBackOrForward(1);
    }

    public WebBackForwardList copyBackForwardList() {
        return history.clone();
    }

    public void clearHistory() {
        connection.send(IGeckoPage::clearHistory);
    }

    public WebBackForwardList saveState(Bundle out) {
        if (privateMode || local != null || out == null || "null".equals(Origin.of(url))) return null;
        out.putString("gecko.url", url);
        out.putString("gecko.snapshot", connection.save(url));
        return copyBackForwardList();
    }

    public WebBackForwardList restoreState(Bundle in) {
        if (in == null || url != null || privateMode) return null;
        String location = in.getString("gecko.url");
        if ("null".equals(Origin.of(location))) return null;
        request(location, Collections.emptyMap(), null, in.getString("gecko.snapshot"));
        return new NavigationHistory(new String[]{location}, new String[]{null}, 0);
    }

    public boolean isPrivateBrowsingEnabled() {
        return privateMode;
    }

    public void onPause() {
        paused = true;
        connection.send(remote -> remote.setActive(false));
    }

    public void onResume() {
        paused = false;
        connection.send(remote -> remote.setActive(true));
    }

    public boolean isPaused() {
        return paused;
    }

    public void setNetworkAvailable(boolean available) {
        if (networkUp == available) return;
        networkUp = available;
        if (finished) updateNetwork();
    }

    private void updateNetwork() {
        evaluateJavaScript("Object.defineProperty(navigator,'onLine',{configurable:true,value:"
                + networkUp + "});window.dispatchEvent(new Event('" + (networkUp ? "online" : "offline") + "'))",
                null);
    }

    public void setInitialScale(int percent) {
        initialScale = percent <= 0 ? 1f : Math.max(0.2f, Math.min(5f, percent / 100f));
    }

    public void documentHasImages(Message response) {
        if (response == null) return;
        evaluateJavaScript("document.images.length>0", value -> {
            response.arg1 = "true".equals(value) ? 1 : 0;
            response.sendToTarget();
        });
    }

    public WebView.HitTestResult getHitTestResult() {
        return hit;
    }

    public void requestFocusNodeHref(Message message) {
        if (message == null) return;
        if (hit.link != null || hit.image != null) {
            sendHit(message, hit.link, hit.image, hit.title);
            return;
        }
        evaluateJavaScript("(()=>{const el=document.activeElement;return [el?.href,"
                + "el?.querySelector('img')?.src,el?.textContent]})()", value -> {
            try {
                JSONArray data = new JSONArray(value);
                sendHit(message, data.optString(0, null), data.optString(1, null), data.optString(2, null));
            } catch (JSONException invalid) {
                sendHit(message, null, null, null);
            }
        });
    }

    private void sendHit(Message message, String link, String image, String title) {
        Bundle info = message.getData();
        info.putString("url", link);
        info.putString("src", image);
        info.putString("title", title);
        message.sendToTarget();
    }

    public void requestImageRef(Message message) {
        if (message == null) return;
        message.getData().putString("url", hit.image);
        message.sendToTarget();
    }

    public boolean pageUp(boolean top) {
        if (!finished) return false;
        evaluateJavaScript(top ? "scrollTo(0,0)" : "scrollBy(0,-innerHeight)", null);
        return true;
    }

    public boolean pageDown(boolean bottom) {
        if (!finished) return false;
        evaluateJavaScript(bottom ? "scrollTo(0,document.documentElement.scrollHeight)"
                : "scrollBy(0,innerHeight)", null);
        return true;
    }

    public void flingScroll(int x, int y) {
        evaluateJavaScript("scrollBy({left:" + x / 4 + ",top:" + y / 4 + ",behavior:'smooth'})", null);
    }

    public int getContentHeight() {
        return contentHeight;
    }

    public int getContentWidth() {
        return contentWidth;
    }

    void dimensions(int width, int height) {
        contentWidth = Math.max(0, width);
        contentHeight = Math.max(0, height);
    }

    public int scrollX() {
        return scrollX;
    }

    public int scrollY() {
        return scrollY;
    }

    public float getScale() {
        return scale;
    }

    public boolean canZoomIn() {
        return settings.supportZoom() && scale < 5;
    }

    public boolean canZoomOut() {
        return settings.supportZoom() && scale > 0.2f;
    }

    public boolean zoomBy(float factor) {
        if (!settings.supportZoom() || !Float.isFinite(factor) || factor <= 0) return false;
        float next = Math.max(0.2f, Math.min(5f, scale * factor));
        if (scale == next) return false;
        float previous = scale;
        scale = next;
        evaluateJavaScript("document.documentElement.style.zoom=" + next, null);
        client.onScaleChanged(webView, previous, scale);
        return true;
    }

    public boolean zoomIn() {
        return zoomBy(1.25f);
    }

    public boolean zoomOut() {
        return zoomBy(0.8f);
    }

    public void setRendererPriorityPolicy(int priority, boolean waived) {
        this.priority = priority;
        this.waived = waived;
    }

    public int getRendererRequestedPriority() {
        return priority;
    }

    public boolean getRendererPriorityWaivedWhenNotVisible() {
        return waived;
    }

    public WebViewRenderProcess getWebViewRenderProcess() {
        return null;
    }

    public void setWebViewRenderProcessClient(Executor executor, WebViewRenderProcessClient value) {
        renderClient = value;
    }

    public WebViewRenderProcessClient getWebViewRenderProcessClient() {
        return renderClient;
    }

    public void clearStorage() {
        post(() -> connection.send(IGeckoPage::clearStorage));
    }

    private void exited(boolean crashed) {
        if (webView == null || gone) return;
        gone = true;
        cancelRequest();
        cancelScripts();
        client.onRenderProcessGone(webView, new RenderProcessGoneDetail() {
            @Override
            public boolean didCrash() {
                return crashed;
            }

            @Override
            public int rendererPriorityAtExit() {
                return priority;
            }
        });
    }

    public void destroy() {
        if (webView == null) return;
        webView = null;
        local = null;
        cancelRequest();
        handler.removeCallbacksAndMessages(null);
        connection.close();
        scripts.clear();
        cancelScripts();
        io.shutdownNow();
        calls.shutdownNow();
        client = new WebViewClient();
        chrome = null;
        finder = null;
        download = null;
        renderClient = null;
    }

    protected void scrollChanged(int x, int y, int oldX, int oldY) {
    }

    private final class Events extends IGeckoEvents.Stub {
        @Override
        public void prepare(int id, String url) {
            post(() -> {
                TextPayload startup = settings.getJavaScriptEnabled()
                        ? scripts.startup(url, privateMode ? null : documentCookies(url), chrome != null) : null;
                connection.send(remote -> remote.startDocument(id, startup));
            });
        }

        @Override
        public void surface(SurfaceControlViewHost.SurfacePackage value, int generation) {
            handler.post(() -> connection.accept(value, generation));
        }

        @Override
        public void started(String location) {
            post(() -> {
                scripts.navigating();
                url = location;
                certificate = null;
                hit = new GeckoHitTestResult(null, null, null);
                scale = 1f;
                title = null;
                finished = false;
                progress = 0;
                client.onPageStarted(webView, location, null);
            });
        }

        @Override
        public void location(String location, boolean canBack, boolean canForward) {
            post(() -> {
                back = canBack;
                forward = canForward;
                if (!location.equals(url)) client.doUpdateVisitedHistory(webView, location, false);
                url = location;
            });
        }

        @Override
        public void progress(int percent) {
            post(() -> updateProgress(percent));
        }

        private void updateProgress(int percent) {
            progress = percent;
            if (chrome != null) chrome.onProgressChanged(webView, percent);
        }

        @Override
        public void title(String value) {
            post(() -> {
                title = value;
                if (chrome != null) chrome.onReceivedTitle(webView, value);
            });
        }

        @Override
        public void security(byte[] bytes) {
            post(() -> {
                certificate = null;
                if (bytes == null) return;
                try {
                    CertificateFactory factory = CertificateFactory.getInstance("X.509");
                    certificate = new SslCertificate((X509Certificate) factory.generateCertificate(
                            new ByteArrayInputStream(bytes)));
                } catch (CertificateException invalid) {
                    // 当前页面没有可显示的证书，不保留前一页的身份信息。
                }
            });
        }

        @Override
        public void contextMenu(String link, String image, String title) {
            post(() -> {
                hit = new GeckoHitTestResult(link, image, title);
                webView.performLongClick();
            });
        }

        @Override
        public void focusRequested() {
            post(() -> {
                if (chrome != null) chrome.onRequestFocus(webView);
            });
        }

        @Override
        public void closeRequested() {
            post(() -> {
                if (chrome != null) chrome.onCloseWindow(webView);
            });
        }

        @Override
        public void committed(String location) {
            post(() -> client.onPageCommitVisible(webView, location));
        }

        @Override
        public void finished(String location) {
            post(() -> {
                url = location;
                finished = true;
                if (initialScale != 1f) zoomBy(initialScale / scale);
                if (!networkUp) updateNetwork();
                if (progress != 100) updateProgress(100);
                if (webView != null) client.onPageFinished(webView, location);
            });
        }

        @Override
        public void error(String location, int code, String reason) {
            post(() -> loadError(location, code, reason));
        }

        @Override
        public void request(int id, String location, boolean gesture, boolean redirect) {
            post(() -> {
                PageRequest request = new PageRequest(location, gesture, redirect, "GET", Collections.emptyMap());
                boolean allow = !client.shouldOverrideUrlLoading(webView, request)
                        && PageLoader.allowed(location, settings.getBlockNetworkLoads());
                connection.send(remote -> remote.decide(id, allow));
            });
        }

        @Override
        public void history(String[] urls, String[] titles, int index) {
            post(() -> history = new NavigationHistory(urls, titles, index));
        }

        @Override
        public void result(int id, TextPayload value) {
            post(() -> complete(id, value == null ? "null" : value.text));
        }

        @Override
        public void message(int id, String origin, TextPayload value) {
            post(() -> scripts.receive(GeckoPage.this, id, origin, value.text));
        }

        @Override
        public void download(String url, String mime, String disposition, long length) {
            post(() -> {
                if (download != null) {
                    download.onDownloadStart(url, settings.getUserAgentString(), disposition, mime, length);
                }
            });
        }

        @Override
        public void scroll(int x, int y) {
            post(() -> {
                int oldX = scrollX;
                int oldY = scrollY;
                scrollX = x;
                scrollY = y;
                scrollChanged(x, y, oldX, oldY);
            });
        }

        @Override
        public void found(int index, int total) {
            post(() -> {
                if (finder != null) finder.onFindResultReceived(index, total, true);
            });
        }

        @Override
        public void exited(boolean crashed) {
            post(() -> GeckoPage.this.exited(crashed));
        }
    }
}
