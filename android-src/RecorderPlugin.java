package com.emlikebot.cike;

import android.Manifest;
import android.content.Intent;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileInputStream;
import java.util.Arrays;

/** 给网页用的后台录音接口：start / stop / status / list / read / remove */
@CapacitorPlugin(
    name = "BgRecorder",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone"),
        @Permission(strings = { "android.permission.POST_NOTIFICATIONS" }, alias = "notifications")
    }
)
public class RecorderPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAliases(new String[] { "microphone", "notifications" }, call, "afterPermission");
            return;
        }
        doStart(call);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("没有麦克风权限", "denied");
            return;
        }
        doStart(call);
    }

    private void doStart(PluginCall call) {
        Intent i = new Intent(getContext(), RecorderService.class);
        i.setAction("start");
        i.putExtra("segSec", call.getInt("segSec", 600));
        try {
            ContextCompat.startForegroundService(getContext(), i);
        } catch (Exception e) {
            call.reject("无法开始录音：" + e.getMessage(), "error");
            return;
        }
        // 等服务真正开始录（最多 1.5 秒）
        new Thread(() -> {
            for (int k = 0; k < 30 && !RecorderService.running && RecorderService.lastError.isEmpty(); k++) {
                try { Thread.sleep(50); } catch (InterruptedException ignored) {}
            }
            if (!RecorderService.running && !RecorderService.lastError.isEmpty()) call.reject(RecorderService.lastError, "error");
            else call.resolve(state());
        }).start();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (RecorderService.running) {
            Intent i = new Intent(getContext(), RecorderService.class);
            i.setAction("stop");
            try { getContext().startService(i); } catch (Exception ignored) {}
        }
        new Thread(() -> {
            for (int k = 0; k < 40 && RecorderService.running; k++) {
                try { Thread.sleep(50); } catch (InterruptedException ignored) {}
            }
            call.resolve(state());
        }).start();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = state();
        r.put("level", RecorderService.level());
        call.resolve(r);
    }

    /** 已录完的分段（包括 App 被杀掉时留下的 .part） */
    @PluginMethod
    public void list(PluginCall call) {
        File[] files = RecorderService.dir(getContext()).listFiles();
        JSArray arr = new JSArray();
        if (files != null) {
            Arrays.sort(files);
            String cur = RecorderService.running ? RecorderService.currentPart() : null;
            for (File f : files) {
                String n = f.getName();
                long start, end;
                try {
                    if (n.endsWith(".aac")) {
                        String[] p = n.substring(0, n.length() - 4).split("_");
                        start = Long.parseLong(p[0]);
                        end = Long.parseLong(p[1]);
                    } else if (n.endsWith(".part") && !n.equals(cur)) {
                        start = Long.parseLong(n.substring(0, n.length() - 5));
                        end = f.lastModified();
                    } else continue;
                } catch (Exception e) { continue; }
                JSObject o = new JSObject();
                o.put("name", n);
                o.put("start", start);
                o.put("end", end);
                o.put("size", f.length());
                arr.put(o);
            }
        }
        JSObject r = new JSObject();
        r.put("files", arr);
        call.resolve(r);
    }

    @PluginMethod
    public void read(PluginCall call) {
        File f = file(call);
        if (f == null) { call.reject("文件不存在"); return; }
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[(int) f.length()];
            int off = 0, n;
            while (off < buf.length && (n = in.read(buf, off, buf.length - off)) > 0) off += n;
            JSObject r = new JSObject();
            r.put("data", Base64.encodeToString(buf, 0, off, Base64.NO_WRAP));
            call.resolve(r);
        } catch (Exception e) {
            call.reject("读取失败：" + e.getMessage());
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        File f = file(call);
        if (f != null) f.delete();
        call.resolve();
    }

    private File file(PluginCall call) {
        String n = call.getString("name", "");
        if (n == null || n.contains("/") || n.contains("..")) return null;
        File f = new File(RecorderService.dir(getContext()), n);
        return f.exists() ? f : null;
    }

    private JSObject state() {
        JSObject r = new JSObject();
        r.put("recording", RecorderService.running);
        r.put("sessionStart", RecorderService.sessionStart);
        r.put("segStart", RecorderService.segStart);
        r.put("error", RecorderService.lastError);
        return r;
    }
}
