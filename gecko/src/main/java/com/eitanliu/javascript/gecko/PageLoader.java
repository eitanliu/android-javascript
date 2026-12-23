package com.eitanliu.javascript.gecko;

import android.content.Context;
import android.net.Uri;
import android.os.RemoteException;
import android.security.NetworkSecurityPolicy;
import android.util.Base64;
import android.webkit.WebResourceResponse;
import android.webkit.WebViewClient;

import androidx.annotation.RequiresApi;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/** 宿主拦截、应用资源和表单请求在宿主权限下处理，不把 URI 的读取权限交给远端。 */
@RequiresApi(30)
final class PageLoader {
    record Load(String url, String[] headers, TextPayload body, String mime, String historyUrl) {
        void submit(IGeckoPage remote, TextPayload startup, boolean replace, String snapshot) throws RemoteException {
            remote.load(url, headers, body, mime, historyUrl, startup, replace, snapshot);
        }
    }

    static Load data(String baseUrl, String data, String mime, String encoding, String history) {
        String type = mime == null ? "text/html" : mime.split(";", 2)[0].trim();
        String url = baseUrl == null || baseUrl.startsWith("data:") ? "about:blank" : baseUrl;
        boolean encoded = baseUrl == null || baseUrl.startsWith("data:");
        String text = data == null ? "" : data;
        boolean html = type.equalsIgnoreCase("text/html");
        if (encoded && "base64".equalsIgnoreCase(encoding)) {
            if (html) text = new String(Base64.decode(text, Base64.DEFAULT), StandardCharsets.UTF_8);
        } else {
            if (encoded) text = Uri.decode(text);
            if (!html) text = Base64.encodeToString(text.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
        }
        return new Load(url, null, new TextPayload(text), type, history);
    }

    static Load dataUri(String uri) {
        int comma = uri.indexOf(',');
        if (comma < 0) throw new IllegalArgumentException("Malformed data URL");
        String[] fields = uri.substring(5, comma).split(";");
        String mime = fields.length > 0 && !fields[0].isEmpty() ? fields[0] : "text/plain";
        String encoding = fields.length > 1 ? fields[fields.length - 1] : null;
        return data(null, uri.substring(comma + 1), mime, encoding, null);
    }

    static boolean allowed(String url, boolean offline) {
        if (offline || "null".equals(Origin.of(url))) return false;
        Uri uri = Uri.parse(url);
        return "https".equalsIgnoreCase(uri.getScheme())
                || NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(uri.getHost());
    }

    static Load request(Context context, WebViewClient client, GeckoPage page, String url,
            Map<String, String> headers, byte[] post, boolean offline, boolean content) throws IOException {
        PageRequest request = new PageRequest(url, false, false, post == null ? "GET" : "POST",
                Collections.unmodifiableMap(new LinkedHashMap<>(headers)));
        WebResourceResponse custom = client.shouldInterceptRequest(page.view(), request);
        if (custom != null) {
            return read(url, custom.getData(), custom.getMimeType(), custom.getEncoding());
        }
        Uri uri = request.getUrl();
        if (url.startsWith("file:///android_asset/")) {
            String path = uri.getPath().substring("/android_asset/".length());
            if (path.contains("..") || path.startsWith("/")) throw new IOException("Invalid asset");
            String type = HttpURLConnection.guessContentTypeFromName(path);
            return read(url, context.getAssets().open(path), type, null);
        }
        if (content && "content".equals(uri.getScheme())) {
            return read(url, context.getContentResolver().openInputStream(uri),
                    context.getContentResolver().getType(uri), null);
        }
        if (!allowed(url, offline)) throw new SecurityException("Navigation blocked");
        if (post == null) {
            String[] fields = new String[headers.size() * 2];
            int i = 0;
            for (Map.Entry<String, String> field : headers.entrySet()) {
                fields[i++] = field.getKey();
                fields[i++] = field.getValue();
            }
            return new Load(url, fields, null, null, null);
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(15000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            connection.setDoOutput(true);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(post);
            }
            if (connection.getResponseCode() / 100 == 3) throw new IOException("POST redirect unsupported");
            return read(url, connection.getInputStream(), connection.getContentType(), null);
        } finally {
            connection.disconnect();
        }
    }

    private static Load read(String url, InputStream input, String mime, String encoding) throws IOException {
        if (input == null) throw new IOException("Empty WebView response");
        byte[] bytes;
        try (input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = input.read(buffer)) >= 0) {
                if (output.size() + count > TextPayload.MAX_BYTES) throw new IOException("Response too large");
                output.write(buffer, 0, count);
            }
            bytes = output.toByteArray();
        }
        String type = mime == null ? "text/html" : mime.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        Charset charset = encoding == null || encoding.isEmpty() ? StandardCharsets.UTF_8 : Charset.forName(encoding);
        String text = type.equals("text/html") ? new String(bytes, charset)
                : Base64.encodeToString(bytes, Base64.NO_WRAP);
        return new Load(url, null, new TextPayload(text), type, null);
    }

    private PageLoader() {
    }
}
