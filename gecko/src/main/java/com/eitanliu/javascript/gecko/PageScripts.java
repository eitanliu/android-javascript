package com.eitanliu.javascript.gecko;

import android.net.Uri;
import android.webkit.GeckoMessagePort;
import android.webkit.JavascriptInterface;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import androidx.annotation.RequiresApi;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

/** 通道与回调保存在宿主侧，不向提供程序传 Android 对象。 */
@RequiresApi(30)
public final class PageScripts {
    public interface Listener {
        void receive(WebView view, Uri origin, String data, Consumer<String> reply);
    }

    private record Channel(String[] rules, Listener listener) {
    }

    private record Script(String[] rules, String code) {
    }

    private final Map<String, Channel> channels = new LinkedHashMap<>();
    private final List<Script> scripts = new ArrayList<>();
    private final Map<String, Object> interfaces = new HashMap<>();
    private final Map<String, GeckoMessagePort> ports = new HashMap<>();
    private final String dispatch = JSONObject.quote("ports_" + UUID.randomUUID());
    private int generation;

    public void addListener(String name, String[] rules, Listener listener) {
        if (name == null || name.isEmpty() || channels.containsKey(name)) {
            throw new IllegalArgumentException("Invalid or duplicate JavaScript object");
        }
        channels.put(name, new Channel(Origin.validate(rules), listener));
    }

    public void removeListener(String name) {
        channels.remove(name);
    }

    public Runnable addScript(String code, String[] rules) {
        Script script = new Script(Origin.validate(rules), code);
        scripts.add(script);
        return () -> scripts.remove(script);
    }

    void addInterface(Object object, String name) {
        if (object != null && name != null) interfaces.put(name, object);
    }

    void removeInterface(String name) {
        interfaces.remove(name);
    }

    void navigating() {
        generation++;
        for (GeckoMessagePort port : ports.values()) port.close();
        ports.clear();
    }

    void transfer(GeckoPage page, WebMessage message, String origin) {
        JSONArray ids = new JSONArray();
        if (message.getPorts() != null) {
            for (WebMessagePort port : message.getPorts()) {
                if (!(port instanceof GeckoMessagePort local)) throw new IllegalArgumentException("Foreign port");
                String id = UUID.randomUUID().toString();
                ids.put(id);
                ports.put(id, local);
                local.transfer(next -> page.deliver("window[" + dispatch + "]?.send("
                        + JSONObject.quote(id) + "," + JSONObject.quote(next.getData()) + ")"));
            }
        }
        page.evaluateJavaScript("window[" + dispatch + "]?.receive("
                + JSONObject.quote(message.getData()) + "," + ids + "," + JSONObject.quote(origin) + ")", null);
    }

    TextPayload startup(String url, String[] cookies, boolean console) {
        String origin = Origin.of(url);
        StringBuilder script = new StringBuilder("const ports=new Map();window[")
                .append(dispatch).append("]={send:(id,data)=>ports.get(id)?.postMessage(data),")
                .append("receive:(data,ids,origin)=>{if(location.origin!=='null'&&origin!==location.origin)return;")
                .append("const list=ids.map(id=>{const c=new MessageChannel();")
                .append("ports.set(id,c.port1);c.port1.onmessage=e=>send({port:id,data:String(e.data)});")
                .append("return c.port2});window.postMessage(data,'*',list)}};")
                .append("const measure=()=>send({dimensions:[document.documentElement.scrollWidth,")
                .append("document.documentElement.scrollHeight]});")
                .append("if(document.readyState==='complete')measure();")
                .append("else window.addEventListener('load',measure,{once:true});");
        if (console) {
            script.append("for(const level of ['log','info','warn','error','debug']){")
                    .append("const original=console[level].bind(console);console[level]=(...args)=>{")
                    .append("original(...args);try{const text=args.map(String).join(' ').slice(0,16384);")
                    .append("queueMicrotask(()=>send({level,text}))}catch{}}}");
        }
        if (cookies != null) {
            script.append("if(location.origin===").append(JSONObject.quote(origin)).append("){")
                    .append("try{for(const value of ").append(new JSONArray(List.of(cookies)))
                    .append(")document.cookie=value;")
                    .append("const snapshot=()=>send({cookies:document.cookie});")
                    .append("window.addEventListener('load',snapshot,{once:true});")
                    .append("window.cookieStore?.addEventListener('change',snapshot)}catch{}}");
        }
        for (Map.Entry<String, Channel> entry : channels.entrySet()) {
            if (!Origin.matches(origin, entry.getValue().rules)) continue;
            String name = JSONObject.quote(entry.getKey());
            script.append("{const channel=new EventTarget();channel.postMessage=value=>{")
                    .append("send({channel:").append(name).append(",data:String(value)})};")
                    .append("window[").append(name).append("]=channel;}");
        }
        for (Map.Entry<String, Object> entry : interfaces.entrySet()) {
            String name = JSONObject.quote(entry.getKey());
            script.append("{const api=Object.create(null);");
            for (Method method : entry.getValue().getClass().getMethods()) {
                if (!exposed(method)) continue;
                String key = JSONObject.quote(method.getName());
                script.append("api[").append(key).append("]=(...args)=>JSON.parse(send({api:")
                        .append(name).append(",method:").append(key).append(",args})||'null');");
            }
            script.append("window[").append(name).append("]=api;}");
        }
        for (Script item : scripts) {
            if (Origin.matches(origin, item.rules)) {
                script.append("try{(0,eval)(").append(JSONObject.quote(item.code)).append(")}catch{}");
            }
        }
        return new TextPayload("send=>{" + script + "}");
    }

