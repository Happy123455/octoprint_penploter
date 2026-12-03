package com.penplotter.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Toast;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Pen Plotter for the phone: the workbench page in a full-screen WebView, plus what a browser tab can't do well.
 *
 * Phone only (the default): the app runs its own copy of sync_server.py (LocalServer, http://127.0.0.1:8791) while
 * it is open and stops it when the app is closed. It serves the bundled page, saves your work on the phone, and
 * talks to OctoPrint directly, so no computer has to be on.
 *
 * The page can still come from the computer instead (Back > Server address):
 *  - tilt aiming: the gyroscope-fused rotation sensor is streamed to the page (window.__plotterTiltQ) while the
 *    calibration HUD asks for it, so tilting the phone hovers the pen around the calibration point;
 *  - Volume down locks the calibration point, Volume up re-centres the tilt;
 *  - haptic ticks, the screen kept on, file pickers, and downloads (G-code, PDF) saved to Downloads.
 *
 * Over USB:  adb reverse tcp:8790 tcp:8790  makes the computer's server http://localhost:8790 on the phone.
 * Over Wi-Fi: press Back on the start page > Server address, and enter http://<computer IP>:8790.
 *
 * The USB link can drop without notice (cable wiggle, adb restart). The app learns the computer's Wi-Fi
 * address from the server (/__sync/info), checks the server every few seconds, and switches between USB and
 * Wi-Fi by itself when the one in use stops answering and the other one works.
 */
public class MainActivity extends Activity implements SensorEventListener {
    private static final String DEFAULT_URL = "http://localhost:8790/";   // the computer, over USB
    private static final String BUILT_IN = LocalServer.URL;               // this phone, no computer needed
    private LocalServer server;
    private static final int FILE_REQUEST = 41;

    private WebView web;
    private SharedPreferences prefs;
    private SensorManager sensors;
    private Sensor rotation;
    private Vibrator vibrator;
    private final Handler main = new Handler(Looper.getMainLooper());
    private ValueCallback<Uri[]> fileCallback;
    private volatile boolean tiltWanted = false;
    private boolean tiltRunning = false;
    private long lastTiltPush = 0;
    private boolean loadFailed = false;
    private final float[] quat = new float[4];
    private static final int CAMERA_REQUEST = 42;
    private GlideTracker glide;
    private volatile boolean glideWanted = false;
    private long lastGlidePush = 0;
    private float glideX = 0, glideY = 0, glideQ = 0;
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private volatile String current;  // the server address the page was loaded from
    private int misses = 0;           // health checks in a row that failed
    private boolean resumed = false;
    private final Runnable watchdog = new Runnable() {
        @Override public void run() {
            if (!resumed) return;
            net.execute(MainActivity.this::checkServer);
            main.postDelayed(this, 6000);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("plotter", MODE_PRIVATE);
        // once: switch to the phone's own server (a computer address saved before stays reachable in Server address)
        if (!prefs.getBoolean("built_in_default", false)) {
            prefs.edit().remove("url").putBoolean("built_in_default", true).apply();
        }
        server = LocalServer.acquire(this);
        sensors = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        // game rotation vector: gyroscope + accelerometer, no compass, so it doesn't jump near the printer's motors
        rotation = sensors.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR);
        if (rotation == null) rotation = sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(Color.parseColor("#020617"));
        getWindow().setNavigationBarColor(Color.parseColor("#020617"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#020617"));
        setContentView(web);

        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setBuiltInZoomControls(false);
        ws.setSupportZoom(false);
        ws.setUserAgentString(ws.getUserAgentString() + " PenPlotterApp/1.0");
        WebView.setWebContentsDebuggingEnabled(true);   // chrome://inspect from the computer

        web.addJavascriptInterface(new Bridge(), "PlotterNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                String host = Uri.parse(current == null ? serverUrl() : current).getHost();
                if (u.getHost() != null && u.getHost().equals(host)) return false;
                // other sites (help links, GitHub) open in the browser
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception e) { return false; }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                loadFailed = false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (!req.isForMainFrame()) return;
                loadFailed = true;
                final String failed = current, why = String.valueOf(err.getDescription());
                if (isBuiltIn(failed)) { showOffline(why); return; }
                net.execute(() -> {
                    String alt = failed == null ? null : alternative(failed);
                    if (alt != null && !base(alt).equals(base(failed)) && reachable(alt)) {
                        switchTo(alt, isUsb(alt) ? "Opened over USB" : "USB not connected: opened over Wi-Fi");
                    } else {
                        main.post(() -> showOffline(why));
                    }
                });
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent pick;
                try {
                    pick = params.createIntent();
                    pick.addCategory(Intent.CATEGORY_OPENABLE);
                    if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(Intent.createChooser(pick, "Choose a file"), FILE_REQUEST);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        if (state != null) { web.restoreState(state); current = web.getUrl() != null ? web.getUrl() : serverUrl(); }
        else open(serverUrl());
    }

    private void open(String url) {
        current = url;
        misses = 0;
        web.loadUrl(url);
    }

    private static String base(String url) {
        Uri u = Uri.parse(url);
        return u.getScheme() + "://" + u.getAuthority() + "/";
    }

    private static boolean isBuiltIn(String url) {
        return url != null && url.startsWith("http://127.0.0.1:" + LocalServer.PORT);
    }

    private static boolean isUsb(String url) {
        return !isBuiltIn(url) && (url.contains("://localhost") || url.contains("://127.0.0.1"));
    }

    private static boolean reachable(String url) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base(url) + "__sync/printer").openConnection();
            c.setConnectTimeout(2500);
            c.setReadTimeout(3000);
            int code = c.getResponseCode();
            c.disconnect();
            return code == 200;
        } catch (Exception e) {
            return false;
        }
    }

    // The other way to the same computer: Wi-Fi when on USB, USB when on Wi-Fi
    private String alternative(String url) {
        return isUsb(url) ? prefs.getString("lan_url", null) : DEFAULT_URL;
    }

    // Background: learn the Wi-Fi address while connected; switch when the current way stops answering
    private void checkServer() {
        String cur = current;
        if (cur == null || !cur.startsWith("http") || isBuiltIn(cur)) return;   // the phone's own server is always here
        if (reachable(cur)) {
            misses = 0;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base(cur) + "__sync/info").openConnection();
                c.setConnectTimeout(2500);
                c.setReadTimeout(3000);
                if (c.getResponseCode() == 200) {
                    try (InputStream in = c.getInputStream()) {
                        java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                        byte[] b = new byte[1024];
                        int n;
                        while ((n = in.read(b)) > 0) buf.write(b, 0, n);
                        String lan = new JSONObject(buf.toString("UTF-8")).optString("lan", "");
                        if (lan.startsWith("http") && !lan.contains("127.0.0.1")) prefs.edit().putString("lan_url", lan).apply();
                    }
                }
                c.disconnect();
            } catch (Exception ignored) { }
            // back to USB when it returns (steadier than Wi-Fi), if USB is the chosen address
            if (!isUsb(cur) && isUsb(serverUrl()) && reachable(DEFAULT_URL)) switchTo(DEFAULT_URL, "USB is back: switched to USB");
            return;
        }
        if (++misses < 2) return;
        misses = 0;
        String alt = alternative(cur);
        if (alt != null && !base(alt).equals(base(cur)) && reachable(alt)) {
            switchTo(alt, isUsb(alt) ? "Wi-Fi lost: switched to USB" : "USB link dropped: switched to Wi-Fi");
        } else if (!loadFailed) {
            main.post(() -> Toast.makeText(this, "Can't reach the computer at " + base(cur), Toast.LENGTH_SHORT).show());
        }
    }

    private void switchTo(String url, String why) {
        main.post(() -> {
            Toast.makeText(this, why, Toast.LENGTH_SHORT).show();
            open(url);
        });
    }

    private String serverUrl() {
        return prefs.getString("url", BUILT_IN);
    }

    // The page couldn't be reached: say why, and offer to retry or change the address
    private void showOffline(String why) {
        boolean usb = isUsb(serverUrl());
        String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{background:#020617;color:#cbd5e1;font:15px system-ui;padding:28px 20px;line-height:1.5}"
                + "h2{color:#fff;font-size:20px}code{background:#1e293b;padding:2px 6px;border-radius:4px;color:#a5b4fc}"
                + "button{font:inherit;color:#fff;background:#4f46e5;border:0;border-radius:10px;padding:12px 18px;margin:8px 8px 0 0}"
                + "button.s{background:#334155}</style></head><body>"
                + "<h2>Can't reach the workbench</h2><p>" + escape(serverUrl()) + "<br><small>" + escape(why) + "</small></p>"
                + (isBuiltIn(serverUrl())
                    ? "<p>The app's own server didn't start. Close the app fully (swipe it away) and open it again.</p>"
                    : usb
                    ? "<p>Over USB: on the computer run<br><code>python3 sync_server.py</code><br>and<br><code>adb reverse tcp:8790 tcp:8790</code><br>(or just <code>android-app/run.sh</code>).</p>"
                    : "<p>Check that <code>python3 sync_server.py</code> is running on the computer and the phone is on the same Wi-Fi.</p>")
                + "<button onclick='PlotterNative.retry()'>Retry</button>"
                + "<button class='s' onclick='PlotterNative.settings()'>Server address</button></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private static String escape(String s) {
        return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    private void askServerUrl() {
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(serverUrl());
        input.setSelectAllOnFocus(true);
        LinearLayout box = new LinearLayout(this);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        box.addView(input, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        new AlertDialog.Builder(this)
                .setTitle("Server address")
                .setMessage("Phone only (no computer): " + BUILT_IN + "\nComputer over USB: http://localhost:8790\nComputer over Wi-Fi: http://<computer IP>:8790")
                .setView(box)
                .setPositiveButton("Open", (d, w) -> {
                    String u = input.getText().toString().trim();
                    if (u.isEmpty()) u = BUILT_IN;
                    if (!u.matches("(?i)^https?://.*")) u = "http://" + u;
                    prefs.edit().putString("url", u).apply();
                    web.clearHistory();
                    open(u);
                })
                .setNeutralButton("Phone only", (d, w) -> {
                    prefs.edit().putString("url", BUILT_IN).apply();
                    web.clearHistory();
                    open(BUILT_IN);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    // ---------------------------------------------------------------- tilt sensor
    private void updateSensor() {
        boolean want = tiltWanted && hasWindowFocus() && rotation != null;
        if (want && !tiltRunning) {
            // ~200 Hz; pushes to the page are limited to ~60 per second
            sensors.registerListener(this, rotation, 5000);
            tiltRunning = true;
        } else if (!want && tiltRunning) {
            sensors.unregisterListener(this);
            tiltRunning = false;
        }
    }

    // ---------------------------------------------------------------- glide (camera optical mouse)
    private void updateGlide() {
        boolean want = glideWanted && resumed;
        if (want && (glide == null || !glide.isRunning())) {
            if (checkSelfPermission(android.Manifest.permission.CAMERA) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.CAMERA}, CAMERA_REQUEST);
                return;
            }
            if (glide == null) glide = new GlideTracker(this, (dx, dy, q) -> {
                // add up the shifts between page updates (the page gets at most ~40 per second)
                synchronized (this) { glideX += dx; glideY += dy; glideQ = q; }
                long now = SystemClock.uptimeMillis();
                if (now - lastGlidePush < 24) return;
                lastGlidePush = now;
                float x, y, qq;
                synchronized (this) { x = glideX; y = glideY; qq = glideQ; glideX = 0; glideY = 0; }
                final String js = String.format(Locale.US, "window.__plotterGlide&&window.__plotterGlide(%.3f,%.3f,%.2f)", x, y, qq);
                main.post(() -> web.evaluateJavascript(js, null));
            });
            glide.setDisplayRotation(displayRotationDegrees());
            try { glide.start(); } catch (Exception e) {
                Toast.makeText(this, "Camera unavailable: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        } else if (!want && glide != null && glide.isRunning()) {
            glide.stop();
        }
    }

    @SuppressWarnings("deprecation")
    private int displayRotationDegrees() {
        int r = getWindowManager().getDefaultDisplay().getRotation();
        return r == android.view.Surface.ROTATION_90 ? 90 : r == android.view.Surface.ROTATION_180 ? 180 : r == android.view.Surface.ROTATION_270 ? 270 : 0;
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] results) {
        super.onRequestPermissionsResult(req, perms, results);
        if (req != CAMERA_REQUEST) return;
        if (results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) updateGlide();
        else Toast.makeText(this, "Glide aiming needs the camera", Toast.LENGTH_LONG).show();
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration c) {
        super.onConfigurationChanged(c);
        if (glide != null) glide.setDisplayRotation(displayRotationDegrees());
    }

    @Override
    public void onSensorChanged(SensorEvent e) {
        long now = SystemClock.uptimeMillis();
        if (now - lastTiltPush < 16) return;
        lastTiltPush = now;
        SensorManager.getQuaternionFromVector(quat, e.values);   // w, x, y, z; device -> world
        final String js = String.format(Locale.US, "window.__plotterTiltQ&&window.__plotterTiltQ(%.6f,%.6f,%.6f,%.6f)",
                quat[0], quat[1], quat[2], quat[3]);
        web.evaluateJavascript(js, null);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) { }

    private void buzz(int ms) {
        if (vibrator == null || !vibrator.hasVibrator()) return;
        if (Build.VERSION.SDK_INT >= 29 && ms <= 20) vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK));
        else vibrator.vibrate(VibrationEffect.createOneShot(Math.max(5, Math.min(ms, 300)), VibrationEffect.DEFAULT_AMPLITUDE));
    }

    // ---------------------------------------------------------------- page <-> app
    private class Bridge {
        @JavascriptInterface public boolean isApp() { return true; }
        @JavascriptInterface public String version() { return "1.0"; }
        @JavascriptInterface public boolean hasTilt() { return rotation != null; }
        @JavascriptInterface public void startTilt() { tiltWanted = true; main.post(MainActivity.this::updateSensor); }
        @JavascriptInterface public void stopTilt() { tiltWanted = false; main.post(MainActivity.this::updateSensor); }
        @JavascriptInterface public void startGlide() { glideWanted = true; main.post(MainActivity.this::updateGlide); }
        @JavascriptInterface public void stopGlide() { glideWanted = false; main.post(MainActivity.this::updateGlide); }
        @JavascriptInterface public void vibrate(int ms) { main.post(() -> buzz(ms)); }
        @JavascriptInterface public void retry() { main.post(() -> open(serverUrl())); }
        @JavascriptInterface public void settings() { main.post(MainActivity.this::askServerUrl); }

        // a download made by the page (G-code, PDF, JSON): saved to Downloads
        @JavascriptInterface
        public void saveFile(String name, String mime, String base64) {
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                String safe = name.replaceAll("[\\\\/:*?\"<>|]+", "_");
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
                v.put(MediaStore.MediaColumns.MIME_TYPE, mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PenPlotter");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new IllegalStateException("no storage");
                try (OutputStream os = getContentResolver().openOutputStream(uri)) { os.write(data); }
                main.post(() -> Toast.makeText(MainActivity.this, "Saved to Downloads/PenPlotter/" + safe, Toast.LENGTH_SHORT).show());
            } catch (Exception e) {
                main.post(() -> Toast.makeText(MainActivity.this, "Couldn't save " + name + ": " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        }
    }

    // Volume down = lock the calibration point, Volume up = re-centre the tilt (only while aiming)
    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        int k = e.getKeyCode();
        if ((tiltWanted || glideWanted) && (k == KeyEvent.KEYCODE_VOLUME_DOWN || k == KeyEvent.KEYCODE_VOLUME_UP)) {
            if (e.getAction() == KeyEvent.ACTION_DOWN && e.getRepeatCount() == 0) {
                web.evaluateJavascript("window.__plotterVolumeKey&&window.__plotterVolumeKey('"
                        + (k == KeyEvent.KEYCODE_VOLUME_DOWN ? "down" : "up") + "')", null);
            }
            return true;
        }
        return super.dispatchKeyEvent(e);
    }

    @Override
    public void onBackPressed() {
        if (!loadFailed && web.canGoBack()) { web.goBack(); return; }
        new AlertDialog.Builder(this)
                .setTitle("Pen Plotter")
                .setItems(new CharSequence[]{"Reload", "Server address…", "Exit"}, (d, which) -> {
                    if (which == 0) open(serverUrl());
                    else if (which == 1) askServerUrl();
                    else finish();
                })
                .show();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req != FILE_REQUEST || fileCallback == null) { super.onActivityResult(req, res, data); return; }
        Uri[] result = null;
        if (res == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override
    public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        updateSensor();
    }

    @Override
    protected void onPause() {
        super.onPause();
        resumed = false;
        main.removeCallbacks(watchdog);
        if (glide != null && glide.isRunning()) glide.stop();
        if (tiltRunning) { sensors.unregisterListener(this); tiltRunning = false; }
        web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        updateSensor();
        resumed = true;
        main.removeCallbacks(watchdog);
        main.postDelayed(watchdog, 3000);
        updateGlide();
    }

    @Override
    protected void onDestroy() {
        // the app is closed: its server stops with it (once no other screen of the app still uses it)
        if (server != null) LocalServer.release();
        super.onDestroy();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }
}
