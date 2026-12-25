package com.eitanliu.javascript.gecko.provider;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.Handler;
import android.os.IBinder;
import android.view.Display;
import android.view.SurfaceControlViewHost;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputConnectionWrapper;

import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoView;

/** Surface 与网页生命周期独立。窗口重建只更换 GeckoView，保留当前文档与历史。 */
final class PageSurface {
    private SurfaceControlViewHost host;
    private GeckoView view;

    SurfaceControlViewHost.SurfacePackage attach(Context context, GeckoSession session,
            IBinder token, int displayId, int width, int height) {
        detach();
        Display display = context.getSystemService(DisplayManager.class).getDisplay(displayId);
        if (display == null || token == null || !validSize(width, height)) {
            throw new IllegalArgumentException("Invalid WebView surface");
        }
        Context window = context.createDisplayContext(display)
                .createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION, null);
        host = new SurfaceControlViewHost(window, display, token);
        view = new EmbeddedGeckoView(window);
        view.setViewBackend(GeckoView.BACKEND_TEXTURE_VIEW);
        view.setSession(session);
        host.setView(view, width, height);
        view.requestFocus();
        return host.getSurfacePackage();
    }

    void resize(int width, int height) {
        if (host != null && validSize(width, height)) host.relayout(width, height);
    }

    void detach() {
        if (view != null) view.releaseSession();
        if (host != null) host.release();
        view = null;
        host = null;
    }

    private static boolean validSize(int width, int height) {
        return width > 0 && height > 0 && (long) width * height <= 32L * 1024 * 1024;
    }

    private static final class EmbeddedGeckoView extends GeckoView {
        EmbeddedGeckoView(Context context) {
            super(context);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo attributes) {
            InputConnection connection = super.onCreateInputConnection(attributes);
            if (connection == null) return null;
            // 嵌入窗口的按键和输入连接共用视图线程，避免换焦时滞留在旧输入线程。
            Handler window = getHandler();
            return new InputConnectionWrapper(connection, false) {
                @Override
                public Handler getHandler() {
                    return window;
                }
            };
        }
    }
}
