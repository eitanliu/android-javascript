package com.eitanliu.javascript.gecko;

import android.net.Uri;
import android.webkit.WebResourceRequest;

import java.util.Map;

record PageRequest(String url, boolean gesture, boolean redirect, String method,
        Map<String, String> headers) implements WebResourceRequest {
    @Override
    public Uri getUrl() {
        return Uri.parse(url);
    }

    @Override
    public boolean isForMainFrame() {
        return true;
    }

    @Override
    public boolean isRedirect() {
        return redirect;
    }

    @Override
    public boolean hasGesture() {
        return gesture;
    }

    @Override
    public String getMethod() {
        return method;
    }

    @Override
    public Map<String, String> getRequestHeaders() {
        return headers;
    }
}
