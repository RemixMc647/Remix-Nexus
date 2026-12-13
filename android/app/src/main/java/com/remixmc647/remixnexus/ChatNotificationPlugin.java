package com.remixmc647.remixnexus;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.media.AudioManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS bridge for ChatForegroundService (see chat-notifications.js).
 *   ChatNotifications.start({ backendUrl, token, userId, rooms })
 *   ChatNotifications.stop()
 */
@CapacitorPlugin(name = "ChatNotifications")
public class ChatNotificationPlugin extends Plugin {

    private static final int NOTIFICATION_PERMISSION_REQUEST_CODE = 9001;

    @PluginMethod
    public void start(PluginCall call) {
        String backendUrl = call.getString("backendUrl");
        String token = call.getString("token");
        String userId = call.getString("userId");

        if (backendUrl == null || token == null) {
            call.reject("backendUrl and token are required");
            return;
        }

        // Android 13+: runtime permission to show any notification
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                        getActivity(),
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        NOTIFICATION_PERMISSION_REQUEST_CODE);
            }
        }

        // Android 14+: full-screen call screens need the user's OK (once)
        askForFullScreenIntentOnce();

        Intent intent = new Intent(getContext(), ChatForegroundService.class);
        intent.putExtra(ChatForegroundService.EXTRA_BACKEND_URL, backendUrl);
        intent.putExtra(ChatForegroundService.EXTRA_TOKEN, token);
        intent.putExtra(ChatForegroundService.EXTRA_USER_ID, userId);
        intent.putExtra(ChatForegroundService.EXTRA_ROOMS, call.getString("rooms", "[]"));

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }

        JSObject result = new JSObject();
        result.put("started", true);
        call.resolve(result);
    }

    private void askForFullScreenIntentOnce() {
        if (Build.VERSION.SDK_INT < 34) return;
        try {
            NotificationManager nm = (NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null || nm.canUseFullScreenIntent()) return;
            SharedPreferences p = getContext().getSharedPreferences("remix_native", Context.MODE_PRIVATE);
            if (p.getBoolean("asked_fullscreen", false)) return;
            p.edit().putBoolean("asked_fullscreen", true).apply();
            Intent s = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    Uri.parse("package:" + getContext().getPackageName()));
            s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(s);
        } catch (Exception ignored) { }
    }

    // ---- in-call helpers (called from call-native.js) ----
    private PowerManager.WakeLock proximityLock;
    private boolean speakerOn = false;
    private boolean callVideo = false;

    @PluginMethod
    public void setCallActive(PluginCall call) {
        Boolean a = call.getBoolean("active", false);
        Boolean v = call.getBoolean("video", false);
        boolean active = a != null && a;
        callVideo = v != null && v;
        Context c = getContext();
        Intent svc = new Intent(c, CallAudioService.class);
        AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
        try {
            if (active) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(svc);
                else c.startService(svc);
                if (am != null) am.setMode(AudioManager.MODE_IN_COMMUNICATION);
                speakerOn = callVideo; // video calls start on the loudspeaker, voice calls on the earpiece
                applyAudioRoute();
            } else {
                c.stopService(svc);
                if (am != null) { am.setSpeakerphoneOn(false); am.setMode(AudioManager.MODE_NORMAL); }
                speakerOn = false;
                releaseProximity();
            }
        } catch (Exception e) {
            call.reject("setCallActive failed: " + e.getMessage());
            return;
        }
        JSObject r = new JSObject();
        r.put("active", active);
        call.resolve(r);
    }

    /** JS asks: did the user tap Answer natively? (returns the callId once, then forgets it) */
    @PluginMethod
    public void getPendingAccept(PluginCall call) {
        JSObject r = new JSObject();
        String id = MainActivity.pendingAcceptCallId;
        if (id != null && System.currentTimeMillis() - MainActivity.pendingAcceptTs < 60000) {
            r.put("callId", id);
        }
        MainActivity.pendingAcceptCallId = null;
        call.resolve(r);
    }

    /** JS tells native whether the in-app Accept/Decline banner is available on the current page */
    @PluginMethod
    public void setCallsUi(PluginCall call) {
        Boolean b = call.getBoolean("ready", false);
        MainActivity.callsUiReady = b != null && b;
        call.resolve();
    }

    @PluginMethod
    public void setSpeaker(PluginCall call) {
        Boolean on = call.getBoolean("on", false);
        speakerOn = on != null && on;
        applyAudioRoute();
        JSObject r = new JSObject();
        r.put("on", speakerOn);
        call.resolve(r);
    }

    private void applyAudioRoute() {
        AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (am != null) am.setSpeakerphoneOn(speakerOn);
        // screen turns off next to your ear (earpiece voice calls only)
        if (!speakerOn && !callVideo) acquireProximity(); else releaseProximity();
    }

    private void acquireProximity() {
        try {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm == null || !pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return;
            if (proximityLock == null) {
                proximityLock = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "remixnexus:proximity");
            }
            if (!proximityLock.isHeld()) proximityLock.acquire(4 * 60 * 60 * 1000L);
        } catch (Exception ignored) { }
    }

    private void releaseProximity() {
        try {
            if (proximityLock != null && proximityLock.isHeld()) proximityLock.release();
        } catch (Exception ignored) { }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Intent intent = new Intent(getContext(), ChatForegroundService.class);
        getContext().stopService(intent);
        try { getContext().stopService(new Intent(getContext(), CallAudioService.class)); } catch (Exception ignored) { }
        getContext().getSharedPreferences("remix_native", Context.MODE_PRIVATE).edit()
                .remove("token").remove("backendUrl").apply(); // logged out: forget credentials

        JSObject result = new JSObject();
        result.put("stopped", true);
        call.resolve(result);
    }
}
