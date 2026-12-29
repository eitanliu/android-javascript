package com.eitanliu.javascript.gecko.provider;

import android.os.Binder;
import android.os.Handler;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.util.Log;
import android.view.SurfaceControlViewHost;
import android.webkit.WebViewClient;

import com.eitanliu.javascript.gecko.IGeckoEvents;
import com.eitanliu.javascript.gecko.IGeckoPage;
import com.eitanliu.javascript.gecko.TextPayload;

import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSessionSettings;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** 每个页面一条有序 Binder 通道。调用者死亡与显式销毁共用相同的释放路径。 */
final class RendererPage extends IGeckoPage.Stub implements IBinder.DeathRecipient {
    private static final String TAG = "GeckoRenderer";
    private static final Set<String> MANAGED_HEADERS = Set.of("host", "connection", "transfer-encoding",
            "content-length", "upgrade", "cookie", "origin", "referer", "accept-encoding", "user-agent");
    final int uid;
    final Handler main;
    final String profile;
    final IGeckoEvents client;
    private final GeckoRendererService service;
    private final boolean internet;
    private final boolean privateBrowsing;
    private final PageSurface surface = new PageSurface();
    private final SessionEvents events;
    private GeckoSession session;
    private boolean released;
    private int navigation;
    private boolean offline;
    private boolean javaScript;
    private boolean images = true;
    private boolean blockNetworkImage;
    private boolean noCache;
    private boolean wideViewport;
    private int textZoom = 100;
    private ParcelFileDescriptor printing;

    RendererPage(GeckoRendererService service, IGeckoEvents client, Handler main, int uid,
            String profile, boolean internet, boolean privateBrowsing) {
        this.service = service;
        this.client = client;
        this.main = main;
        this.uid = uid;
        this.profile = uid + "-" + profile;
        this.internet = internet;
        this.privateBrowsing = privateBrowsing;
        events = new SessionEvents(this);
        offline = !internet;
    }

    void start() {
        if (released) return;
        try {
            GeckoRuntime runtime = service.runtime();
            GeckoSessionSettings settings = new GeckoSessionSettings.Builder()
                    .usePrivateMode(privateBrowsing)
                    .contextId(profile)
                    .allowJavascript(false)
                    .suspendMediaWhenInactive(true)
                    .build();
            session = new GeckoSession(settings);
            events.bind(session);
            session.open(runtime);
            session.setActive(true);
        } catch (RuntimeException | LinkageError error) {
            Log.e(TAG, "Cannot open Gecko session", error);
            send(() -> client.exited(true));
            release();
        }
    }

    interface Delivery {
        void deliver() throws RemoteException;
    }

    void send(Delivery delivery) {
        if (released) return;
        try {
            delivery.deliver();
        } catch (RemoteException ex) {
            release();
        }
    }

    private void checkCaller() {
        if (Binder.getCallingUid() != uid) throw new SecurityException("Foreign WebView handle");
    }

    String save(String url) {
        checkCaller();
        return privateBrowsing ? null : SessionSnapshots.save(profile, url, events.snapshot, main);
    }

    private void run(Runnable command) {
        checkCaller();
        main.post(() -> {
            if (released) return;
            try {
                command.run();
            } catch (RuntimeException error) {
                Log.e(TAG, "Cannot complete WebView command", error);
                events.fail(WebViewClient.ERROR_UNKNOWN, "WebView command failed");
            }
        });
    }

    @Override
    public void attach(IBinder token, int display, int width, int height, int generation) {
        run(() -> {
            SurfaceControlViewHost.SurfacePackage result =
                    surface.attach(service, session, token, display, width, height);
            try {
                send(() -> client.surface(result, generation));
            } finally {
                if (result != null) result.release();
            }
        });
    }

    @Override
    public void resize(int width, int height) {
        run(() -> surface.resize(width, height));
    }

    @Override
    public void detach() {
        run(surface::detach);
    }

    @Override
    public void configure(boolean javaScript, String agent, boolean blockNetwork,
            boolean wideViewport, int textZoom, boolean images, boolean blockNetworkImage, boolean noCache) {
        run(() -> {
            this.javaScript = javaScript;
            this.images = images;
            this.blockNetworkImage = blockNetworkImage;
            this.noCache = noCache;
            this.wideViewport = wideViewport;
            this.textZoom = Math.min(500, Math.max(1, textZoom));
            offline = !internet || blockNetwork;
            events.offline = offline;
            GeckoSessionSettings settings = session.getSettings();
            settings.setAllowJavascript(javaScript);
            settings.setUserAgentOverride(agent);
            settings.setViewportMode(GeckoSessionSettings.VIEWPORT_MODE_MOBILE);
        });
    }

