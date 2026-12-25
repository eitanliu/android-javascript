package com.eitanliu.javascript.gecko.provider;

import com.eitanliu.javascript.gecko.TextPayload;

import org.json.JSONObject;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSession.PromptDelegate.PromptResponse;
import org.mozilla.geckoview.GeckoSession.PromptDelegate.TextPrompt;
import org.mozilla.geckoview.WebExtension;

import java.util.Objects;
import java.util.function.Supplier;

/** 同步启动请求只与内置扩展发出的、同会话同主帧的单次随机标识配对。 */
final class DocumentStart implements WebExtension.MessageDelegate {
    static final String PROMPT = "android.webkit.document";
    private final RendererPage owner;
    private final Supplier<Document> current;
    private final Runnable timeout = this::cancel;
    private GeckoSession session;
    private String proof;
    private String origin;
    private TextPrompt prompt;
    private GeckoResult<PromptResponse> response;
    private Document requested;
    private int sequence;

    DocumentStart(RendererPage owner, Supplier<Document> current) {
        this.owner = owner;
        this.current = current;
    }

    void attach(WebExtension extension, GeckoSession page) {
        if (session == page) return;
        session = page;
        page.getWebExtensionController().setMessageDelegate(extension, this, "webview");
    }

    @Override
    public GeckoResult<Object> onMessage(String name, Object message, WebExtension.MessageSender sender) {
        if (sender.session == session && sender.isTopLevel()
                && sender.environmentType == WebExtension.MessageSender.ENV_TYPE_CONTENT_SCRIPT
                && message instanceof JSONObject json) {
            proof = json.optString("nonce", null);
            origin = sender.url;
            match();
        }
        return GeckoResult.fromValue(null);
    }

    GeckoResult<PromptResponse> request(TextPrompt request) {
        if (session == null || !session.getSettings().getAllowJavascript()
                || request.defaultValue == null || request.defaultValue.length() > 64 || response != null) {
            return GeckoResult.fromValue(request.dismiss());
        }
        prompt = request;
        GeckoResult<PromptResponse> pending = new GeckoResult<>();
        response = pending;
        owner.main.postDelayed(timeout, 1500);
        match();
        return pending;
    }

    private void match() {
        if (prompt == null || proof == null || !proof.equals(prompt.defaultValue) || requested != null) return;
        Document document = current.get();
        if (document != null && !document.local && Objects.equals(document.url, origin)) {
            requested = document;
            int id = ++sequence;
            owner.send(() -> owner.client.prepare(id, origin));
        } else cancel();
    }

    void supply(int id, TextPayload script) {
        if (sequence != id || requested == null || response == null) return;
        if (current.get() != requested || script == null) cancel();
        else respond(requested.installScript(script.text));
    }

    void cancel() {
        respond("");
    }

    private void respond(String code) {
        owner.main.removeCallbacks(timeout);
        TextPrompt active = prompt;
        GeckoResult<PromptResponse> result = response;
        proof = null;
        origin = null;
        requested = null;
        prompt = null;
        response = null;
        if (active != null && !active.isComplete()) result.complete(active.confirm(code));
    }
}
