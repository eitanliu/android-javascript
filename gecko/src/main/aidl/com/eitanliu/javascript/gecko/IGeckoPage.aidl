package com.eitanliu.javascript.gecko;

import android.os.ParcelFileDescriptor;

import com.eitanliu.javascript.gecko.TextPayload;

oneway interface IGeckoPage {
    void attach(IBinder token, int displayId, int width, int height, int generation);
    void resize(int width, int height);
    void detach();
    void configure(boolean javaScript, String userAgent, boolean offline, boolean wideViewport,
                   int textZoom, boolean images, boolean blockNetworkImage, boolean noCache);
    void load(String url, in String[] headers, in TextPayload body, String mime, String historyUrl,
              in TextPayload startup, boolean replace, String snapshot);
    void evaluate(int id, in TextPayload script);
    void navigate(int steps);
    void reload();
    void stop();
    void setActive(boolean active);
    void decide(int id, boolean allow);
    void reply(int id, in TextPayload value);
    void clearHistory();
    void clearStorage();
    void find(String text, boolean backwards);
    void close();
    void startDocument(int id, in TextPayload script);
    void printPdf(in ParcelFileDescriptor pipe);
}
