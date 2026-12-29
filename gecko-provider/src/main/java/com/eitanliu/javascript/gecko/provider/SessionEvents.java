package com.eitanliu.javascript.gecko.provider;

import android.webkit.WebViewClient;

import com.eitanliu.javascript.gecko.IGeckoEvents;
import com.eitanliu.javascript.gecko.TextPayload;

import org.mozilla.geckoview.AllowOrDeny;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSession.PermissionDelegate.ContentPermission;
import org.mozilla.geckoview.WebRequestError;
import org.mozilla.geckoview.WebResponse;

import java.io.IOException;
import java.security.cert.CertificateEncodingException;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/** 事件均由 GeckoSession 在主线程派发。导航决策和页面脚本应答均异步返回，不阻塞 Binder。 */
final class SessionEvents implements GeckoSession.NavigationDelegate, GeckoSession.ProgressDelegate,
        GeckoSession.ContentDelegate, GeckoSession.ScrollDelegate, GeckoSession.HistoryDelegate,
        GeckoSession.PromptDelegate {
    private final RendererPage owner;
    final DocumentStart startup;
    private final IGeckoEvents client;
    private final Map<Integer, GeckoResult<AllowOrDeny>> decisions = new HashMap<>();
    private final Map<Integer, Consumer<String>> replies = new HashMap<>();
    private final Map<String, Document> documents = new LinkedHashMap<>();
    private final ArrayDeque<Evaluation> queued = new ArrayDeque<>();
    private record Evaluation(int id, String script) {
    }
    private Document document;
    private String current;
    private boolean back;
    private boolean forward;
    private boolean loading;
    private boolean failed;
    private boolean awaitingLocation;
    private String tentative;
    private String historyLocation;
    private boolean awaitingHistory;
    private final Runnable finish = this::finishLoad;
    private int nextId;
    int index = -1;
    volatile GeckoSession.SessionState snapshot;
    boolean offline = true;

    SessionEvents(RendererPage owner) {
        this.owner = owner;
        client = owner.client;
        startup = new DocumentStart(owner, () -> document);
    }

    void bind(GeckoSession session) {
        session.setNavigationDelegate(this);
        session.setProgressDelegate(this);
        session.setContentDelegate(this);
        session.setHistoryDelegate(this);
        session.setScrollDelegate(this);
        session.setPromptDelegate(this);
    }

    void loading(Document next) {
        close();
        snapshot = null;
        awaitingLocation = false;
        tentative = null;
        document = next;
        current = next.url;
        failed = false;
    }

    void close() {
        discardEvaluations();
        startup.cancel();
        awaitingHistory = false;
        owner.main.removeCallbacks(finish);
        for (GeckoResult<AllowOrDeny> pending : decisions.values()) pending.complete(AllowOrDeny.DENY);
        decisions.clear();
        for (Consumer<String> pending : replies.values()) pending.accept(null);
        replies.clear();
    }

    void fail(int code, String reason) {
        failed = true;
        owner.send(() -> client.error(current, code, reason));
    }

    @Override
    public GeckoResult<AllowOrDeny> onLoadRequest(GeckoSession session, LoadRequest request) {
        if (request.isDirectNavigation) return GeckoResult.allow();
        if (request.uri.startsWith("data:") && documents.containsKey(request.uri)) return GeckoResult.allow();
        if (request.target == TARGET_WINDOW_NEW) return GeckoResult.deny();
        int id = ++nextId;
        if (offline || !Document.network(request.uri)) {
            owner.send(() -> client.request(id, request.uri, request.hasUserGesture, request.isRedirect));
            return GeckoResult.deny();
        }
        GeckoResult<AllowOrDeny> decision = new GeckoResult<>();
        decisions.put(id, decision);
        owner.send(() -> client.request(id, request.uri, request.hasUserGesture, request.isRedirect));
        owner.main.postDelayed(() -> decide(id, false), 5000);
        return decision;
    }

    void decide(int id, boolean allow) {
        GeckoResult<AllowOrDeny> pending = decisions.remove(id);
        if (pending != null) pending.complete(allow && !offline ? AllowOrDeny.ALLOW : AllowOrDeny.DENY);
    }

    @Override
    public GeckoResult<AllowOrDeny> onSubframeLoadRequest(GeckoSession session, LoadRequest request) {
        return !offline && Document.network(request.uri) ? GeckoResult.allow() : GeckoResult.deny();
    }

    @Override
    public GeckoResult<String> onLoadError(GeckoSession session, String uri, WebRequestError error) {
        int code = switch (error.code) {
            case WebRequestError.ERROR_UNKNOWN_HOST -> WebViewClient.ERROR_HOST_LOOKUP;
            case WebRequestError.ERROR_NET_TIMEOUT -> WebViewClient.ERROR_TIMEOUT;
            case WebRequestError.ERROR_REDIRECT_LOOP -> WebViewClient.ERROR_REDIRECT_LOOP;
            case WebRequestError.ERROR_MALFORMED_URI -> WebViewClient.ERROR_BAD_URL;
            case WebRequestError.ERROR_SECURITY_BAD_CERT, WebRequestError.ERROR_SECURITY_SSL ->
                    WebViewClient.ERROR_FAILED_SSL_HANDSHAKE;
            case WebRequestError.ERROR_CONNECTION_REFUSED, WebRequestError.ERROR_OFFLINE ->
                    WebViewClient.ERROR_CONNECT;
            default -> WebViewClient.ERROR_UNKNOWN;
        };
        fail(code, "Gecko error " + error.code);
        return null;
    }

    @Override
    public void onPageStart(GeckoSession session, String url) {
        if (document == null || "about:blank".equals(url) || url.startsWith("javascript:")) return;
        awaitingLocation = Document.network(url);
        // 进度通知可能早于导航委托。由委托拒绝跳转，避免 stop 连同后续的脚本求值一起取消。
        if (awaitingLocation && (offline || document.local || !document.url.equals(url))) {
            tentative = url;
            return;
        }
        begin(url);
    }

    private void begin(String url) {
        if (awaitingHistory) finishLoad();
        if (url.startsWith("data:")) {
            Document saved = documents.get(url);
            if (saved != null) document = saved;
            if (document.local) {
                documents.put(url, document);
                if (documents.size() > 32) documents.remove(documents.keySet().iterator().next());
            }
        } else if (!url.equals(document.url)) {
            document = new Document(url, null, false, null);
        }
        current = document.publicUrl(url);
        historyLocation = null;
        failed = false;
        loading = true;
        owner.send(() -> client.started(current));
    }

    @Override
    public void onLocationChange(GeckoSession session, String url,
            List<ContentPermission> permissions, Boolean gesture) {
        if (document == null || url == null || url.equals("about:blank") || url.startsWith("javascript:")) return;
        if (offline && Document.network(url)) {
            session.stop();
            return;
        }
        if (awaitingLocation && Document.network(url)) {
            awaitingLocation = false;
            if (tentative != null) {
                tentative = null;
                begin(url);
                discardEvaluations();
            } else if (!url.equals(document.url)) {
                // 直接加载时 Gecko 可能只为入口报告开始，首次提交的地址才是重定向后的文档。
                document = new Document(url, null, false, null);
            }
        }
        current = document.publicUrl(url);
        location();
    }

    private void location() {
        if (current != null) owner.send(() -> client.location(current, back, forward));
    }

    @Override
    public void onCanGoBack(GeckoSession session, boolean canGoBack) {
        back = canGoBack;
        location();
    }

    @Override
    public void onCanGoForward(GeckoSession session, boolean canGoForward) {
        forward = canGoForward;
        location();
    }

    @Override
    public void onSessionStateChange(GeckoSession session, GeckoSession.SessionState state) {
        snapshot = state;
    }

    @Override
    public void onHistoryStateChange(GeckoSession session, HistoryList history) {
        if (history.isEmpty()) return;
        index = history.getCurrentIndex();
        if (index < 0 || index >= history.size()) return;
        back = index > 0;
        forward = index + 1 < history.size();
        location();
        int start = Math.max(0, index - 50);
        int length = Math.min(101, history.size() - start);
        String[] urls = new String[length];
        String[] titles = new String[length];
        for (int i = 0; i < length; i++) {
            HistoryItem item = history.get(i + start);
            Document saved = documents.get(item.getUri());
            String url = saved != null ? saved.historyUrl : item.getUri();
            urls[i] = url.startsWith("data:") ? "about:blank" : limit(url, 2048);
            titles[i] = limit(item.getTitle(), 512);
        }
        owner.send(() -> client.history(urls, titles, index - start));
        historyLocation = urls[index - start];
        if (awaitingHistory && historyMatches()) finishLoad();
    }

    private boolean historyMatches() {
        return current != null && (current.equals(historyLocation)
                || document.local && document.historyUrl.equals(historyLocation));
    }

    private static String limit(String value, int length) {
        return value != null && value.length() > length ? value.substring(0, length) : value;
    }

    @Override
    public void onTitleChange(GeckoSession session, String title) {
        if (document != null && title != null) owner.send(() -> client.title(limit(title, 8192)));
    }

    @Override
    public void onContextMenu(GeckoSession session, int screenX, int screenY, ContextElement element) {
        String image = element.type == ContextElement.TYPE_IMAGE ? element.srcUri : null;
        String title = element.linkText == null ? element.title : element.linkText;
        owner.send(() -> client.contextMenu(limit(element.linkUri, 16384), limit(image, 16384), limit(title, 4096)));
    }

    @Override
    public void onFocusRequest(GeckoSession session) {
        owner.send(client::focusRequested);
    }

    @Override
    public void onCloseRequest(GeckoSession session) {
        owner.send(client::closeRequested);
    }

    @Override
    public void onProgressChange(GeckoSession session, int progress) {
        if (loading) owner.send(() -> client.progress(progress));
    }

    @Override
    public void onSecurityChange(GeckoSession session, SecurityInformation info) {
        try {
            byte[] certificate = info.isSecure && info.certificate != null ? info.certificate.getEncoded() : null;
            owner.send(() -> client.security(certificate));
        } catch (CertificateEncodingException invalid) {
            owner.send(() -> client.security(null));
        }
    }

    @Override
    public void onFirstContentfulPaint(GeckoSession session) {
        if (document != null) owner.send(() -> client.committed(current));
    }

    @Override
    public void onPageStop(GeckoSession session, boolean success) {
        awaitingLocation = false;
        if (tentative != null) {
            tentative = null;
            // 导航未提交，当前 Document 仍有效。
            while (!queued.isEmpty()) {
                Evaluation item = queued.removeFirst();
                evaluate(session, item.id, item.script);
            }
        }
        if (!loading) return;
        loading = false;
        if (!success && !failed) fail(WebViewClient.ERROR_UNKNOWN, "Page load interrupted");
        // Gecko 的历史快照异步到达。先发布对应的快照，再通知宿主加载完成。
        if (success && !historyMatches()) {
            awaitingHistory = true;
            session.flushSessionState();
            owner.main.postDelayed(finish, 250);
        } else {
            finishLoad();
        }
    }

    private void finishLoad() {
        awaitingHistory = false;
        owner.main.removeCallbacks(finish);
        owner.send(() -> client.finished(current));
    }

    @Override
    public void onScrollChanged(GeckoSession session, int x, int y) {
        owner.send(() -> client.scroll(x, y));
    }

    @Override
    public void onExternalResponse(GeckoSession session, WebResponse response) {
        String type = response.headers.get("Content-Type");
        String disposition = response.headers.get("Content-Disposition");
        owner.send(() -> client.download(response.uri, type, disposition, -1));
        if (response.body != null) {
            try {
                response.body.close();
            } catch (IOException ignored) {
                // 交给宿主下载后不继续消费 Gecko 的流。
            }
        }
    }

    @Override
    public void onCrash(GeckoSession session) {
        owner.send(() -> client.exited(true));
        owner.release();
    }

    @Override
    public void onKill(GeckoSession session) {
        owner.send(() -> client.exited(false));
        owner.release();
    }

    void evaluate(GeckoSession session, int id, String script) {
        if (document == null) {
            owner.send(() -> client.result(id, new TextPayload("null")));
            return;
        }
        if (tentative != null) {
            queued.addLast(new Evaluation(id, script));
            return;
        }
        session.load(new GeckoSession.Loader().uri(document.evaluation(id, script)).referrer(session));
    }

    private void discardEvaluations() {
        while (!queued.isEmpty()) {
            int id = queued.removeFirst().id;
            if (id != 0) owner.send(() -> client.result(id, new TextPayload("null")));
        }
    }

    @Override
    public GeckoResult<PromptResponse> onTextPrompt(GeckoSession session, TextPrompt prompt) {
        String name = prompt.message;
        if (DocumentStart.PROMPT.equals(name)) return startup.request(prompt);
        if (document == null || name == null || prompt.defaultValue == null) return null;
        if (name.startsWith(document.token + ":")) {
            int id;
            try {
                id = Integer.parseInt(name.substring(document.token.length() + 1));
            } catch (NumberFormatException invalid) {
                return null;
            }
            if (id != 0) {
                TextPayload result = TextPayload.fits(prompt.defaultValue) ? new TextPayload(prompt.defaultValue) : null;
                owner.send(() -> client.result(id, result));
            }
            return GeckoResult.fromValue(prompt.confirm(""));
        }
        if (!name.equals(document.token)) return null;
        if (!TextPayload.fits(prompt.defaultValue)) return GeckoResult.fromValue(prompt.dismiss());
        int id = ++nextId;
        GeckoResult<PromptResponse> result = new GeckoResult<>();
        replies.put(id, text -> {
            if (!prompt.isComplete()) {
                result.complete(text == null ? prompt.dismiss() : prompt.confirm(text));
            }
        });
        owner.send(() -> client.message(id, current, new TextPayload(prompt.defaultValue)));
        owner.main.postDelayed(() -> reply(id, null), 5000);
        return result;
    }

    void reply(int id, TextPayload value) {
        Consumer<String> pending = replies.remove(id);
        if (pending != null) pending.accept(value == null ? null : value.text);
    }
}
