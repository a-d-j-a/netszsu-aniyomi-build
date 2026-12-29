package com.mediafinder.shell;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Tiny localhost service the Python engine calls when a provider
 * needs a browser-minted token (e.g. vidrift's /api/source token):
 *
 *   POST /resolve  {"url":"https://…/movie.html?id=…",
 *                   "clickText":"Watch now",
 *                   "matchSubstring":"/api/source/",
 *                   "timeoutMs":20000}
 *   -> {"ok":true,"url":"…captured…","body":"…response body…"}
 *   -> {"ok":false,"error":"timeout"}
 *
 * A hidden WebView loads the page, an injected fetch/XHR hook
 * captures matching response bodies, an optional button is clicked,
 * and the first capture is returned. Way faster than booting
 * headless Chromium because the WebView is already warm.
 */
public class TokenService {

    private ServerSocket server;
    private volatile boolean running = false;
    private Thread acceptThread;
    private final List<WebView> hiddenViews = new ArrayList<>();

    public void start(int port) {
        try {
            server = new ServerSocket(port, 8, java.net.InetAddress.getByName("127.0.0.1"));
            running = true;
            acceptThread = new Thread(this::acceptLoop, "token-service");
            acceptThread.setDaemon(true);
            acceptThread.start();
        } catch (Exception ignored) {
            // Service is best-effort; engine falls back to Chromium.
        }
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket sock = server.accept();
                Executors.newCachedThreadPool().execute(() -> handleClient(sock));
            } catch (Exception e) {
                if (running) { /* transient */ }
                else break;
            }
        }
    }

    private void handleClient(Socket sock) {
        try { sock.setSoTimeout(30000); } catch (Exception ignored) {}
        try (Socket s = sock;
             BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
             OutputStream out = s.getOutputStream()) {
            String requestLine = in.readLine();
            if (requestLine == null) return;
            String[] parts = requestLine.split(" ");
            String method = parts.length > 0 ? parts[0] : "GET";
            String path = parts.length > 1 ? parts[1] : "/";
            int contentLength = 0;
            String line;
            while ((line = in.readLine()) != null && !line.isEmpty()) {
                String low = line.toLowerCase();
                if (low.startsWith("content-length:")) {
                    try { contentLength = Integer.parseInt(line.substring(15).trim()); } catch (Exception ignored) {}
                }
            }
            String body = "";
            if (contentLength > 0) {
                char[] buf = new char[contentLength];
                int read = 0;
                while (read < contentLength) {
                    int n = in.read(buf, read, contentLength - read);
                    if (n < 0) break;
                    read += n;
                }
                body = new String(buf, 0, read);
            }
            int code;
            String respBody;
            if (path.startsWith("/health")) {
                code = 200; respBody = "{\"ok\":true}";
            } else if (path.startsWith("/resolve") && "POST".equalsIgnoreCase(method)) {
                try {
                    JSONObject req = new JSONObject(body.isEmpty() ? "{}" : body);
                    JSONObject result = resolve(
                            req.optString("url", ""),
                            req.optString("clickText", ""),
                            req.optString("matchSubstring", ""),
                            req.optLong("timeoutMs", 20000L));
                    code = 200; respBody = result.toString();
                } catch (Exception e) {
                    code = 500; respBody = "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e)) + "\"}";
                }
            } else {
                code = 404; respBody = "{\"ok\":false,\"error\":\"not found\"}";
            }
            byte[] bytes = respBody.getBytes(StandardCharsets.UTF_8);
            String head = "HTTP/1.1 " + code + " " + (code == 200 ? "OK" : "ERR") + "\r\n"
                    + "Content-Type: application/json\r\n"
                    + "Content-Length: " + bytes.length + "\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.write(bytes);
            out.flush();
        } catch (Exception ignored) {}
    }

    public void stop() {
        running = false;
        if (server != null) {
            try { server.close(); } catch (Exception ignored) {}
            server = null;
        }
        Handler h = new Handler(Looper.getMainLooper());
        h.post(() -> {
            for (WebView wv : hiddenViews) {
                try { wv.destroy(); } catch (Exception ignored) {}
            }
            hiddenViews.clear();
        });
    }

    private static String esc(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private JSONObject resolve(String url, String clickText, String match, long timeoutMs) {
        JSONObject out = new JSONObject();
        try {
            TokenResolve.Result r = TokenResolve.run(url, clickText, match, timeoutMs);
            out.put("ok", r.ok);
            if (r.ok) {
                out.put("url", r.url);
                out.put("body", r.body);
            } else {
                out.put("error", r.error == null || r.error.isEmpty() ? "timeout" : r.error);
            }
        } catch (Exception e) {
            try { out.put("ok", false); out.put("error", String.valueOf(e)); } catch (Exception ignored) {}
        }
        return out;
    }
}
