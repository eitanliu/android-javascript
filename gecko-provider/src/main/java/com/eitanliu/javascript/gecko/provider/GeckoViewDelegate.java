package com.eitanliu.javascript.gecko.provider;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.os.Bundle;
import android.os.Handler;
import android.view.DragEvent;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewStructure;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeProvider;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.WebView$PrivateAccess;
import android.webkit.WebViewProvider;

import com.eitanliu.javascript.gecko.GeckoPage;

/** 焦点、键盘及窗口交给系统的 ViewGroup，触摸与输入法通过嵌入的 Surface 到达 GeckoView。 */
final class GeckoViewDelegate implements WebViewProvider.ViewDelegate, WebViewProvider.ScrollDelegate {
    private final GeckoPage page;
    private final WebView$PrivateAccess access;

    GeckoViewDelegate(GeckoPage page, WebView$PrivateAccess access) {
        this.page = page;
        this.access = access;
    }

    @Override
    public boolean setFrame(int left, int top, int right, int bottom) {
        return access.super_setFrame(left, top, right, bottom);
    }

    @Override
    public void setLayoutParams(ViewGroup.LayoutParams params) {
        access.super_setLayoutParams(params);
    }

    @Override
    public void onMeasure(int widthSpec, int heightSpec) {
        View view = page.view();
        if (view == null) return;
        int width = View.resolveSize(view.getMeasuredWidth(), widthSpec);
        int height = View.resolveSize(view.getMeasuredHeight(), heightSpec);
        page.measureSurface(width, height);
        access.setMeasuredDimension(width, height);
    }

    @Override
    public boolean requestFocus(int direction, Rect previous) {
        return access.super_requestFocus(direction, previous);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        return access.super_dispatchKeyEvent(event);
    }

    @Override
    public boolean onHoverEvent(MotionEvent event) {
        return access.super_onHoverEvent(event);
    }

    @Override
    public boolean onGenericMotionEvent(MotionEvent event) {
        return access.super_onGenericMotionEvent(event);
    }

    @Override
    public boolean performLongClick() {
        return access.super_performLongClick();
    }

    @Override
    public boolean performAccessibilityAction(int action, Bundle arguments) {
        return access.super_performAccessibilityAction(action, arguments);
    }

    @Override
    public void setBackgroundColor(int color) {
        if (page.view() != null) page.view().setBackground(new ColorDrawable(color));
    }

    @Override
    public int computeHorizontalScrollOffset() {
        return page.scrollX();
    }

    @Override
    public int computeHorizontalScrollRange() {
        return page.getContentWidth();
    }

    @Override
    public int computeVerticalScrollOffset() {
        return page.scrollY();
    }

    @Override
    public int computeVerticalScrollRange() {
        return page.getContentHeight();
    }

    @Override
    public int computeVerticalScrollExtent() {
        return page.view() == null ? 0 : page.view().getHeight();
    }

    void scroll(int x, int y, int oldX, int oldY) {
        access.onScrollChanged(x, y, oldX, oldY);
    }

    @Override
    public Handler getHandler(Handler original) {
        return original;
    }

    @Override
    public View findFocus(View original) {
        return original;
    }

    @Override
    public boolean shouldDelayChildPressedState() {
        return false;
    }

    @Override
    public AccessibilityNodeProvider getAccessibilityNodeProvider() {
        return null;
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo attributes) {
        return null;
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        return false;
    }

    @Override
    public boolean onTrackballEvent(MotionEvent event) {
        return false;
    }

    @Override
    public boolean onDragEvent(DragEvent event) {
        return false;
    }

    @Override
    public boolean onKeyMultiple(int code, int repeat, KeyEvent event) {
        return false;
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent event) {
        return false;
    }

    @Override
    public boolean onKeyUp(int code, KeyEvent event) {
        return false;
    }

    @Override
    public boolean requestChildRectangleOnScreen(View child, Rect rect, boolean immediate) {
        return false;
    }

    // 以下回调的绘制、无障碍和配置同步由 SurfaceControlViewHost 管理。
    @Override
    public void computeScroll() {
    }

    @Override
    public void onProvideVirtualStructure(ViewStructure structure) {
    }

    @Override
    public void onInitializeAccessibilityNodeInfo(AccessibilityNodeInfo info) {
    }

    @Override
    public void onInitializeAccessibilityEvent(AccessibilityEvent event) {
    }

    @Override
    public void setOverScrollMode(int mode) {
    }

    @Override
    public void setScrollBarStyle(int style) {
    }

    @Override
    public void onDrawVerticalScrollBar(Canvas canvas, Drawable bar, int left, int top, int right, int bottom) {
    }

    @Override
    public void onOverScrolled(int x, int y, boolean clampedX, boolean clampedY) {
    }

    @Override
    public void onWindowVisibilityChanged(int visibility) {
    }

    @Override
    public void onDraw(Canvas canvas) {
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
    }

    @Override
    public void onAttachedToWindow() {
    }

    @Override
    public void onDetachedFromWindow() {
    }

    @Override
    public void onVisibilityChanged(View changed, int visibility) {
    }

    @Override
    public void onWindowFocusChanged(boolean focused) {
    }

    @Override
    public void onFocusChanged(boolean focused, int direction, Rect previous) {
    }

    @Override
    public void onSizeChanged(int width, int height, int oldWidth, int oldHeight) {
    }

    @Override
    public void onScrollChanged(int x, int y, int oldX, int oldY) {
    }

    @Override
    public void setLayerType(int type, Paint paint) {
    }

    @Override
    public void preDispatchDraw(Canvas canvas) {
    }

    @Override
    public void onStartTemporaryDetach() {
    }

    @Override
    public void onFinishTemporaryDetach() {
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent data) {
    }
}
