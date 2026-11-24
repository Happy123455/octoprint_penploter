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

import java.io.OutputStream;
import java.util.Locale;

/**
 * Pen Plotter for the phone: the workbench page (served by sync_server.py on the computer) in a full-screen
 * WebView, plus what a browser tab can't do well:
 *  - tilt aiming: the gyroscope-fused rotation sensor is streamed to the page (window.__plotterTiltQ) while the
 *    calibration HUD asks for it, so tilting the phone hovers the pen around the calibration point;
 *  - Volume down locks the calibration point, Volume up re-centres the tilt;
 *  - haptic ticks, the screen kept on, file pickers, and downloads (G-code, PDF) saved to Downloads.
 *
 * Over USB:  adb reverse tcp:8790 tcp:8790  makes the computer's server http://localhost:8790 on the phone.
 * Over Wi-Fi: press Back on the start page > Server address, and enter http://<computer IP>:8790.
 */
public class MainActivity extends Activity implements SensorEventListener {
    private static final String DEFAULT_URL = "http://localhost:8790/";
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

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("plotter", MODE_PRIVATE);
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
                String base = Uri.parse(serverUrl()).getHost();
                if (u.getHost() != null && u.getHost().equals(base)) return false;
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
                showOffline(String.valueOf(err.getDescription()));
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

        if (state != null) web.restoreState(state);
        else web.loadUrl(serverUrl());
    }

    private String serverUrl() {
        return prefs.getString("url", DEFAULT_URL);
    }

    // The page couldn't be reached: say why, and offer to retry or change the address
    private void showOffline(String why) {
        boolean usb = serverUrl().contains("localhost") || serverUrl().contains("127.0.0.1");
        String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{background:#020617;color:#cbd5e1;font:15px system-ui;padding:28px 20px;line-height:1.5}"
                + "h2{color:#fff;font-size:20px}code{background:#1e293b;padding:2px 6px;border-radius:4px;color:#a5b4fc}"
                + "button{font:inherit;color:#fff;background:#4f46e5;border:0;border-radius:10px;padding:12px 18px;margin:8px 8px 0 0}"
                + "button.s{background:#334155}</style></head><body>"
                + "<h2>Can't reach the workbench</h2><p>" + escape(serverUrl()) + "<br><small>" + escape(why) + "</small></p>"
                + (usb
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
                .setMessage("USB (adb reverse): http://localhost:8790\nWi-Fi: http://<computer IP>:8790")
                .setView(box)
                .setPositiveButton("Open", (d, w) -> {
                    String u = input.getText().toString().trim();
                    if (u.isEmpty()) u = DEFAULT_URL;
                    if (!u.matches("(?i)^https?://.*")) u = "http://" + u;
                    prefs.edit().putString("url", u).apply();
                    web.clearHistory();
                    web.loadUrl(u);
                })
                .setNeutralButton("USB default", (d, w) -> {
                    prefs.edit().putString("url", DEFAULT_URL).apply();
                    web.loadUrl(DEFAULT_URL);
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
        @JavascriptInterface public void vibrate(int ms) { main.post(() -> buzz(ms)); }
        @JavascriptInterface public void retry() { main.post(() -> web.loadUrl(serverUrl())); }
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
        if (tiltWanted && (k == KeyEvent.KEYCODE_VOLUME_DOWN || k == KeyEvent.KEYCODE_VOLUME_UP)) {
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
                    if (which == 0) web.loadUrl(serverUrl());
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
        if (tiltRunning) { sensors.unregisterListener(this); tiltRunning = false; }
        web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        updateSensor();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }
}
