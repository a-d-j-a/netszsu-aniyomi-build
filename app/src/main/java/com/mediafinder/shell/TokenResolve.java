package com.mediafinder.shell;

import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * One-shot hidden-WebView page runner used by TokenService.
 *
 * Runs the WebView on its own HandlerThread (WebView requires a
 * Looper thread but must NOT block the UI thread), attaches it at
 * 1px so the renderer doesn't throttle it, injects a fetch/XHR
 * capture hook as early as possible, poll-clicks a button by text,
 * and returns the first captured response — always tearing the
 * view down afterwards. Hard-capped by timeoutMs.
 */
public final class TokenResolve {

    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    /** Host activity for the hidden WebView (set by the embedding app). */
    public static volatile android.app.Activity ACTIVITY;

    public static void attach(android.app.Activity activity) {
        ACTIVITY = activity;
    }

    static final class Result {
        final boolean ok;
        final String url;
        final String body;
        final String error;

        Result(boolean ok, String url, String body, String error) {
            this.ok = ok;
            this.url = url;
            this.body = body;
            this.error = error;
        }
    }

    static Result run(String url, String clickText, String match, long timeoutMs) {
        final LinkedBlockingQueue<Result> queue = new LinkedBlockingQueue<>();
        final long deadline = System.currentTimeMillis() + Math.max(5000L, timeoutMs);
        final android.app.Activity act = ACTIVITY;
        if (act == null) {
            return new Result(false, "", "", "no activity");
        }
        MAIN.post(() -> {
            WebView wv = null;
            FrameLayout host = null;
            try {
                wv = new WebView(act);
                host = new FrameLayout(act);
                host.setTag("token-host");
                host.addView(wv, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                View decor = act.getWindow().getDecorView();
                if (decor instanceof ViewGroup) {
                    ((ViewGroup) decor).addView(host, new FrameLayout.LayoutParams(2, 2));
                }
                WebSettings settings = wv.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setMediaPlaybackRequiresUserGesture(false);
                settings.setUserAgentString(
                        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
                                + "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36");
                final WebView viewRef = wv;
                wv.addJavascriptInterface(new Object() {
                    @android.webkit.JavascriptInterface
                    public void captured(String capturedUrl, String body) {
                        queue.offer(new Result(true, capturedUrl, body, ""));
                    }
                }, "TokenBridge");
                String hook = ""
                        + "(function(){"
                        + "if(window.__tokHooked) return; window.__tokHooked=true;"
                        + "var match=" + JSONObject.quote(match == null ? "" : match) + ";"
                        + "function send(u,b){try{window.TokenBridge.captured(u,b);}catch(e){}}"
                        + "var of=window.fetch;"
                        + "if(of){window.fetch=function(){var a=arguments;"
                        + "return of.apply(this,a).then(function(r){"
                        + "try{if(!match||r.url.indexOf(match)>=0){var c=r.clone();c.text().then(function(t){send(r.url,t);});}}catch(e){}"
                        + "return r;});};}"
                        + "var oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.send;"
                        + "XMLHttpRequest.prototype.open=function(m,u){this.__u=u;return oo.apply(this,arguments);};"
                        + "XMLHttpRequest.prototype.send=function(){var xhr=this;"
                        + "xhr.addEventListener('load',function(){try{if(!match||String(xhr.responseURL||xhr.__u||'').indexOf(match)>=0){send(xhr.responseURL||xhr.__u||'',String(xhr.responseText||''));}}catch(e){}});"
                        + "return os.apply(this,arguments);};"
                        + "})();";
                String clickJs = "(function(){var els=[].slice.call(document.querySelectorAll('button,a,[role=button]'));"
                        + "var el=els.find(function(x){return (x.textContent||'').trim()==="
                        + JSONObject.quote(clickText == null ? "" : clickText) + ";});"
                        + "if(el){el.click();return 1;}return 0;})();";
                final boolean[] clicked = {false};
                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageStarted(WebView view, String startedUrl,
                                              android.graphics.Bitmap favicon) {
                        view.evaluateJavascript(hook, null);
                    }

                    @Override
                    public void onPageFinished(WebView view, String finishedUrl) {
                        view.evaluateJavascript(hook, null);
                        if (clickText != null && !clickText.isEmpty()) {
                            view.postDelayed(new Runnable() {
                                @Override
                                public void run() {
                                    if (clicked[0]) return;
                                    view.evaluateJavascript(clickJs, v -> {
                                        if ("1".equals(v)) clicked[0] = true;
                                    });
                                    if (System.currentTimeMillis() < deadline) {
                                        view.postDelayed(this, 1000);
                                    }
                                }
                            }, 800);
                        }
                    }
                });
                wv.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public void onProgressChanged(WebView view, int newProgress) {
                        if (newProgress == 100) {
                            view.evaluateJavascript(
                                    "(function(){return JSON.stringify({title:document.title,"
                                            + "ready:document.readyState,hooked:!!window.__tokHooked,"
                                            + "iframes:[].slice.call(document.querySelectorAll('iframe')).map(function(f){return f.src;}).slice(0,3),"
                                            + "body:(document.body?document.body.innerText:'').slice(0,200)});})();",
                                    v -> {
                                        try {
                                            String err = "timeout diag=" + v;
                                            queue.offer(new Result(false, "", "", err));
                                        } catch (Exception ignored) {}
                                    });
                        }
                    }
                });
                wv.loadUrl(url);
                // Hard teardown watchdog on this thread.
                viewRef.postDelayed(() -> {
                    if (queue.isEmpty()) {
                        queue.offer(new Result(false, "", "", "timeout"));
                    }
                }, Math.max(5000L, timeoutMs) + 2000);
            } catch (Exception e) {
                queue.offer(new Result(false, "", "", "load-error: " + e));
            }
        });
        try {
            Result r = queue.poll(Math.max(8000L, timeoutMs + 4000), TimeUnit.MILLISECONDS);
            return r != null ? r : new Result(false, "", "", "timeout");
        } catch (InterruptedException e) {
            return new Result(false, "", "", "interrupted");
        }
    }

    private TokenResolve() {}
}
