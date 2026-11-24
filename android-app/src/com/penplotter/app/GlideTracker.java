package com.penplotter.app;

import android.content.Context;
import android.graphics.ImageFormat;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Range;
import android.view.Surface;

import java.nio.ByteBuffer;
import java.util.Collections;

/**
 * The back camera as an optical mouse. Each frame is shrunk to a 160 x 120 grey picture and compared with the
 * one before: the shift that makes them line up best (coarse search on a half-size picture, then a fine search
 * with sub-pixel refinement) is how far the surface under the phone slid. The shift is turned from the camera
 * sensor's axes to the screen's (sensor orientation minus display rotation) and reported with a quality figure
 * (0 when the picture is too plain or blurred to track).
 */
class GlideTracker {
    interface Listener { void onShift(float dx, float dy, float quality); }

    private static final int W = 160, H = 120;          // analysis picture
    private static final int CW = W / 2, CH = H / 2;    // coarse level
    private final Context ctx;
    private final Listener listener;
    private HandlerThread thread;
    private Handler handler;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private ImageReader reader;
    private int sensorOrientation = 90;
    private volatile int displayRotation = 0;   // degrees
    private float[] prev, prevCoarse;
    private boolean running;

    GlideTracker(Context ctx, Listener listener) {
        this.ctx = ctx;
        this.listener = listener;
    }

    void setDisplayRotation(int degrees) { displayRotation = degrees; }

    boolean isRunning() { return running; }

    @SuppressWarnings("MissingPermission")
    void start() throws Exception {
        if (running) return;
        CameraManager cm = (CameraManager) ctx.getSystemService(Context.CAMERA_SERVICE);
        String id = null;
        for (String c : cm.getCameraIdList()) {
            Integer facing = cm.getCameraCharacteristics(c).get(CameraCharacteristics.LENS_FACING);
            if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) { id = c; break; }
        }
        if (id == null) throw new IllegalStateException("no back camera");
        Integer so = cm.getCameraCharacteristics(id).get(CameraCharacteristics.SENSOR_ORIENTATION);
        if (so != null) sensorOrientation = so;

