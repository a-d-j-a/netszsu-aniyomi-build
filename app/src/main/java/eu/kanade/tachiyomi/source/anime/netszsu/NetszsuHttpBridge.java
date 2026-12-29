package eu.kanade.tachiyomi.source.anime.netszsu;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * HTTP transport bridge for the embedded Python engine.
 *
 * Some CDNs (Cloudflare JA3/JA4 filtering) 403 CPython's TLS
 * ClientHello while Android's OkHttp/BoringSSL stack passes.
 * The Python http layer calls this only after its urllib attempt
 * looks blocked.  Static signature is Chaquopy-friendly:
 * String[]/byte[] in, Object[]{status, url, headers[], body}
 * out, which Chaquopy converts to native Python types.
 */
public final class NetszsuHttpBridge {

    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();

    private NetszsuHttpBridge() {
    }

    public static Object[] fetch(
        String url,
        String method,
        String[] flatHeaders,
        byte[] data,
        int timeoutMs,
        int maxBytes
    ) {
        try {
            Request.Builder rb = new Request.Builder().url(url);
            String contentType = "application/json";
            if (flatHeaders != null) {
                for (int i = 0; i + 1 < flatHeaders.length; i += 2) {
                    String k = flatHeaders[i];
                    String v = flatHeaders[i + 1];
                    if (k == null || v == null) {
                        continue;
                    }
                    if ("Content-Type".equalsIgnoreCase(k)) {
                        contentType = v;
                    }
                    rb.addHeader(k, v);
                }
            }
            String m = method == null ? "GET" : method.toUpperCase();
            if (data != null) {
                RequestBody body = RequestBody.create(
                    data, MediaType.parse(contentType)
                );
                rb.method(m, body);
            } else if (!"GET".equals(m) && !"HEAD".equals(m)) {
                RequestBody body = RequestBody.create(
                    new byte[0], MediaType.parse(contentType)
                );
                rb.method(m, body);
            } else {
                rb.method(m, null);
            }
            OkHttpClient client = CLIENT;
            if (timeoutMs > 0) {
                client = CLIENT.newBuilder()
                    .callTimeout(timeoutMs + 15000, TimeUnit.MILLISECONDS)
                    .connectTimeout(Math.min(timeoutMs, 15000), TimeUnit.MILLISECONDS)
                    .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .build();
            }
            try (Response resp = client.newCall(rb.build()).execute()) {
                byte[] body = new byte[0];
                if (resp.body() != null) {
                    if (maxBytes > 0) {
                        okio.Buffer buf = new okio.Buffer();
                        resp.body().source().readAll(buf);
                        byte[] all = buf.readByteArray();
                        body = all.length > maxBytes
                            ? java.util.Arrays.copyOf(all, maxBytes)
                            : all;
                    } else {
                        body = resp.body().bytes();
                    }
                }
                List<String> flat = new ArrayList<>();
                for (String name : resp.headers().names()) {
                    for (String value : resp.headers().values(name)) {
                        flat.add(name.toLowerCase());
                        flat.add(value);
                    }
                }
                return new Object[]{
                    resp.code(),
                    resp.request().url().toString(),
                    flat.toArray(new String[0]),
                    body,
                };
            }
        } catch (Throwable t) {
            return null;
        }
    }
}