    @Override
    public void load(String url, String[] headers, TextPayload body, String mime,
            String historyUrl, TextPayload startup, boolean replace, String snapshot) {
        run(() -> {
            int request = ++navigation;
            Document doc = new Document(url, historyUrl, body != null, startup);
            events.loading(doc);
            GeckoSession.Loader loader;
            if (body != null) {
                loader = doc.content(body, mime, offline, images, blockNetworkImage, textZoom,
                        javaScript, wideViewport);
            } else if (Document.network(url) && !offline) {
                loader = new GeckoSession.Loader().uri(url);
                if (headers != null) {
                    Map<String, String> fields = new LinkedHashMap<>();
                    for (int i = 0; i + 1 < headers.length; i += 2) {
                        String key = headers[i];
                        String value = headers[i + 1];
                        if (key == null || value == null || !key.matches("[a-zA-Z0-9._-]+")) continue;
                        String name = key.toLowerCase(Locale.ROOT);
                        if (name.startsWith("proxy-") || name.startsWith("sec-") || MANAGED_HEADERS.contains(name)) {
                            continue;
                        }
                        if (value.chars().noneMatch(c -> c < 32 || c == 127)) fields.put(key, value);
                    }
                    loader.additionalHeaders(fields).headerFilter(GeckoSession.HEADER_FILTER_UNRESTRICTED_UNSAFE);
                }
            } else {
                events.fail(WebViewClient.ERROR_UNSUPPORTED_SCHEME, "Navigation blocked");
                return;
            }
            int flags = noCache ? GeckoSession.LOAD_FLAGS_BYPASS_CACHE : 0;
            if (replace) flags |= GeckoSession.LOAD_FLAGS_REPLACE_HISTORY;
            loader.flags(flags);
            GeckoSession.SessionState saved = privateBrowsing || doc.local || snapshot == null
                    ? null : SessionSnapshots.get(snapshot, profile, url);
            Runnable start = () -> {
                if (saved == null) session.load(loader);
                else session.restoreState(saved);
            };
            if (!offline && javaScript) {
                service.documentExtension().accept(extension -> {
                    if (released || request != navigation) return;
                    if (offline && !doc.local) {
                        events.fail(WebViewClient.ERROR_CONNECT, "Network is disabled");
                        return;
                    }
                    events.startup.attach(extension, session);
                    start.run();
                }, error -> {
                    if (released || request != navigation) return;
                    Log.e(TAG, "Document start unavailable", error);
                    events.fail(WebViewClient.ERROR_UNKNOWN, "Document script unavailable");
                });
            } else {
                start.run();
            }
        });
    }

    @Override
    public void evaluate(int id, TextPayload script) {
        run(() -> {
            if (javaScript && script != null) events.evaluate(session, id, script.text);
            else send(() -> client.result(id, new TextPayload("null")));
        });
    }

    @Override
    public void navigate(int steps) {
        run(() -> {
            if (steps == -1) session.goBack(false);
            else if (steps == 1) session.goForward(false);
            else if (steps != 0) session.gotoHistoryIndex(events.index + steps);
        });
    }

    @Override
    public void decide(int id, boolean allow) {
        run(() -> events.decide(id, allow));
    }

    @Override
    public void reply(int id, TextPayload value) {
        run(() -> events.reply(id, value));
    }

    @Override
    public void startDocument(int id, TextPayload script) {
        run(() -> events.startup.supply(id, script));
    }

    @Override
    public void printPdf(ParcelFileDescriptor pipe) {
        checkCaller();
        if (pipe == null) return;
        main.post(() -> {
            if (released || printing != null) {
                closePipe(pipe);
                return;
            }
            printing = pipe;
            session.saveAsPdf().accept(input -> {
                Thread writer = new Thread(() -> writePdf(input, pipe), "Gecko PDF");
                writer.start();
            }, error -> {
                closePipe(pipe);
                printing = null;
            });
        });
    }

    private void writePdf(InputStream input, ParcelFileDescriptor pipe) {
        try (input; OutputStream output = new ParcelFileDescriptor.AutoCloseOutputStream(pipe)) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) >= 0) output.write(buffer, 0, count);
        } catch (IOException cancelled) {
            closePipe(pipe);
        } finally {
            main.post(() -> printing = null);
        }
    }

    private static void closePipe(ParcelFileDescriptor pipe) {
        try {
            pipe.closeWithError("Gecko PDF interrupted");
        } catch (IOException ignored) {
            // 宿主可以在生成结束前取消任务并关闭管道。
        }
    }

    @Override
    public void reload() {
        run(() -> session.reload(noCache ? GeckoSession.LOAD_FLAGS_BYPASS_CACHE : 0));
    }

    @Override
    public void stop() {
        run(() -> {
            navigation++;
            session.stop();
        });
    }

    @Override
    public void setActive(boolean active) {
        run(() -> session.setActive(active));
    }

    @Override
    public void clearHistory() {
        run(() -> session.purgeHistory());
    }

    @Override
    public void clearStorage() {
        run(() -> {
            SessionSnapshots.clear(profile);
            service.runtime().getStorageController().clearDataForSessionContext(profile);
        });
    }

    @Override
    public void find(String text, boolean backwards) {
        run(() -> {
            if ("".equals(text)) {
                session.getFinder().clear();
                return;
            }
            int flags = backwards ? GeckoSession.FINDER_FIND_BACKWARDS : GeckoSession.FINDER_FIND_FORWARD;
            session.getFinder().find(text, flags).accept(
                    result -> send(() -> client.found(Math.max(0, result.current - 1), result.total)),
                    error -> send(() -> client.found(0, 0)));
        });
    }

    @Override
    public void close() {
        checkCaller();
        main.post(this::release);
    }

    @Override
    public void binderDied() {
        main.post(this::release);
    }

    void release() {
        if (released) return;
        released = true;
        if (printing != null) closePipe(printing);
        client.asBinder().unlinkToDeath(this, 0);
        service.released(this);
        events.close();
        surface.detach();
        if (session != null && session.isOpen()) session.close();
        session = null;
    }
}