        thread = new HandlerThread("glide");
        thread.start();
        handler = new Handler(thread.getLooper());
        reader = ImageReader.newInstance(320, 240, ImageFormat.YUV_420_888, 3);
        reader.setOnImageAvailableListener(r -> {
            Image img = r.acquireLatestImage();
            if (img == null) return;
            try { analyse(img); } finally { img.close(); }
        }, handler);
        prev = null;
        running = true;
        cm.openCamera(id, new CameraDevice.StateCallback() {
            @Override public void onOpened(CameraDevice d) {
                camera = d;
                try {
                    final CaptureRequest.Builder rb = d.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                    rb.addTarget(reader.getSurface());
                    rb.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
                    rb.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, new Range<>(30, 30));
                    d.createCaptureSession(Collections.singletonList((Surface) reader.getSurface()), new CameraCaptureSession.StateCallback() {
                        @Override public void onConfigured(CameraCaptureSession s) {
                            session = s;
                            try { s.setRepeatingRequest(rb.build(), null, handler); } catch (Exception e) { stop(); }
                        }
                        @Override public void onConfigureFailed(CameraCaptureSession s) { stop(); }
                    }, handler);
                } catch (Exception e) { stop(); }
            }
            @Override public void onDisconnected(CameraDevice d) { d.close(); camera = null; running = false; }
            @Override public void onError(CameraDevice d, int error) { d.close(); camera = null; running = false; }
        }, handler);
    }

    void stop() {
        running = false;
        try { if (session != null) session.close(); } catch (Exception ignored) { }
        try { if (camera != null) camera.close(); } catch (Exception ignored) { }
        try { if (reader != null) reader.close(); } catch (Exception ignored) { }
        session = null; camera = null; reader = null;
        if (thread != null) { thread.quitSafely(); thread = null; }
        prev = null;
    }

    // ------------------------------------------------------------------ tracking
    private void analyse(Image img) {
        Image.Plane yp = img.getPlanes()[0];
        ByteBuffer buf = yp.getBuffer();
        int rs = yp.getRowStride(), ps = yp.getPixelStride();
        int iw = img.getWidth(), ih = img.getHeight();
        float[] cur = new float[W * H];
        float sum = 0;
        // box-filter the luma down to W x H
        int fx = iw / W, fy = ih / H;
        for (int y = 0; y < H; y++) {
            for (int x = 0; x < W; x++) {
                int acc = 0;
                for (int j = 0; j < fy; j++) {
                    int row = (y * fy + j) * rs;
                    for (int i = 0; i < fx; i++) acc += buf.get(row + (x * fx + i) * ps) & 0xff;
                }
                float v = acc / (float) (fx * fy);
                cur[y * W + x] = v;
                sum += v;
            }
        }
        float mean = sum / (W * H), var = 0;
        for (int i = 0; i < cur.length; i++) { cur[i] -= mean; var += cur[i] * cur[i]; }
        float sd = (float) Math.sqrt(var / cur.length);
        float[] coarse = new float[CW * CH];
        for (int y = 0; y < CH; y++)
            for (int x = 0; x < CW; x++)
                coarse[y * CW + x] = (cur[2 * y * W + 2 * x] + cur[2 * y * W + 2 * x + 1] + cur[(2 * y + 1) * W + 2 * x] + cur[(2 * y + 1) * W + 2 * x + 1]) * 0.25f;

        if (prev == null) { prev = cur; prevCoarse = coarse; return; }

        // coarse: shift of up to 9 px (18 px at full size) in any direction
        int R = 9, m = R;
        double best = Double.MAX_VALUE, second = Double.MAX_VALUE, total = 0;
        int bx = 0, by = 0, n = 0;
        for (int dy = -R; dy <= R; dy++) {
            for (int dx = -R; dx <= R; dx++) {
                double sad = 0;
                for (int y = m; y < CH - m; y++) {
                    int a = y * CW, b = (y + dy) * CW + dx;
                    for (int x = m; x < CW - m; x++) sad += Math.abs(coarse[a + x] - prevCoarse[b + x]);
                }
                total += sad; n++;
                if (sad < best) { second = best; best = sad; bx = dx; by = dy; }
                else if (sad < second) second = sad;
            }
        }
        double avg = total / n;
        // fine: +-2 px around the coarse answer, full size
        int cx = bx * 2, cy = by * 2, F = 2, mf = R * 2 + F;
        double[][] s = new double[2 * F + 1][2 * F + 1];
        double fbest = Double.MAX_VALUE;
        int fbx = cx, fby = cy;
        for (int dy = -F; dy <= F; dy++) {
            for (int dx = -F; dx <= F; dx++) {
                int sx = cx + dx, sy = cy + dy;
                double sad = 0;
                for (int y = mf; y < H - mf; y += 1) {
                    int a = y * W, b = (y + sy) * W + sx;
                    for (int x = mf; x < W - mf; x++) sad += Math.abs(cur[a + x] - prev[b + x]);
                }
                s[dy + F][dx + F] = sad;
                if (sad < fbest) { fbest = sad; fbx = sx; fby = sy; }
            }
        }
        // sub-pixel: parabola through the best and its neighbours
        float subx = 0, suby = 0;
        int ix = fbx - cx + F, iy = fby - cy + F;
        if (ix > 0 && ix < 2 * F) {
            double l = s[iy][ix - 1], c = s[iy][ix], r = s[iy][ix + 1], d = l - 2 * c + r;
            if (d > 0) subx = (float) Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / d));
        }
        if (iy > 0 && iy < 2 * F) {
            double u = s[iy - 1][ix], c = s[iy][ix], dn = s[iy + 1][ix], d = u - 2 * c + dn;
            if (d > 0) suby = (float) Math.max(-0.5, Math.min(0.5, 0.5 * (u - dn) / d));
        }
        // the picture now matches the old one moved by (sx, sy): the surface slid by -(sx, sy)
        float sx = -(fbx + subx), sy = -(fby + suby);

        // quality: enough texture, and a clear best match
        float tex = Math.min(1f, Math.max(0f, (sd - 3f) / 10f));
        float sharp = avg > 0 ? (float) Math.min(1.0, Math.max(0.0, (avg - best) / avg * 2.5)) : 0f;
        boolean edge = Math.abs(bx) == R || Math.abs(by) == R;   // moved further than we search: unreliable
        float q = edge ? 0f : tex * sharp;

        prev = cur; prevCoarse = coarse;

        // sensor axes -> screen axes
        double a = Math.toRadians((sensorOrientation - displayRotation + 360) % 360);
        float c = (float) Math.cos(a), sn = (float) Math.sin(a);
        float ox = sx * c - sy * sn, oy = sx * sn + sy * c;
        listener.onShift(ox, oy, q);
    }
}
