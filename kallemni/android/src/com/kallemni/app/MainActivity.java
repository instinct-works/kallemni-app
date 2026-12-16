package com.kallemni.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;

/** Thin shell: the screen is a bundled page, the relay lives in PttService. */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/assets/index.html";
    private static final int REQ_MIC = 101;
    private static final int REQ_NOTIF = 102;

    private WebView web;
    private PermissionRequest pending;
    private boolean openClipOnLoad;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        openClipOnLoad = getIntent() != null && getIntent().getIntExtra("clip", 0) != 0;

        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(Color.rgb(11, 18, 32));
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u == null || !HOST.equals(u.getHost())) return null;
                String path = u.getPath() == null ? "/assets/index.html" : u.getPath();
                if (path.startsWith("/assets/")) path = path.substring("/assets/".length());
                else if (path.startsWith("/")) path = path.substring(1);
                if (path.isEmpty()) path = "index.html";
                try {
                    InputStream in = getAssets().open(path);
                    return new WebResourceResponse(mime(path), null, 200, "OK", null, in);
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null,
                            new ByteArrayInputStream(new byte[0]));
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (openClipOnLoad) {
                    openClipOnLoad = false;
                    view.evaluateJavascript("window.__kalNative && window.__kalNative.onOpenClip()", null);
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override public void run() { grantMic(request); }
                });
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.i("Kallemni", m.message() + " @" + m.lineNumber());
                return true;
            }
        });

        web.addJavascriptInterface(new Bridge(), "AndroidPtt");
        setContentView(web);

        PttService.ui = new PttService.Ui() {
            @Override public void onEvent(final String js) {
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (web != null) web.evaluateJavascript(js, null);
                    }
                });
            }
        };

        if (Build.VERSION.SDK_INT >= 23
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIF);
        }

        web.loadUrl(START_URL);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getIntExtra("clip", 0) != 0 && web != null) {
            web.evaluateJavascript("window.__kalNative && window.__kalNative.onOpenClip()", null);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (PttService.instance != null) PttService.instance.connectAsync();
    }

    @Override
    protected void onDestroy() {
        PttService.ui = null;
        super.onDestroy();
    }

    private void grantMic(PermissionRequest request) {
        if (Build.VERSION.SDK_INT >= 23
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pending = request;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        request.grant(request.getResources());
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code == REQ_MIC && pending != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                pending.grant(pending.getResources());
            } else {
                pending.deny();
            }
            pending = null;
        }
    }

    private static String mime(String name) {
        if (name.endsWith(".html")) return "text/html";
        if (name.endsWith(".js")) return "application/javascript";
        if (name.endsWith(".json")) return "application/json";
        if (name.endsWith(".png")) return "image/png";
        if (name.endsWith(".jpg")) return "image/jpeg";
        if (name.endsWith(".ttf")) return "font/ttf";
        if (name.endsWith(".css")) return "text/css";
        return "application/octet-stream";
    }

    /** The page never opens the socket itself in the app; it hands audio to the service. */
    public class Bridge {
        @JavascriptInterface
        public void start(String room, String name) {
            Intent i = new Intent(MainActivity.this, PttService.class);
            i.setAction(PttService.ACTION_START);
            i.putExtra(PttService.EXTRA_ROOM, room);
            i.putExtra("name", name);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
        }

        @JavascriptInterface
        public void startStream() {
            PttService s = PttService.instance;
            if (s != null) s.startStream();
        }

        @JavascriptInterface
        public void pushAudio(String b64) {
            PttService s = PttService.instance;
            if (s != null) s.pushPcm(Base64.decode(b64, Base64.NO_WRAP));
        }

        @JavascriptInterface
        public void endStream() {
            PttService s = PttService.instance;
            if (s != null) s.endStream();
        }

        @JavascriptInterface
        public void quit() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try { android.widget.Toast.makeText(MainActivity.this, "5 استلمت أمر الخروج", android.widget.Toast.LENGTH_SHORT).show(); } catch (Exception ignored) { }
                }
            });
            final Intent i = new Intent(MainActivity.this, PttService.class);
            i.setAction(PttService.ACTION_STOP);
            boolean stopped = false;
            try { stopped = stopService(i); } catch (Exception ignored) { }
            try { startService(i); } catch (Exception ignored) { }
            try { stopService(i); } catch (Exception ignored) { }
            final boolean st = stopped;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        android.widget.Toast.makeText(MainActivity.this, st ? "6 الخدمة اتقفلت" : "6 الخدمة مردتش", android.widget.Toast.LENGTH_SHORT).show();
                    } catch (Exception ignored) { }
                    try { finishAndRemoveTask(); } catch (Exception e) { try { finish(); } catch (Exception ignored) { } }
                    new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
                        @Override public void run() {
                            try { android.os.Process.killProcess(android.os.Process.myPid()); } catch (Exception ignored) { }
                        }
                    }, 700);
                }
            });
        }

        @JavascriptInterface
        public void kick() {
            PttService s = PttService.instance;
            if (s != null) s.connectAsync();
        }

        @JavascriptInterface
        public void playLast() {
            PttService s = PttService.instance;
            if (s != null) s.playLast();
        }

        @JavascriptInterface
        public String getState() {
            PttService s = PttService.instance;
            if (s == null) return "{\"status\":\"idle\",\"peer\":false}";
            return s.stateJson();
        }
    }
}
