package com.remixmc647.remixnexus;

import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins must be registered BEFORE super.onCreate()
        registerPlugin(ChatNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        CallNotifier.ensureChannel(this);
    }

    @Override
    public void onResume() {
        super.onResume();
        askForFullScreenIntentOnce();
    }

    /** Android 14+: lock-screen call screens need the user's OK (asked once). */
    private void askForFullScreenIntentOnce() {
        if (Build.VERSION.SDK_INT < 34) return;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null || nm.canUseFullScreenIntent()) return;
            SharedPreferences p = getSharedPreferences("remix_native", Context.MODE_PRIVATE);
            if (p.getBoolean("asked_fullscreen", false)) return;
            p.edit().putBoolean("asked_fullscreen", true).apply();
            Intent s = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    Uri.parse("package:" + getPackageName()));
            startActivity(s);
        } catch (Exception ignored) { }
    }
}
