package com.eitanliu.javascript.gecko;

import java.net.URI;
import java.util.Locale;

/** 只从已提交的主文档 URL 提取来源。默认端口折叠，通配子域不包含裸域。 */
final class Origin {
    static String of(String url) {
        if (url == null) return "null";
        try {
            URI uri = URI.create(url);
            if (uri.getRawUserInfo() != null || uri.getHost() == null) return "null";
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) return "null";
            int defaultPort = scheme.equals("https") ? 443 : 80;
            int port = uri.getPort();
            if (port > 65535) return "null";
            return scheme + "://" + uri.getHost().toLowerCase(Locale.ROOT)
                    + (port < 0 || port == defaultPort ? "" : ":" + port);
        } catch (IllegalArgumentException | NullPointerException invalid) {
            return "null";
        }
    }

    static boolean matches(String origin, String[] rules) {
        for (String rule : rules) {
            if ("*".equals(rule)) return true;
            if ("null".equals(origin)) continue;
            if (rule.contains("://*.")) {
                String target = of(rule.replace("://*.", "://"));
                int host = origin.indexOf("://") + 3;
                if (!target.equals("null") && target.startsWith(origin.substring(0, host))
                        && origin.endsWith("." + target.substring(host))) return true;
            } else if (origin.equals(of(rule))) {
                return true;
            }
        }
        return false;
    }

    static String[] validate(String[] rules) {
        for (String rule : rules) {
            if ("*".equals(rule)) continue;
            String plain = rule.replace("://*.", "://");
            URI uri = URI.create(plain);
            if ("null".equals(of(plain)) || !uri.getRawPath().isEmpty()
                    || uri.getRawQuery() != null || uri.getRawFragment() != null) {
                throw new IllegalArgumentException("Invalid WebView origin " + rule);
            }
        }
        return rules.clone();
    }

    private Origin() {
    }
}
