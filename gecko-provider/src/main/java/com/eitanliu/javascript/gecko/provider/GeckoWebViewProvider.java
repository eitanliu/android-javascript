package com.eitanliu.javascript.gecko.provider;

import android.graphics.Picture;
import android.net.http.SslCertificate;
import android.os.Bundle;
import android.view.View;
import android.webkit.PlatformServices;
import android.webkit.WebView;
import android.webkit.WebView$PrivateAccess;
import android.webkit.WebViewProvider;

import com.eitanliu.javascript.gecko.GeckoPage;

import org.mozilla.geckoview.GeckoSession;

import java.io.BufferedWriter;
import java.io.File;

/** 每个原生 android.webkit.WebView 对应一个实例。构造时 View 尚未初始化，资源在 init 中创建。 */
public final class GeckoWebViewProvider extends GeckoPage implements WebViewProvider {
    private final GeckoViewDelegate delegate;
    private final PlatformServices services;
    private boolean horizontalOverlay;
    private boolean verticalOverlay;

    GeckoWebViewProvider(WebView view, WebView$PrivateAccess access, String suffix, PlatformServices services) {
        super(view, BuildConfig.APPLICATION_ID, suffix, GeckoSession.getDefaultUserAgent());
        delegate = new GeckoViewDelegate(this, access);
        this.services = services;
    }

    @Override
    public ViewDelegate getViewDelegate() {
        return delegate;
    }

    @Override
    public ScrollDelegate getScrollDelegate() {
        return delegate;
    }

    @Override
    protected void scrollChanged(int x, int y, int oldX, int oldY) {
        delegate.scroll(x, y, oldX, oldY);
    }

    @Override
    public void destroy() {
        GeckoWebViewFactoryProvider.forget(view());
        super.destroy();
    }

    @Override
    public void setHttpAuthUsernamePassword(String host, String realm, String username, String password) {
        services.database.setHttpAuthUsernamePassword(host, realm, username, password);
    }

    @Override
    public String[] getHttpAuthUsernamePassword(String host, String realm) {
        return services.database.getHttpAuthUsernamePassword(host, realm);
    }

    @Override
    protected String[] documentCookies(String url) {
        return services.cookies.forDocument(url);
    }

    @Override
    protected void receivedCookies(String url, String cookies) {
        services.cookies.update(url, cookies);
    }

    @Override
    public void setHorizontalScrollbarOverlay(boolean overlay) {
        horizontalOverlay = overlay;
    }

    @Override
    public void setVerticalScrollbarOverlay(boolean overlay) {
        verticalOverlay = overlay;
    }

    @Override
    public boolean overlayHorizontalScrollbar() {
        return horizontalOverlay;
    }

    @Override
    public boolean overlayVerticalScrollbar() {
        return verticalOverlay;
    }

    @Override
    public void clearView() {
        loadUrl("about:blank");
    }

    @Override
    public void pauseTimers() {
        onPause();
    }

    @Override
    public void resumeTimers() {
        onResume();
    }

    @Override
    public void notifyFindDialogDismissed() {
        clearMatches();
    }

    @Override
    public boolean showFindDialog(String text, boolean showIme) {
        if (text != null) findAllAsync(text);
        return false;
    }

    @Override
    public int getVisibleTitleHeight() {
        return 0;
    }

    @Override
    public String getTouchIconUrl() {
        return null;
    }

    @Override
    public View getZoomControls() {
        return null;
    }

    @Override
    public View findHierarchyView(String name, int hashCode) {
        return null;
    }

    @Override
    public boolean savePicture(Bundle state, File destination) {
        return false;
    }

    @Override
    public boolean restorePicture(Bundle state, File source) {
        return false;
    }

    @Override
    public Picture capturePicture() {
        return new Picture();
    }

    // 保留废弃的平台入口。没有对应的 Gecko 操作时不写入宿主或其他页面的数据。
    @Override
    public void setCertificate(SslCertificate certificate) {
    }

    @Override
    public void savePassword(String host, String username, String password) {
    }

    @Override
    public void invokeZoomPicker() {
    }

    @Override
    public void freeMemory() {
    }

    @Override
    public void clearCache(boolean includeDiskFiles) {
    }

    @Override
    public void clearFormData() {
    }

    @Override
    public void clearSslPreferences() {
    }

    @Override
    public void setPictureListener(WebView.PictureListener listener) {
    }

    @Override
    public void setMapTrackballToArrowKeys(boolean enabled) {
    }

    @Override
    public void dumpViewHierarchyWithProperties(BufferedWriter out, int level) {
    }
}
