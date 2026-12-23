package android.webkit;

import android.os.Handler;
import android.os.Looper;

import java.util.ArrayDeque;
import java.util.function.Consumer;

/** WebMessagePort 的构造器在 SDK 中为包可见，实际通道随页面销毁。 */
public final class GeckoMessagePort extends WebMessagePort {
    private final ArrayDeque<WebMessage> pending = new ArrayDeque<>();
    private GeckoMessagePort peer;
    private Handler handler;
    private WebMessageCallback callback;
    private Consumer<WebMessage> receiver;
    private boolean closed;
    private boolean started;

    private GeckoMessagePort() {
    }

    public static GeckoMessagePort[] pair() {
        GeckoMessagePort first = new GeckoMessagePort();
        GeckoMessagePort second = new GeckoMessagePort();
        first.peer = second;
        second.peer = first;
        return new GeckoMessagePort[]{first, second};
    }

    @Override
    public synchronized void close() {
        closed = true;
        pending.clear();
        receiver = null;
        callback = null;
    }

    @Override
    public void postMessage(WebMessage message) {
        synchronized (this) {
            if (closed || receiver != null) throw new IllegalStateException("Port is not owned");
            started = true;
        }
        peer.deliver(message);
    }

    public void fromPage(String value) {
        if (!closed && receiver != null) peer.deliver(new WebMessage(value));
    }

    public synchronized void transfer(Consumer<WebMessage> target) {
        if (closed || started || receiver != null) throw new IllegalStateException("Port cannot be transferred");
        receiver = target;
        drain();
    }

    @Override
    public void setWebMessageCallback(WebMessageCallback callback) {
        setWebMessageCallback(callback, new Handler(Looper.getMainLooper()));
    }

    @Override
    public synchronized void setWebMessageCallback(WebMessageCallback callback, Handler handler) {
        if (closed || receiver != null) throw new IllegalStateException("Port is not owned");
        started = true;
        this.handler = handler;
        this.callback = callback;
        drain();
    }

    private synchronized void deliver(WebMessage message) {
        if (closed) return;
        pending.addLast(message);
        drain();
    }

    private void drain() {
        while (!pending.isEmpty() && (receiver != null || callback != null)) {
            WebMessage message = pending.removeFirst();
            if (receiver != null) receiver.accept(message);
            else {
                WebMessageCallback target = callback;
                handler.post(() -> {
                    if (!closed) target.onMessage(this, message);
                });
            }
        }
    }
}
