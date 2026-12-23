package com.eitanliu.javascript.gecko;

import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintDocumentInfo;

import androidx.annotation.RequiresApi;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** 只传递单向管道，系统打印目标始终留在宿主进程。支持完整文档与中途取消。 */
@RequiresApi(30)
final class GeckoPrintAdapter extends PrintDocumentAdapter {
    private final PageConnection connection;
    private final String name;
    private final Handler handler;
    private CancellationSignal active;

    GeckoPrintAdapter(PageConnection connection, String name, Handler handler) {
        this.connection = connection;
        this.name = name;
        this.handler = handler;
    }

    @Override
    public void onLayout(PrintAttributes previous, PrintAttributes next, CancellationSignal signal,
            LayoutResultCallback callback, Bundle bundle) {
        if (signal.isCanceled()) {
            callback.onLayoutCancelled();
            return;
        }
        PrintDocumentInfo info = new PrintDocumentInfo.Builder(name)
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                .setPageCount(PrintDocumentInfo.PAGE_COUNT_UNKNOWN)
                .build();
        callback.onLayoutFinished(info, !next.equals(previous));
    }

    @Override
    public void onWrite(PageRange[] pages, ParcelFileDescriptor destination, CancellationSignal signal,
            WriteResultCallback callback) {
        if (signal.isCanceled()) {
            close(destination);
            callback.onWriteCancelled();
            return;
        }
        if (active != null || pages.length != 1 || !PageRange.ALL_PAGES.equals(pages[0])) {
            close(destination);
            callback.onWriteFailed(null);
            return;
        }
        ParcelFileDescriptor[] pipe = null;
        try {
            pipe = ParcelFileDescriptor.createReliablePipe();
            try (ParcelFileDescriptor output = pipe[1]) {
                connection.printPdf(output);
            }
        } catch (IOException | RemoteException error) {
            if (pipe != null) close(pipe[0]);
            close(destination);
            callback.onWriteFailed(null);
            return;
        }
        active = signal;
        ParcelFileDescriptor source = pipe[0];
        signal.setOnCancelListener(() -> close(source));
        new Thread(() -> {
            boolean success = copy(source, destination);
            handler.post(() -> {
                active = null;
                signal.setOnCancelListener(null);
                if (signal.isCanceled()) callback.onWriteCancelled();
                else if (success) callback.onWriteFinished(new PageRange[]{PageRange.ALL_PAGES});
                else callback.onWriteFailed(null);
            });
        }, "WebView print").start();
    }

    private static boolean copy(ParcelFileDescriptor source, ParcelFileDescriptor destination) {
        try (InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(source);
             OutputStream output = new ParcelFileDescriptor.AutoCloseOutputStream(destination)) {
            byte[] buffer = new byte[16384];
            int count;
            long total = 0;
            while ((count = input.read(buffer)) >= 0) {
                output.write(buffer, 0, count);
                total += count;
            }
            return total > 0;
        } catch (IOException error) {
            return false;
        }
    }

    private static void close(ParcelFileDescriptor descriptor) {
        try {
            descriptor.close();
        } catch (IOException ignored) {
            // 打印服务或调用者已关闭描述符。
        }
    }

    @Override
    public void onFinish() {
        if (active != null) active.cancel();
    }
}
