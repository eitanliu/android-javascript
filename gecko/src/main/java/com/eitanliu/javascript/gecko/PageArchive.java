package com.eitanliu.javascript.gecko;

import android.net.Uri;
import android.util.AtomicFile;
import android.util.Base64;

import org.json.JSONException;
import org.json.JSONTokener;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/** 保存当前主文档和已内联的资源，不重新发起网络请求。 */
final class PageArchive {
    static String write(String basename, boolean auto, String url, String value) {
        File target = null;
        try {
            Object decoded = new JSONTokener(value).nextValue();
            if (!(decoded instanceof String html) || html.isEmpty()) return null;
            String location = url == null || url.contains("\n") || url.contains("\r") ? "about:blank" : url;
            String boundary = "webview-" + UUID.randomUUID();
            String head = "MIME-Version: 1.0\r\n"
                    + "Content-Type: multipart/related; type=\"text/html\"; boundary=\"" + boundary + "\"\r\n"
                    + "\r\n--" + boundary + "\r\nContent-Location: " + location + "\r\n"
                    + "Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n";
            target = auto ? createFile(new File(basename), location) : new File(basename);
            AtomicFile file = new AtomicFile(target);
            FileOutputStream stream = file.startWrite();
            try {
                stream.write(head.getBytes(StandardCharsets.UTF_8));
                stream.write(Base64.encode(html.getBytes(StandardCharsets.UTF_8), Base64.CRLF));
                stream.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.US_ASCII));
                file.finishWrite(stream);
                return target.getAbsolutePath();
            } catch (IOException error) {
                file.failWrite(stream);
                throw error;
            }
        } catch (IOException | JSONException | RuntimeException error) {
            if (auto && target != null) target.delete();
            return null;
        }
    }

    private static File createFile(File directory, String url) throws IOException {
        String host = Uri.parse(url).getHost();
        String prefix = host == null ? "page" : host.replaceAll("[^a-zA-Z0-9.-]", "_");
        return File.createTempFile("web-" + prefix + "-", ".mht", directory);
    }

    private PageArchive() {
    }
}