    void receive(GeckoPage page, int id, String url, String value) {
        String origin = Origin.of(url);
        try {
            JSONObject message = new JSONObject(value);
            if (message.has("level")) {
                page.reply(id, "null");
                page.console(message.getString("level"), url, message.getString("text"));
                return;
            }
            if (message.has("cookies")) {
                page.updateCookies(url, message.getString("cookies"));
                page.reply(id, "null");
                return;
            }
            if (message.has("dimensions")) {
                JSONArray size = message.getJSONArray("dimensions");
                page.dimensions(size.getInt(0), size.getInt(1));
                page.reply(id, "null");
                return;
            }
            GeckoMessagePort port = ports.get(message.optString("port", null));
            if (port != null) {
                port.fromPage(message.getString("data"));
                page.reply(id, "null");
                return;
            }
            String name = message.optString("channel", null);
            Channel channel = channels.get(name);
            if (channel != null && Origin.matches(origin, channel.rules)) {
                int document = generation;
                page.reply(id, "null");
                channel.listener.receive(page.view(), Uri.parse(origin), message.getString("data"), data -> {
                    if (document != generation || channels.get(name) != channel) return;
                    String script = "(()=>{const c=window[" + JSONObject.quote(name) + "];"
                            + "const e=new MessageEvent('message',{data:" + JSONObject.quote(data) + "});"
                            + "c?.dispatchEvent(e);c?.onmessage?.(e)})()";
                    page.evaluateJavaScript(script, null);
                });
                return;
            }
            Object object = interfaces.get(message.optString("api", null));
            if (object != null) {
                String method = message.getString("method");
                JSONArray args = message.getJSONArray("args");
                page.asyncReply(id, () -> invoke(object, method, args));
                return;
            }
        } catch (JSONException invalid) {
            // 不将畸形消息转给宿主。
        }
        page.reply(id, "null");
    }

    private static boolean exposed(Method method) {
        return method.isAnnotationPresent(JavascriptInterface.class)
                && Modifier.isPublic(method.getModifiers()) && !Modifier.isStatic(method.getModifiers());
    }

    private static String invoke(Object target, String name, JSONArray values) {
        for (Method method : target.getClass().getMethods()) {
            if (!name.equals(method.getName()) || !exposed(method)
                    || method.getParameterCount() != values.length()) continue;
            try {
                Object[] args = new Object[values.length()];
                Class<?>[] types = method.getParameterTypes();
                for (int i = 0; i < args.length; i++) {
                    Class<?> type = types[i];
                    if (values.isNull(i) && !type.isPrimitive()) args[i] = null;
                    else if (type == String.class) args[i] = values.getString(i);
                    else if (type == int.class) args[i] = values.getInt(i);
                    else if (type == long.class) args[i] = values.getLong(i);
                    else if (type == float.class) args[i] = (float) values.getDouble(i);
                    else if (type == double.class) args[i] = values.getDouble(i);
                    else if (type == boolean.class) args[i] = values.getBoolean(i);
                    else return "null";
                }
                Object result = method.invoke(target, args);
                if (result instanceof String text) return JSONObject.quote(text);
                if (result instanceof Boolean || result instanceof Number) return result.toString();
            } catch (ReflectiveOperationException | JSONException invalid) {
                return "null";
            }
        }
        return "null";
    }

    void clear() {
        navigating();
        channels.clear();
        interfaces.clear();
        scripts.clear();
    }
}
