package android.webkit;

import android.graphics.Rect;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.ViewGroup;

/** 公开 SDK 隐藏了 WebView.PrivateAccess，直接使用其 JVM 二进制名称。 */
public class WebView$PrivateAccess {
    public native void super_setLayoutParams(ViewGroup.LayoutParams params);
    public native boolean super_setFrame(int left, int top, int right, int bottom);
    public native boolean super_requestFocus(int direction, Rect previous);
    public native boolean super_dispatchKeyEvent(KeyEvent event);
    public native boolean super_onGenericMotionEvent(MotionEvent event);
    public native boolean super_onHoverEvent(MotionEvent event);
    public native boolean super_performLongClick();
    public native boolean super_performAccessibilityAction(int action, Bundle arguments);
    public native void setMeasuredDimension(int width, int height);
    public native void onScrollChanged(int x, int y, int oldX, int oldY);
}
