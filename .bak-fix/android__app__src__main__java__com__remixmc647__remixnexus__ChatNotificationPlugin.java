package com.remixmc647.remixnexus;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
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

    @PluginMethod
    public void stop(PluginCall call) {
        Intent intent = new Intent(getContext(), ChatForegroundService.class);
        getContext().stopService(intent);

        JSObject result = new JSObject();
        result.put("stopped", true);
        call.resolve(result);
    }
}
