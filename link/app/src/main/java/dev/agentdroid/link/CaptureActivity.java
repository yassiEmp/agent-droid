package dev.agentdroid.link;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;

/** Invisible: asks for the mic permission (Android requires it for playback
 *  capture) and the capture consent, then hands the result to CaptureService. */
public class CaptureActivity extends Activity {
  private static final int REQ_MIC = 1, REQ_CAPTURE = 2;

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, REQ_MIC);
    } else askCapture();
  }

  private void askCapture() {
    MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
    startActivityForResult(m.createScreenCaptureIntent(), REQ_CAPTURE);
  }

  @Override public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
    if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) askCapture();
    else { AudioCapture.lastError = "microphone permission refused (Android needs it to capture app audio)"; finish(); }
  }

  @Override protected void onActivityResult(int code, int result, Intent data) {
    if (code == REQ_CAPTURE) {
      if (result == RESULT_OK && data != null) {
        Intent s = new Intent(this, CaptureService.class).putExtra("code", result).putExtra("data", data);
        startForegroundService(s);
      } else AudioCapture.lastError = "audio capture refused";
    }
    finish();
    overridePendingTransition(0, 0);
  }
}
