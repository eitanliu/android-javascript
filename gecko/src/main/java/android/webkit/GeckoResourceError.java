package android.webkit;

/** WebResourceError 构造器在公开 SDK 中只有同包的实现类可以调用。 */
public final class GeckoResourceError extends WebResourceError {
    private final int code;
    private final String reason;

    public GeckoResourceError(int code, String reason) {
        this.code = code;
        this.reason = reason;
    }

    @Override
    public int getErrorCode() {
        return code;
    }

    @Override
    public CharSequence getDescription() {
        return reason;
    }
}
