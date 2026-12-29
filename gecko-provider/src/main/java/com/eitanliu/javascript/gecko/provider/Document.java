package com.eitanliu.javascript.gecko.provider;

import android.net.Uri;
import android.text.TextUtils;
import android.util.Base64;

import com.eitanliu.javascript.gecko.TextPayload;

import org.json.JSONObject;
import org.mozilla.geckoview.GeckoSession;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;

/** 只为宿主提供的文档映射逻辑 URL。Gecko 内部仍使用独立的 data 来源。 */
final class Document {
    final String url;
    final String historyUrl;
    final String token = UUID.randomUUID().toString();
    final boolean local;
    final String startup;

    Document(String url, String historyUrl, boolean local, TextPayload startup) {
        this.url = url == null || url.isEmpty() ? "about:blank" : url;
        this.historyUrl = historyUrl == null || historyUrl.isEmpty() ? this.url : historyUrl;
        this.local = local;
        this.startup = startup == null ? "" : startup.text;
    }

    static boolean network(String url) {
        if (url == null) return false;
        Uri uri = Uri.parse(url);
        return ("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme()))
                && !TextUtils.isEmpty(uri.getHost()) && uri.getUserInfo() == null;
    }

    String publicUrl(String uri) {
        if (uri == null || (local && uri.startsWith("data:"))) return url;
        return uri;
    }

    String installScript() {
        return installScript(startup);
    }

    String installScript(String script) {
        if (script.isEmpty()) return "";
        return "(" + script + ")(value=>window.prompt(" + JSONObject.quote(token)
                + ",JSON.stringify(value)))";
    }

    String evaluation(int id, String script) {
        String wrapped = "(()=>{const prompt=window.prompt.bind(window);let value='null';"
                + "try{value=JSON.stringify((0,eval)(" + JSONObject.quote(script) + "))??'null'}catch{}"
                + "prompt(" + JSONObject.quote(token + ":" + id) + ",value)})()";
        return "javascript:" + Uri.encode(wrapped);
    }

    GeckoSession.Loader content(TextPayload body, String mime, boolean offline,
            boolean images, boolean blockNetworkImage, int textZoom, boolean javaScript, boolean wideViewport) {
        String type = mime == null ? "text/html" : mime.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        if (!type.equals("text/html")) {
            if (!type.equals("text/plain") && !type.matches("image/(png|jpeg|gif|webp|avif)")) {
                throw new IllegalArgumentException("Unsupported local document type");
            }
            return new GeckoSession.Loader().data(Base64.decode(body.text, Base64.DEFAULT), type);
        }
        StringBuilder head = new StringBuilder("<meta charset=\"utf-8\">");
        if (!wideViewport) head.append("<meta name=\"viewport\" content=\"width=device-width\">");
        String policy = offline
                ? "default-src 'none'; style-src 'unsafe-inline' data:; script-src 'unsafe-eval' 'unsafe-inline' data:; "
                + "font-src data:; media-src data: blob:; form-action 'none'; frame-src 'none'; "
                : "";
        if (!images) policy += "img-src 'none';";
        else if (offline || blockNetworkImage) policy += "img-src data: blob:;";
        if (!policy.isEmpty()) {
            head.append("<meta http-equiv=\"Content-Security-Policy\" content=\"")
                    .append(policy).append("\">");
        }
        if (network(url)) head.append("<base href=\"").append(TextUtils.htmlEncode(url)).append("\">");
        if (textZoom != 100) {
            head.append("<style>html{font-size:").append(textZoom).append("%}</style>");
        }
        if (javaScript && !startup.isEmpty()) {
            head.append("<script>document.currentScript.remove();")
                    .append(installScript().replace("</", "<\\/")).append("</script>");
        }
        String html = body.text;
        int doctype = html.regionMatches(true, 0, "<!doctype", 0, 9) ? html.indexOf('>') + 1 : 0;
        html = html.substring(0, doctype) + head + html.substring(doctype);
        return new GeckoSession.Loader().data(html.getBytes(StandardCharsets.UTF_8), "text/html;charset=utf-8");
    }
}
