package dev.agentdroid.link;

import android.Manifest;
import android.accessibilityservice.AccessibilityService;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.util.Base64;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.List;

/**
 * What the phone is playing, captured inside Android (AudioPlaybackCapture):
 * the app's own audio stream, not the microphone, so it works at any volume,
 * muted included, and never changes the volume.
 *
 * Android asks once per session ("Start recording or casting?"): the
 * accessibility service answers that prompt itself, so no one has to tap.
 * Apps can opt out of capture; Instagram, X and TikTok allow it for media.
 */
final class AudioCapture {
  static volatile MediaProjection projection;
  static volatile String lastError;
  private static final int RATE = 16000;

  static JSONObject status() throws Exception {
    JSONObject o = new JSONObject();
    o.put("supported", Build.VERSION.SDK_INT >= 29);
    o.put("projection", projection != null);
    o.put("micPermission", LinkService.instance != null
        && LinkService.instance.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED);
    o.put("lastError", lastError == null ? JSONObject.NULL : lastError);
    return o;
  }

  /** Make sure capture is allowed: ask, and answer Android's prompts ourselves. */
  private static void ensure(LinkService svc) throws Exception {
    if (Build.VERSION.SDK_INT < 29) throw new IllegalStateException("audio capture needs Android 10+");
    if (projection != null && svc.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return;
    lastError = null;
    Intent i = new Intent(svc, CaptureActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
    svc.startActivity(i);
    long until = System.currentTimeMillis() + 15000;
    while (System.currentTimeMillis() < until) {
      if (projection != null) { Thread.sleep(300); return; }
      if (lastError != null) throw new IllegalStateException(lastError);
      // The permission prompt, then the "Start recording or casting?" prompt.
      clickAny(svc, "While using the app", "Allow", "Only this time", "Autoriser", "Lorsque l'appli est en cours d'utilisation",
          "Start now", "Démarrer maintenant", "Commencer maintenant", "Start");
      Thread.sleep(400);
    }
    throw new IllegalStateException("audio capture was not allowed in time (Android's prompt did not get an answer)");
  }

  private static boolean clickAny(AccessibilityService svc, String... labels) {
    List<AccessibilityWindowInfo> windows = svc.getWindows();
    for (AccessibilityWindowInfo w : windows) {
      AccessibilityNodeInfo root = w.getRoot();
      if (root == null) continue;
      CharSequence pkg = root.getPackageName();
      String p = pkg == null ? "" : pkg.toString();
      // Only Android's own dialogs: never click "Allow" inside another app.
      if (!(p.equals("com.android.systemui") || p.contains("permissioncontroller") || p.equals("android") || p.equals(svc.getPackageName()))) continue;
      for (String l : labels) {
        for (AccessibilityNodeInfo n : root.findAccessibilityNodeInfosByText(l)) {
          CharSequence t = n.getText();
          if (t == null || !t.toString().trim().equalsIgnoreCase(l)) continue;
          AccessibilityNodeInfo c = n;
          while (c != null && !c.isClickable()) c = c.getParent();
          if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true;
        }
      }
    }
    return false;
  }

  static JSONObject record(LinkService svc, int ms) throws Exception {
    ensure(svc);
    ms = Math.max(500, Math.min(ms, 30000));
    AudioPlaybackCaptureConfiguration cfg = new AudioPlaybackCaptureConfiguration.Builder(projection)
        .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
        .addMatchingUsage(AudioAttributes.USAGE_GAME)
        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
        .build();
    AudioFormat fmt = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build();
    int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
    AudioRecord rec = new AudioRecord.Builder().setAudioFormat(fmt).setBufferSizeInBytes(Math.max(min * 4, RATE))
        .setAudioPlaybackCaptureConfig(cfg).build();
    ByteArrayOutputStream pcm = new ByteArrayOutputStream(RATE * 2 * ms / 1000 + 1024);
    byte[] buf = new byte[Math.max(min, 3200)];
    long t0 = System.currentTimeMillis();
    int peak = 0;
    try {
      rec.startRecording();
      long want = (long) RATE * 2 * ms / 1000;
      while (pcm.size() < want && System.currentTimeMillis() - t0 < ms + 2000) {
        int n = rec.read(buf, 0, buf.length);
        if (n < 0) throw new IllegalStateException("AudioRecord read error " + n);
        for (int i = 0; i + 1 < n; i += 2) {
          int v = Math.abs((short) ((buf[i] & 0xff) | (buf[i + 1] << 8)));
          if (v > peak) peak = v;
        }
        pcm.write(buf, 0, n);
      }
    } finally {
      try { rec.stop(); } catch (Throwable ignored) {}
      rec.release();
    }
    byte[] data = pcm.toByteArray();
    JSONObject o = new JSONObject();
    o.put("rate", RATE);
    o.put("ms", data.length * 1000L / (RATE * 2));
    o.put("peak", peak); // 0 = silence (nothing playing, or the app opted out)
    o.put("wav", Base64.encodeToString(wav(data), Base64.NO_WRAP));
    return o;
  }

  private static byte[] wav(byte[] pcm) {
    ByteArrayOutputStream o = new ByteArrayOutputStream(pcm.length + 44);
    int byteRate = RATE * 2;
    writeStr(o, "RIFF"); writeInt(o, 36 + pcm.length); writeStr(o, "WAVE");
    writeStr(o, "fmt "); writeInt(o, 16); writeShort(o, 1); writeShort(o, 1);
    writeInt(o, RATE); writeInt(o, byteRate); writeShort(o, 2); writeShort(o, 16);
    writeStr(o, "data"); writeInt(o, pcm.length);
    o.write(pcm, 0, pcm.length);
    return o.toByteArray();
  }
  private static void writeStr(ByteArrayOutputStream o, String s) { for (char c : s.toCharArray()) o.write(c); }
  private static void writeInt(ByteArrayOutputStream o, int v) { o.write(v); o.write(v >> 8); o.write(v >> 16); o.write(v >> 24); }
  private static void writeShort(ByteArrayOutputStream o, int v) { o.write(v); o.write(v >> 8); }
}
