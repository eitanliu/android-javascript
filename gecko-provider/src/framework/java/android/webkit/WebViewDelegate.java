package android.webkit;

import android.app.Application;

public final class WebViewDelegate {
    public native Application getApplication();
    public native String getDataDirectorySuffix();
}
