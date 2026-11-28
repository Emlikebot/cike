package com.emlikebot.cike;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.File;

/**
 * 后台录音服务：前台服务 + 通知栏常驻，切到后台、锁屏都继续录。
 * 录成 AAC（ADTS）分段文件，放在 App 私有目录 rec/ 里：
 *   正在录：<开始毫秒>.part
 *   录完：  <开始毫秒>_<结束毫秒>.aac
 * ADTS 格式边录边可读，就算 App 被系统杀掉，.part 文件也能正常播放和转录。
 */
public class RecorderService extends Service {
    static final String CHANNEL = "rec";
    static final int NOTIF_ID = 1001;

    static volatile boolean running = false;
    static volatile long sessionStart = 0;
    static volatile long segStart = 0;
    static volatile String lastError = "";
    private static MediaRecorder recorder;
    private static File segFile;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private long segMs = 600_000;
    private final Runnable rotate = new Runnable() {
        @Override public void run() {
            if (!running) return;
            finishSegment();
            startSegment();
            handler.postDelayed(this, segMs);
        }
    };

    static File dir(android.content.Context c) {
        File d = new File(c.getFilesDir(), "rec");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    static synchronized double level() {
        try { return recorder == null ? 0 : Math.min(1.0, recorder.getMaxAmplitude() / 32767.0); } catch (Exception e) { return 0; }
    }

    static synchronized String currentPart() { return segFile == null ? null : segFile.getName(); }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? "start" : intent.getAction();
        if ("stop".equals(action)) {
            stopAll();
            return START_NOT_STICKY;
        }
        if (intent != null) segMs = Math.max(60, intent.getIntExtra("segSec", 600)) * 1000L;
        try {
            int type = Build.VERSION.SDK_INT >= 30 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0;
            ServiceCompat.startForeground(this, NOTIF_ID, buildNotification(), type);
        } catch (Exception e) {
            lastError = "无法在后台录音：" + e.getMessage();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            sessionStart = System.currentTimeMillis();
            lastError = "";
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jike:rec");
            wakeLock.acquire(24 * 3600_000L);
            startSegment();
            handler.postDelayed(rotate, segMs);
        }
        return START_NOT_STICKY;
    }

    private Notification buildNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "录音中", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("即刻 正在录音")
            .setContentText("点这里回到 App")
            .setContentIntent(pi)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setWhen(System.currentTimeMillis())
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    private synchronized void startSegment() {
        long t = System.currentTimeMillis();
        File f = new File(dir(this), t + ".part");
        MediaRecorder mr = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(this) : new MediaRecorder();
        try {
            mr.setAudioSource(MediaRecorder.AudioSource.MIC);
            mr.setOutputFormat(MediaRecorder.OutputFormat.AAC_ADTS);
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            mr.setAudioChannels(1);
            mr.setAudioSamplingRate(16000);
            mr.setAudioEncodingBitRate(32000);
            mr.setOutputFile(f.getAbsolutePath());
            mr.prepare();
            mr.start();
            recorder = mr;
            segFile = f;
            segStart = t;
        } catch (Exception e) {
            lastError = "麦克风打开失败：" + e.getMessage();
            try { mr.release(); } catch (Exception ignored) {}
            f.delete();
            recorder = null;
            segFile = null;
        }
    }

    private synchronized void finishSegment() {
        MediaRecorder mr = recorder;
        File f = segFile;
        long start = segStart;
        recorder = null;
        segFile = null;
        if (mr == null || f == null) return;
        boolean ok = true;
        try { mr.stop(); } catch (Exception e) { ok = false; }   // 录得太短时 stop 会报错
        try { mr.release(); } catch (Exception ignored) {}
        if (!ok || f.length() < 1000) { f.delete(); return; }
        File done = new File(f.getParentFile(), start + "_" + System.currentTimeMillis() + ".aac");
        if (!f.renameTo(done)) f.delete();
    }

    private void stopAll() {
        handler.removeCallbacks(rotate);
        finishSegment();
        running = false;
        sessionStart = 0;
        segStart = 0;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (running) {
            handler.removeCallbacks(rotate);
            finishSegment();
            running = false;
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
