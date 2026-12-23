package android.print;

import java.util.concurrent.CompletableFuture;

/** 测试 SDK 同包可见的打印回调，校验真实输出文件。 */
public final class PrintResult extends PrintDocumentAdapter.WriteResultCallback {
    public final CompletableFuture<Boolean> result = new CompletableFuture<>();

    @Override
    public void onWriteFinished(PageRange[] pages) {
        result.complete(true);
    }

    @Override
    public void onWriteFailed(CharSequence reason) {
        result.complete(false);
    }

    @Override
    public void onWriteCancelled() {
        result.cancel(false);
    }
}
