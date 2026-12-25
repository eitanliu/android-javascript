package com.eitanliu.javascript.gecko.provider;

import android.os.Handler;

import org.mozilla.geckoview.GeckoSession;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/** Bundle 仅持有不透明标识。Gecko 的序列化状态不接受外部输入，也不会写入系统跨应用保存的状态。 */
final class SessionSnapshots {
    private record Snapshot(String profile, String url, GeckoSession.SessionState state) {
    }

    private static final Map<String, Snapshot> saved = new LinkedHashMap<>();

    static synchronized String save(String profile, String url, GeckoSession.SessionState state,
            Handler handler) {
        if (state == null || state.isEmpty() || !Document.network(url)) return null;
        int index = state.getCurrentIndex();
        if (index < 0 || index >= state.size() || !url.equals(state.get(index).getUri())) return null;
        for (int i = 0; i < state.size(); i++) {
            if (!Document.network(state.get(i).getUri())) return null;
        }
        String key = UUID.randomUUID().toString();
        saved.put(key, new Snapshot(profile, url, state));
        if (saved.size() > 32) saved.remove(saved.keySet().iterator().next());
        handler.postDelayed(() -> expire(key), 10 * 60 * 1000L);
        return key;
    }

    static synchronized GeckoSession.SessionState get(String key, String profile, String url) {
        Snapshot snapshot = saved.get(key);
        if (snapshot == null || !snapshot.profile.equals(profile) || !snapshot.url.equals(url)) return null;
        return snapshot.state;
    }

    static synchronized void clear(String profile) {
        saved.values().removeIf(snapshot -> snapshot.profile.equals(profile));
    }

    private static synchronized void expire(String key) {
        saved.remove(key);
    }

    private SessionSnapshots() {
    }
}
