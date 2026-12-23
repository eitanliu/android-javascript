package com.eitanliu.javascript.gecko;

import android.view.SurfaceControlViewHost.SurfacePackage;
import com.eitanliu.javascript.gecko.TextPayload;

oneway interface IGeckoEvents {
    void surface(in SurfacePackage surface, int generation);
    void started(String url);
    void location(String url, boolean back, boolean forward);
    void progress(int percent);
    void title(String title);
    void committed(String url);
    void finished(String url);
    void error(String url, int code, String reason);
    void request(int id, String url, boolean gesture, boolean redirect);
    void history(in String[] urls, in String[] titles, int index);
    void result(int id, in TextPayload value);
    void message(int id, String origin, in TextPayload value);
    void download(String url, String mime, String disposition, long length);
    void scroll(int x, int y);
    void found(int index, int total);
    void exited(boolean crashed);
    void prepare(int id, String url);
    void security(in byte[] certificate);
    void contextMenu(String link, String image, String title);
    void focusRequested();
    void closeRequested();
}
