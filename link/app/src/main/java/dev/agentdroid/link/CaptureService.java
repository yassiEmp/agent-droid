package dev.agentdroid.link;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.IBinder;

/** Holds the capture session. Android requires a visible notification while
 *  an app can capture audio; stopping it (or the "Stop" chip) ends capture. */
public class CaptureService extends Service {
  @Override public IBinder onBind(Intent i) { return null; }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    NotificationManager nm = getSystemService(NotificationManager.class);
    nm.createNotificationChannel(new NotificationChannel("capture", "Audio capture", NotificationManager.IMPORTANCE_LOW));
    Notification n = new Notification.Builder(this, "capture")
        .setContentTitle("agent-droid is listening to app audio")
        .setContentText("Used to understand videos. Volume is not changed.")
        .setSmallIcon(R.drawable.ic_link).setOngoing(true).build();
    if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
    else startForeground(7, n);
    try {
      MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
      MediaProjection p = m.getMediaProjection(intent.getIntExtra("code", 0), intent.getParcelableExtra("data"));
      p.registerCallback(new MediaProjection.Callback() {
        @Override public void onStop() { AudioCapture.projection = null; stopSelf(); }
      }, null);
      AudioCapture.projection = p;
    } catch (Throwable t) {
      AudioCapture.lastError = "capture start failed: " + t.getMessage();
      stopSelf();
    }
    return START_NOT_STICKY;
  }

  @Override public void onDestroy() {
    MediaProjection p = AudioCapture.projection;
    AudioCapture.projection = null;
    if (p != null) try { p.stop(); } catch (Throwable ignored) {}
    super.onDestroy();
  }
}
