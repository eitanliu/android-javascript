package com.eitanliu.javascript.gecko;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.util.AtomicFile;
import android.util.Log;
import android.view.AttachedSurfaceControl;
import android.view.MotionEvent;
import android.view.SurfaceControlViewHost;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.AbsoluteLayout;

import androidx.annotation.RequiresApi;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.UUID;

/** 视图所在 Looper 保有连接和待发命令。Surface 重建时丢弃旧窗口的应答。 */
@RequiresApi(30)
final class PageConnection implements ServiceConnection, SurfaceHolder.Callback {
    interface Command {
        void run(IGeckoPage page) throws RemoteException;
    }

    private final ArrayDeque<Command> queue = new ArrayDeque<>();
    private final Context app;
    private final Handler handler;
    private final EmbeddedSurface surface;
    private final IGeckoEvents events;
    private final Runnable failure;
    private final String profile;
    private final boolean privateBrowsing;
    private IGeckoPage page;
    private IGeckoRenderer renderer;
    private boolean bound;
    private boolean closed;
    private int generation;

    PageConnection(WebView view, String packageName, String suffix, boolean privateBrowsing,
            IGeckoEvents events, Handler handler, Runnable failure) {
        app = view.getContext().getApplicationContext();
        this.events = events;
        this.privateBrowsing = privateBrowsing;
        this.handler = handler;
        this.failure = failure;
        profile = profile(app, suffix);
        surface = new EmbeddedSurface(view.getContext());
        // 新系统交接触摸序列，以保留宿主的遮罩、裁剪与浮层。旧系统需将嵌入窗口置顶。
        surface.setZOrderOnTop(Build.VERSION.SDK_INT < 35);
        surface.setFocusable(true);
        surface.setFocusableInTouchMode(true);
        surface.getHolder().addCallback(this);
        view.addView(surface, new AbsoluteLayout.LayoutParams(-1, -1, 0, 0));
        Intent request = new Intent(GeckoProvider.ACTION)
                .setClassName(packageName, GeckoProvider.SERVICE);
        try {
            bound = app.bindService(request, Context.BIND_AUTO_CREATE, handler::post, this);
        } catch (SecurityException error) {
            Log.w("GeckoWebView", "Cannot bind provider", error);
        }
        if (!bound) handler.post(this::failed);
        else handler.postDelayed(this::checkConnection, 15000);
    }

    // 宿主卸载、清除应用数据或更换目录后不再复用旧的 Gecko 存储。
    private static synchronized String profile(Context context, String suffix) {
        AtomicFile identity = new AtomicFile(new File(context.getNoBackupFilesDir(), "gecko-profile"));
        String key;
        try {
            if (identity.getBaseFile().exists()) {
                key = new String(identity.readFully(), StandardCharsets.UTF_8);
            } else {
                key = UUID.randomUUID().toString();
                FileOutputStream out = identity.startWrite();
                try {
                    out.write(key.getBytes(StandardCharsets.UTF_8));
                    identity.finishWrite(out);
                } catch (IOException error) {
                    identity.failWrite(out);
                    throw error;
                }
            }
        } catch (IOException error) {
            throw new IllegalStateException("Cannot open WebView profile", error);
        }
        return GeckoProvider.digest((context.getPackageName() + "/" + key + "/" + suffix)
                .getBytes(StandardCharsets.UTF_8));
    }

    private void checkConnection() {
        if (page == null) failed();
    }

    void send(Command command) {
        if (closed) return;
        if (page == null) {
            queue.addLast(command);
            return;
        }
        try {
            command.run(page);
        } catch (RemoteException error) {
            failed();
        }
    }

    void printPdf(ParcelFileDescriptor pipe) throws RemoteException {
        if (closed || page == null) throw new RemoteException("Page is unavailable");
        page.printPdf(pipe);
    }

    @Override
    public void onServiceConnected(ComponentName name, IBinder binder) {
        if (closed) return;
        try {
            renderer = IGeckoRenderer.Stub.asInterface(binder);
            page = renderer.open(events, profile, privateBrowsing);
            if (page == null) {
                failed();
                return;
            }
            while (!queue.isEmpty()) send(queue.removeFirst());
        } catch (RemoteException | RuntimeException error) {
            Log.w("GeckoWebView", "Could not start session", error);
            failed();
        }
    }

    @Override
    public void onBindingDied(ComponentName name) {
        failed();
    }

    String save(String url) {
        if (page == null || closed || privateBrowsing) return null;
        try {
            return renderer.save(page, url);
        } catch (RemoteException error) {
            return null;
        }
    }

    @Override
    public void onNullBinding(ComponentName name) {
        failed();
    }

    @Override
    public void onServiceDisconnected(ComponentName name) {
        failed();
    }

    private void failed() {
        if (closed) return;
        close();
        failure.run();
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        int serial = ++generation;
        send(remote -> {
            if (generation != serial || !surface.isAttachedToWindow()) return;
            remote.attach(surface.getHostToken(), surface.getDisplay().getDisplayId(),
                    surface.getWidth(), surface.getHeight(), serial);
        });
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        send(remote -> remote.resize(width, height));
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        generation++;
        surface.child = null;
        send(IGeckoPage::detach);
    }

    void accept(SurfaceControlViewHost.SurfacePackage result, int serial) {
        if (result == null) {
            failed();
        } else if (closed || serial != generation || !surface.isAttachedToWindow()) {
            result.release();
        } else {
            surface.setChildSurfacePackage(result);
            surface.child = result;
        }
    }

    private static final class EmbeddedSurface extends SurfaceView {
        private SurfaceControlViewHost.SurfacePackage child;

        EmbeddedSurface(Context context) {
            super(context);
        }

        @Override
        public boolean dispatchTouchEvent(MotionEvent event) {
            if (Build.VERSION.SDK_INT >= 35 && event.getActionMasked() == MotionEvent.ACTION_DOWN
                    && isAttachedToWindow() && transferTouch()) return true;
            return super.dispatchTouchEvent(event);
        }

        @RequiresApi(35)
        private boolean transferTouch() {
            AttachedSurfaceControl root = getRootSurfaceControl();
            if (root == null || child == null) return false;
            requestFocus();
            WindowManager manager = getContext().getSystemService(WindowManager.class);
            try {
                if (manager.transferTouchGesture(root.getInputTransferToken(), child.getInputTransferToken())) {
                    return true;
                }
            } catch (UnsupportedOperationException | IllegalStateException unavailable) {
                // 个别厂商镜像没有实现触摸交接，后续事件直接交由嵌入窗口接收。
            }
            setZOrderOnTop(true);
            return false;
        }
    }

    void measure(int width, int height) {
        surface.measure(SurfaceView.MeasureSpec.makeMeasureSpec(width, SurfaceView.MeasureSpec.EXACTLY),
                SurfaceView.MeasureSpec.makeMeasureSpec(height, SurfaceView.MeasureSpec.EXACTLY));
    }

    void close() {
        if (closed) return;
        closed = true;
        queue.clear();
        generation++;
        surface.child = null;
        surface.getHolder().removeCallback(this);
        if (surface.getParent() instanceof WebView parent) parent.removeView(surface);
        if (page != null) {
            try {
                page.close();
            } catch (RemoteException ignored) {
                // 进程退出时服务端已随进程销毁。
            }
            page = null;
        }
        if (bound) app.unbindService(this);
        renderer = null;
        bound = false;
    }
}
