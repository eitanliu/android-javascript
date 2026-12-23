package android.webkit;

import android.net.Uri;

/** 最近一次长按的元素，使用平台定义的类型和额外信息。 */
public final class GeckoHitTestResult extends WebView.HitTestResult {
    private final int type;
    private final String extra;
    public final String link;
    public final String image;
    public final String title;

    public GeckoHitTestResult(String link, String image, String title) {
        this.link = link;
        this.image = image;
        this.title = title;
        if (link == null) {
            type = image == null ? UNKNOWN_TYPE : IMAGE_TYPE;
            extra = image;
        } else if (image != null) {
            type = SRC_IMAGE_ANCHOR_TYPE;
            extra = link;
        } else {
            Uri uri = Uri.parse(link);
            type = switch (String.valueOf(uri.getScheme())) {
                case "tel" -> PHONE_TYPE;
                case "mailto" -> EMAIL_TYPE;
                case "geo" -> GEO_TYPE;
                default -> SRC_ANCHOR_TYPE;
            };
            extra = type == SRC_ANCHOR_TYPE ? link : uri.getSchemeSpecificPart();
        }
    }

    @Override
    public int getType() {
        return type;
    }

    @Override
    public String getExtra() {
        return extra;
    }
}
