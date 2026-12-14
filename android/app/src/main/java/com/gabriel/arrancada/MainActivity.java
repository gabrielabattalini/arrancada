package com.gabriel.arrancada;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Looper;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.util.Base64;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.InputStream;
import java.io.OutputStream;
import java.util.Locale;

/**
 * Casca nativa do Arrancada. A tela é a mesma do site (index.html + motor.js),
 * mas o GPS e o acelerômetro vêm direto do Android:
 *  - GPS pedido no máximo de leituras que o chip aguenta (minTime 0), com o
 *    relógio do próprio fix (elapsedRealtimeNanos), sem atraso do navegador;
 *  - acelerômetro na taxa máxima, com filtro contra vibração do motor, para
 *    marcar o instante exato da largada no mesmo relógio do GPS.
 */
public class MainActivity extends Activity implements LocationListener, SensorEventListener {
    private static final String BASE = "https://app.arrancada/";
    private WebView web;
    private LocationManager lm;
    private SensorManager sm;
    private TextToSpeech tts;
    private boolean ligado = false;
    private volatile boolean pronto = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(0xFF0B0D10);
        getWindow().setNavigationBarColor(0xFF0B0D10);
        web = new WebView(this);
        web.setBackgroundColor(0xFF0B0D10);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Ponte(), "Nativo");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                String u = r.getUrl().toString();
                if (!u.startsWith(BASE)) return null;
                String nome = u.substring(BASE.length()).split("[?#]")[0];
                if (nome.isEmpty()) nome = "index.html";
                try {
                    InputStream in = getAssets().open("www/" + nome);
                    String tipo = nome.endsWith(".js") ? "text/javascript" : nome.endsWith(".svg") ? "image/svg+xml" : "text/html";
                    return new WebResourceResponse(tipo, "utf-8", in);
                } catch (Exception e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                }
            }
        });
        setContentView(web);
        tts = new TextToSpeech(this, st -> { if (st == TextToSpeech.SUCCESS) tts.setLanguage(new Locale("pt", "BR")); });
        lm = (LocationManager) getSystemService(LOCATION_SERVICE);
        sm = (SensorManager) getSystemService(SENSOR_SERVICE);
        web.loadUrl(BASE + "index.html");
    }

    private void js(String codigo) { web.post(() -> web.evaluateJavascript(codigo, null)); }

    // ---------- ponte chamada pelo JavaScript ----------
    class Ponte {
        @JavascriptInterface public boolean ativo() { return true; }

        @JavascriptInterface public void ligar() {
            runOnUiThread(() -> {
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, 1);
                } else comecar();
            });
        }

        @JavascriptInterface public void estado(String e) {
            boolean novo = "pronto".equals(e);
            if (novo && !pronto) { gx = Float.NaN; seguidas = 0; }
            pronto = novo;
        }

        @JavascriptInterface public void falar(String txt) {
            if (tts != null) tts.speak(txt, TextToSpeech.QUEUE_ADD, null, "f" + System.nanoTime());
        }

        @JavascriptInterface public void compartilhar(String base64Png, String nome) {
            try {
                byte[] png = Base64.decode(base64Png, Base64.DEFAULT);
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Images.Media.DISPLAY_NAME, nome);
                cv.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
                cv.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Arrancada");
                Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
                try (OutputStream out = getContentResolver().openOutputStream(uri)) { out.write(png); }
                Intent i = new Intent(Intent.ACTION_SEND).setType("image/png")
                        .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(Intent.createChooser(i, "Enviar resultado")));
            } catch (Exception e) {
                js("alert('Não consegui salvar a imagem: " + e.getMessage().replace("'", "") + "')");
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] p, int[] r) {
        if (r.length > 0 && r[0] == PackageManager.PERMISSION_GRANTED) comecar();
        else js("window.__erroGps && window.__erroGps('Permissão de localização negada')");
    }

    @SuppressWarnings("MissingPermission")
    private void comecar() {
        if (ligado) return;
        ligado = true;
        if (!lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
            js("window.__erroGps && window.__erroGps('Ligue a Localização do celular')");
        }
        // minTime 0 e minDistance 0: o chip manda tudo o que consegue (1, 5 ou 10 por segundo)
        lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 0L, 0f, this, Looper.getMainLooper());
        Sensor acc = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (acc != null) {
            sm.registerListener(this, acc, SensorManager.SENSOR_DELAY_FASTEST);
            js("window.__acel && window.__acel(true)");
        } else js("window.__acel && window.__acel(false)");
    }

    // ---------- GPS ----------
    @Override
    public void onLocationChanged(Location l) {
        double t = l.getElapsedRealtimeNanos() / 1e9;
        String v = l.hasSpeed() ? String.valueOf(l.getSpeed() * 3.6) : "null";
        String alt = l.hasAltitude() ? String.valueOf(l.getAltitude()) : "null";
        String prec = l.hasAccuracy() ? String.valueOf(l.getAccuracy()) : "99";
        js("window.__gps(" + t + "," + v + "," + l.getLatitude() + "," + l.getLongitude() + "," + alt + "," + prec + ")");
    }
    @Override public void onProviderEnabled(String p) {}
    @Override public void onProviderDisabled(String p) { js("window.__erroGps && window.__erroGps('Localização desligada')"); }
    @Override public void onStatusChanged(String p, int s, Bundle e) {}

    // ---------- acelerômetro: largada ----------
    // Filtro passa-baixa (~8 Hz) tira a vibração do motor; a gravidade é aprendida
    // devagar enquanto parado. Largada = desvio > 1,5 m/s² por 60 ms seguidos;
    // o instante marcado é o 1º ponto dessa sequência que passou de 0,6 m/s².
    private float fx, fy, fz, gx = Float.NaN, gy, gz;
    private long tAnt = 0, tInicio = 0;
    private int seguidas = 0;
    private boolean disparou = false;

    @Override
    public void onSensorChanged(SensorEvent e) {
        long ts = e.timestamp;
        float x = e.values[0], y = e.values[1], z = e.values[2];
        if (!pronto) { tAnt = ts; gx = Float.NaN; return; }
        if (Float.isNaN(gx)) { fx = gx = x; fy = gy = y; fz = gz = z; tAnt = ts; disparou = false; tInicio = 0; return; }
        float dt = Math.max(1e-4f, (ts - tAnt) / 1e9f);
        tAnt = ts;
        float a = dt / (0.02f + dt); // constante de tempo 20 ms
        fx += a * (x - fx); fy += a * (y - fy); fz += a * (z - fz);
        float d = (float) Math.sqrt((fx - gx) * (fx - gx) + (fy - gy) * (fy - gy) + (fz - gz) * (fz - gz));
        if (d < 0.6f) {
            float g = dt / (2f + dt); // gravidade: média de ~2 s
            gx += g * (fx - gx); gy += g * (fy - gy); gz += g * (fz - gz);
            tInicio = 0; seguidas = 0; disparou = false;
            return;
        }
        if (tInicio == 0) tInicio = ts;
        if (d > 1.5f) {
            if (seguidas == 0) seguidas = 1;
            if (!disparou && ts - tInicio >= 60_000_000L) {
                disparou = true;
                js("window.__largada && window.__largada(" + (tInicio / 1e9) + ")");
            }
        }
    }
    @Override public void onAccuracyChanged(Sensor s, int a) {}

    @Override
    protected void onDestroy() {
        if (lm != null) lm.removeUpdates(this);
        if (sm != null) sm.unregisterListener(this);
        if (tts != null) tts.shutdown();
        super.onDestroy();
    }
}
