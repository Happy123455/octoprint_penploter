package com.penplotter.app;

import android.content.Context;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The computer's sync_server.py, inside the app: runs on the phone (127.0.0.1:8791) only while the app is open,
 * so the phone needs no computer.
 *
 *   GET  /                              -> the workbench page (bundled in the app)
 *   GET  /__sync/state                  -> {"version": n, "data": {key: value}}
 *   POST /__sync/state                  <- {"client": id, "data": {key: value or null}}  (saved on the phone)
 *   GET  /__sync/wait?since=n&client=   -> waits up to 25 s for changes after version n
 *   GET  /__sync/printer                -> keep-connected status
 *   GET  /__sync/info                   -> {"lan": ""}  (no other device reaches this server)
 *   *    /octoprint/<path>              -> forwarded to the OctoPrint address saved in the app, from the phone
 *                                          itself, so there are no CORS or https/http problems
 *
 * Keep printer connected: while the server runs and the option is on, OctoPrint's connection is checked every
 * 20 s. Only when it reports Closed / Offline / Offline after error, and a serial port exists, a connect request is
 * sent. Nothing is ever sent while printing, paused or connecting.
 */
final class LocalServer {
    static final int PORT = 8791;
    static final String URL = "http://127.0.0.1:" + PORT + "/";
    private static final String TAG = "PlotterServer";
    private static final long WATCH_MS = 20000;

    private final Context ctx;
    private final File stateFile;
    private final Object lock = new Object();
    private JSONObject state;            // {"version", "data", "keyVersion", "keyClient"}
    private final JSONObject printer = new JSONObject();
    private ServerSocket socket;
    private ExecutorService pool;
    private Thread watcher;
    private volatile boolean running;

    LocalServer(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.stateFile = new File(ctx.getFilesDir(), "state.json");
    }

    // One server per app process, shared by every screen. Android can create a new screen before it destroys the
    // old one (an app update, some system changes); with a server per screen the new one could not bind the port
    // and the old one then stopped the only running server, leaving the page with nothing to talk to.
    private static LocalServer shared;
    private static int users;

    static synchronized LocalServer acquire(Context ctx) {
        if (shared == null) shared = new LocalServer(ctx);
        users++;
        shared.start();   // no-op when running; retries the bind if an earlier start failed
        return shared;
    }

    static synchronized void release() {
        if (users > 0) users--;
        if (users == 0 && shared != null) shared.stop();
    }

