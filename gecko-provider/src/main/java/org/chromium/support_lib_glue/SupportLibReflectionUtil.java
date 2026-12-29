package org.chromium.support_lib_glue;

import android.net.Uri;
import android.webkit.WebView;

import com.eitanliu.javascript.gecko.PageScripts;
import com.eitanliu.javascript.gecko.provider.GeckoWebViewFactoryProvider;
import com.eitanliu.javascript.gecko.provider.GeckoWebViewProvider;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.util.Objects;
import java.util.concurrent.Callable;
import java.util.function.Consumer;

/** AndroidX WebKit 约定的跨类加载器入口。只声明已实现的字符串消息和文档脚本协议。 */
public final class SupportLibReflectionUtil {
    private static final String LISTENER = "org.chromium.support_lib_boundary.WebMessageListenerBoundaryInterface";

    public static InvocationHandler createWebViewProviderFactory() {
        return (proxy, method, args) -> switch (method.getName()) {
            case "getSupportedFeatures" -> new String[]{"WEB_MESSAGE_LISTENER", "DOCUMENT_START_SCRIPT:1"};
            case "createWebView" -> forView((WebView) args[0]);
            default -> objectMethod(proxy, method, args);
        };
    }

    private static InvocationHandler forView(WebView view) {
        GeckoWebViewProvider page = Objects.requireNonNull(GeckoWebViewFactoryProvider.find(view));
        PageScripts scripts = page.scripts();
        return (proxy, method, args) -> switch (method.getName()) {
            case "addDocumentStartJavaScript" -> {
                Runnable remove = scripts.addScript((String) args[0], (String[]) args[1]);
                yield (InvocationHandler) (object, call, values) -> {
                    if (!"remove".equals(call.getName())) return objectMethod(object, call, values);
                    remove.run();
                    return null;
                };
            }
            case "addWebMessageListener" -> {
                ClassLoader loader = method.getDeclaringClass().getClassLoader();
                Method receive = loader.loadClass(LISTENER).getMethod("onPostMessage",
                        WebView.class, InvocationHandler.class, Uri.class, boolean.class, InvocationHandler.class);
                InvocationHandler callback = (InvocationHandler) args[2];
                scripts.addListener((String) args[0], (String[]) args[1], (host, origin, text, reply) -> {
                    try {
                        callback.invoke(null, receive, new Object[]{host, message(text), origin, true, new Reply(reply)});
                    } catch (RuntimeException | Error error) {
                        throw error;
                    } catch (Throwable error) {
                        throw new IllegalStateException("WebKit message listener failed", error);
                    }
                });
                yield null;
            }
            case "removeWebMessageListener" -> {
                scripts.removeListener((String) args[0]);
                yield null;
            }
            case "getWebViewClient" -> page.getWebViewClient();
            case "getWebChromeClient" -> page.getWebChromeClient();
            default -> objectMethod(proxy, method, args);
        };
    }

    private static InvocationHandler message(String text) {
        return (proxy, method, args) -> switch (method.getName()) {
            case "getData" -> text;
            case "getPorts" -> new InvocationHandler[0];
            case "getSupportedFeatures" -> new String[0];
            default -> objectMethod(proxy, method, args);
        };
    }

    private static final class Reply implements InvocationHandler {
        private final Consumer<String> send;
        private Object peer;

        Reply(Consumer<String> send) {
            this.send = send;
        }

        @Override
        public Object invoke(Object proxy, Method method, Object[] args) throws Exception {
            return switch (method.getName()) {
                case "getOrCreatePeer" -> {
                    if (peer == null) peer = ((Callable<?>) args[0]).call();
                    yield peer;
                }
                case "postMessage" -> {
                    send.accept((String) args[0]);
                    yield null;
                }
                default -> objectMethod(proxy, method, args);
            };
        }
    }

    private static Object objectMethod(Object proxy, Method method, Object[] args) {
        return switch (method.getName()) {
            case "equals" -> proxy == args[0];
            case "hashCode" -> System.identityHashCode(proxy);
            case "toString" -> "Gecko WebView";
            default -> throw new UnsupportedOperationException(method.getName());
        };
    }

    private SupportLibReflectionUtil() {
    }
}