    // ---------------------------------------------------------------- lifecycle
    synchronized void start() {
        if (running) return;
        loadState();
        try {
            printer.put("enabled", true).put("state", JSONObject.NULL).put("error", JSONObject.NULL)
                    .put("lastCheck", 0).put("lastAction", JSONObject.NULL).put("lastActionAt", 0);
            socket = new ServerSocket();
            socket.setReuseAddress(true);
            socket.bind(new java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT));
        } catch (Exception e) {
            Log.e(TAG, "cannot start", e);
            return;
        }
        running = true;
        pool = Executors.newCachedThreadPool();
        pool.execute(() -> {
            while (running) {
                try {
                    Socket s = socket.accept();
                    pool.execute(() -> handle(s));
                } catch (IOException e) {
                    if (running) Log.w(TAG, "accept", e);
                }
            }
        });
        watcher = new Thread(this::watchPrinter, "plotter-watch");
        watcher.setDaemon(true);
        watcher.start();
        Log.i(TAG, "running at " + URL);
    }

    synchronized void stop() {
        if (!running) return;
        running = false;
        try { socket.close(); } catch (IOException ignored) { }
        if (watcher != null) watcher.interrupt();
        pool.shutdownNow();
        synchronized (lock) { lock.notifyAll(); }
        Log.i(TAG, "stopped");
    }

    // ---------------------------------------------------------------- shared state
    private void loadState() {
        synchronized (lock) {
            state = null;
            if (stateFile.exists()) {
                try (InputStream in = new FileInputStream(stateFile)) {
                    state = new JSONObject(new String(readAll(in), StandardCharsets.UTF_8));
                } catch (Exception e) {
                    Log.w(TAG, "state unreadable, starting empty", e);
                }
            }
            try {
                if (state == null) state = new JSONObject();
                if (!state.has("version")) state.put("version", 0);
                for (String k : new String[]{"data", "keyVersion", "keyClient"}) if (!state.has(k)) state.put(k, new JSONObject());
            } catch (Exception ignored) { }
        }
    }

    private void saveState() throws IOException {
        File tmp = new File(stateFile.getPath() + ".tmp");
        try (OutputStream out = new FileOutputStream(tmp)) {
            out.write(state.toString().getBytes(StandardCharsets.UTF_8));
        }
        if (!tmp.renameTo(stateFile)) throw new IOException("cannot save state");
    }

    private String dataString(String key) {
        synchronized (lock) {
            Object v = state.optJSONObject("data").opt(key);
            return v == null || v == JSONObject.NULL ? null : String.valueOf(v);
        }
    }

    private JSONObject changesSince(long since) throws Exception {
        JSONObject data = new JSONObject(), from = new JSONObject();
        JSONObject kv = state.getJSONObject("keyVersion"), kc = state.getJSONObject("keyClient"), d = state.getJSONObject("data");
        for (Iterator<String> it = kv.keys(); it.hasNext(); ) {
            String k = it.next();
            if (kv.getLong(k) > since) {
                data.put(k, d.has(k) ? d.get(k) : JSONObject.NULL);
                from.put(k, kc.opt(k) == null ? JSONObject.NULL : kc.get(k));
            }
        }
        return new JSONObject().put("version", state.getLong("version")).put("data", data).put("from", from);
    }

    // ---------------------------------------------------------------- HTTP
    private static final class Req {
        String method, path, query = "";
        final Map<String, String> headers = new LinkedHashMap<>();
        byte[] body = new byte[0];
    }

    private void handle(Socket s) {
        try (Socket sock = s) {
            sock.setSoTimeout(130000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            OutputStream out = sock.getOutputStream();
            Req r = read(in);
            if (r == null) return;
            route(r, out);
            out.flush();
        } catch (SocketException ignored) {
        } catch (Exception e) {
            Log.w(TAG, "request failed", e);
        }
    }

    private static String line(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
        }
        if (c == -1 && b.size() == 0) return null;
        return b.toString("ISO-8859-1");
    }

    private static Req read(InputStream in) throws IOException {
        String first = line(in);
        if (first == null || first.isEmpty()) return null;
        String[] p = first.split(" ");
        if (p.length < 2) return null;
        Req r = new Req();
        r.method = p[0].toUpperCase(Locale.US);
        int q = p[1].indexOf('?');
        r.path = q >= 0 ? p[1].substring(0, q) : p[1];
        if (q >= 0) r.query = p[1].substring(q + 1);
        String h;
        while ((h = line(in)) != null && !h.isEmpty()) {
            int i = h.indexOf(':');
            if (i > 0) r.headers.put(h.substring(0, i).trim().toLowerCase(Locale.US), h.substring(i + 1).trim());
        }
        int len = 0;
        try { len = Integer.parseInt(r.headers.getOrDefault("content-length", "0")); } catch (NumberFormatException ignored) { }
        if (len > 0) {
            r.body = new byte[len];
            int off = 0;
            while (off < len) {
                int n = in.read(r.body, off, len - off);
                if (n < 0) throw new IOException("body cut short");
                off += n;
            }
        }
        return r;
    }

    private static String param(String query, String name) {
        for (String kv : query.split("&")) {
            int i = kv.indexOf('=');
            if (i > 0 && kv.substring(0, i).equals(name)) return kv.substring(i + 1);
        }
        return null;
    }

    private void route(Req r, OutputStream out) throws Exception {
        if (r.path.startsWith("/octoprint/") || r.path.equals("/octoprint")) { proxy(r, out); return; }
        if (r.method.equals("OPTIONS")) { send(out, 204, "text/plain", new byte[0], null); return; }
        switch (r.path) {
            case "/__sync/state":
                if (r.method.equals("POST")) { postState(r, out); return; }
                synchronized (lock) {
                    json(out, 200, new JSONObject().put("version", state.getLong("version")).put("data", state.getJSONObject("data")));
                }
                return;
            case "/__sync/wait": {
                long since = 0;
                try { since = Long.parseLong(param(r.query, "since")); } catch (Exception ignored) { }
                long deadline = System.currentTimeMillis() + 25000;
                JSONObject res;
                synchronized (lock) {
                    long left;
                    while (running && state.getLong("version") <= since && (left = deadline - System.currentTimeMillis()) > 0) lock.wait(left);
                    res = changesSince(since);
                }
                json(out, 200, res);
                return;
            }
            case "/__sync/printer":
                synchronized (printer) { json(out, 200, new JSONObject(printer.toString())); }
                return;
            case "/__sync/info":
                json(out, 200, new JSONObject().put("lan", "").put("builtIn", true));
                return;
            default:
                serveAsset(r, out);
        }
    }

    private void postState(Req r, OutputStream out) throws Exception {
        JSONObject body;
        try { body = new JSONObject(new String(r.body, StandardCharsets.UTF_8)); }
        catch (Exception e) { json(out, 400, new JSONObject().put("error", "bad json")); return; }
        String client = body.optString("client", "");
        JSONObject incoming = body.optJSONObject("data");
        synchronized (lock) {
            JSONObject d = state.getJSONObject("data"), kv = state.getJSONObject("keyVersion"), kc = state.getJSONObject("keyClient");
            boolean changed = false;
            if (incoming != null) {
                for (Iterator<String> it = incoming.keys(); it.hasNext(); ) {
                    String k = it.next();
                    Object v = incoming.get(k);
                    Object old = d.opt(k);
                    if (v == JSONObject.NULL ? old == null : (old != null && String.valueOf(old).equals(String.valueOf(v)))) continue;
                    if (v == JSONObject.NULL) d.remove(k); else d.put(k, String.valueOf(v));
                    long ver = state.getLong("version") + 1;
                    state.put("version", ver);
                    kv.put(k, ver);
                    kc.put(k, client);
                    changed = true;
                }
            }
            if (changed) { saveState(); lock.notifyAll(); }
            json(out, 200, new JSONObject().put("version", state.getLong("version")));
        }
    }

    private void serveAsset(Req r, OutputStream out) throws IOException {
        String p = r.path.equals("/") ? "/index.html" : r.path;
        if (p.contains("..")) { send(out, 404, "text/plain", "not found".getBytes(), null); return; }
        byte[] data;
        try (InputStream in = ctx.getAssets().open("www" + p)) {
            data = readAll(in);
        } catch (IOException e) {
            send(out, 404, "text/plain", "not found".getBytes(), null);
            return;
        }
        send(out, 200, mime(p), data, null);
    }

    private static String mime(String p) {
        String l = p.toLowerCase(Locale.US);
        if (l.endsWith(".html")) return "text/html; charset=utf-8";
        if (l.endsWith(".json")) return "application/json";
        if (l.endsWith(".js")) return "application/javascript";
        if (l.endsWith(".css")) return "text/css";
        if (l.endsWith(".png")) return "image/png";
        if (l.endsWith(".jpg") || l.endsWith(".jpeg")) return "image/jpeg";
        if (l.endsWith(".svg")) return "image/svg+xml";
        if (l.endsWith(".otf")) return "font/otf";
        return "application/octet-stream";
    }

    private static void json(OutputStream out, int code, JSONObject o) throws IOException {
        send(out, code, "application/json", o.toString().getBytes(StandardCharsets.UTF_8), null);
    }

    private static void send(OutputStream out, int code, String type, byte[] body, Map<String, List<String>> extra) throws IOException {
        StringBuilder h = new StringBuilder("HTTP/1.1 ").append(code).append(' ').append(reason(code)).append("\r\n");
        boolean typed = false;
        if (extra != null) {
            for (Map.Entry<String, List<String>> e : extra.entrySet()) {
                if (e.getKey() == null) continue;
                String k = e.getKey().toLowerCase(Locale.US);
                if (HOP.contains(k) || k.equals("content-encoding") || k.startsWith("access-control-")) continue;
                if (k.equals("content-type")) typed = true;
                for (String v : e.getValue()) h.append(e.getKey()).append(": ").append(v).append("\r\n");
            }
        }
        if (!typed && type != null) h.append("Content-Type: ").append(type).append("\r\n");
        h.append("Content-Length: ").append(body.length).append("\r\n")
         .append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
    }

    private static String reason(int code) {
        switch (code) {
            case 200: return "OK";
            case 204: return "No Content";
            case 400: return "Bad Request";
            case 404: return "Not Found";
            case 502: return "Bad Gateway";
            default: return "Status";
        }
    }

    private static final java.util.Set<String> HOP = new java.util.HashSet<>(java.util.Arrays.asList(
            "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
            "transfer-encoding", "upgrade", "host", "content-length", "origin", "referer", "accept-encoding"));

    // ---------------------------------------------------------------- OctoPrint
    private String octoprintBase() {
        String raw = dataString("octoprint_url");
        if (raw == null || raw.trim().isEmpty()) return null;
        raw = raw.trim();
        if (!raw.contains("://")) raw = "http://" + raw;
        try {
            URI u = new URI(raw);
            if (u.getHost() == null) return null;
            return u.getScheme() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "");
        } catch (Exception e) {
            return null;
        }
    }

    private static final class Resp { int code; Map<String, List<String>> headers; byte[] body; }

    private Resp octoprint(String method, String pathAndQuery, Map<String, String> headers, byte[] body, int timeoutMs) throws IOException {
        String base = octoprintBase();
        if (base == null) throw new IOException("OctoPrint address is not set");
        HttpURLConnection c = (HttpURLConnection) new URL(base + pathAndQuery).openConnection();
        try {
            c.setConnectTimeout(8000);
            c.setReadTimeout(timeoutMs);
            c.setInstanceFollowRedirects(false);
            c.setRequestMethod(method);
            if (headers != null) for (Map.Entry<String, String> e : headers.entrySet()) c.setRequestProperty(e.getKey(), e.getValue());
            if (body != null && body.length > 0) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream os = c.getOutputStream()) { os.write(body); }
            }
            Resp r = new Resp();
            r.code = c.getResponseCode();
            r.headers = c.getHeaderFields();
            InputStream is = r.code >= 400 ? c.getErrorStream() : c.getInputStream();
            r.body = is == null ? new byte[0] : readAll(is);
            return r;
        } finally {
            c.disconnect();
        }
    }

    private void proxy(Req r, OutputStream out) throws Exception {
        if (r.method.equals("OPTIONS")) { send(out, 204, "text/plain", new byte[0], null); return; }
        String path = r.path.substring("/octoprint".length());
        if (path.isEmpty()) path = "/";
        if (!r.query.isEmpty()) path += "?" + r.query;
        Map<String, String> h = new LinkedHashMap<>();
        for (Map.Entry<String, String> e : r.headers.entrySet()) if (!HOP.contains(e.getKey())) h.put(e.getKey(), e.getValue());
        String method = r.method.equals("PATCH") ? "POST" : r.method;   // HttpURLConnection has no PATCH
        if (r.method.equals("PATCH")) h.put("X-HTTP-Method-Override", "PATCH");
        try {
            Resp res = octoprint(method, path, h, r.body, r.body.length > 100000 ? 120000 : 30000);
            send(out, res.code, "application/octet-stream", res.body, res.headers);
        } catch (IOException e) {
            json(out, 502, new JSONObject().put("error", "cannot reach OctoPrint: " + e.getMessage()));
        }
    }

    private void watchPrinter() {
        while (running) {
            try { Thread.sleep(WATCH_MS); } catch (InterruptedException e) { return; }
            if (!running) return;
            boolean enabled = !"0".equals(dataString("plotter_keep_printer_connected"));
            String key = dataString("octoprint_apikey");
            try {
                synchronized (printer) { printer.put("enabled", enabled); }
                if (!enabled || key == null || key.trim().isEmpty() || octoprintBase() == null) continue;
                Map<String, String> h = new LinkedHashMap<>();
                h.put("X-Api-Key", key.trim());
                Resp res = octoprint("GET", "/api/connection", h, null, 8000);
                long now = System.currentTimeMillis() / 1000;
                if (res.code != 200) {
                    synchronized (printer) {
                        printer.put("state", JSONObject.NULL).put("lastCheck", now).put("error",
                                "OctoPrint answered HTTP " + res.code + (res.code == 401 || res.code == 403 ? " (API key rejected)" : ""));
                    }
                    continue;
                }
                JSONObject info = new JSONObject(new String(res.body, StandardCharsets.UTF_8));
                String current = info.optJSONObject("current") == null ? null : info.getJSONObject("current").optString("state", null);
                JSONArray ports = info.optJSONObject("options") == null ? null : info.getJSONObject("options").optJSONArray("ports");
                long lastActionAt;
                synchronized (printer) {
                    printer.put("state", current == null ? JSONObject.NULL : current).put("error", JSONObject.NULL).put("lastCheck", now);
                    lastActionAt = printer.optLong("lastActionAt", 0);
                }
                boolean closed = "Closed".equals(current) || "Offline".equals(current) || "Offline after error".equals(current);
                // only a closed / offline connection is ever touched, and not more than once a minute
                if (closed && ports != null && ports.length() > 0 && now - lastActionAt > 60) {
                    h.put("Content-Type", "application/json");
                    byte[] payload = "{\"command\":\"connect\",\"save\":true,\"autoconnect\":true}".getBytes(StandardCharsets.UTF_8);
                    Resp c = octoprint("POST", "/api/connection", h, payload, 15000);
                    synchronized (printer) { printer.put("lastAction", "reconnect requested (HTTP " + c.code + ")").put("lastActionAt", now); }
                }
            } catch (Exception e) {
                try {
                    synchronized (printer) {
                        printer.put("state", JSONObject.NULL).put("error", "cannot reach OctoPrint: " + e.getMessage())
                               .put("lastCheck", System.currentTimeMillis() / 1000);
                    }
                } catch (Exception ignored) { }
            }
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        return b.toByteArray();
    }
}
