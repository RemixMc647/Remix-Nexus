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
    /** true while the app is on screen */
    public static volatile boolean inForeground = false;
    /** true while a page with the in-app Accept/Decline banner (calls.js) is loaded */
    public static volatile boolean callsUiReady = false;
    /** set when the user tapped "Answer" on the call notification / lock screen */
    public static volatile String pendingAcceptCallId = null;
    public static volatile long pendingAcceptTs = 0;

    private void captureAccept(Intent i) {
        try {
            Uri d = i == null ? null : i.getData();
            if (d == null || !"remixnexus".equals(d.getScheme())) return;
            if (!"1".equals(d.getQueryParameter("accept"))) return;
            String id = d.getQueryParameter("callId");
            if (id == null || id.isEmpty()) return;
            pendingAcceptCallId = id;
            pendingAcceptTs = System.currentTimeMillis();
        } catch (Exception ignored) { }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        captureAccept(intent);
    }

    @Override
    public void onPause() {
        inForeground = false;
        callsUiReady = false;
        super.onPause();
    }
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins must be registered BEFORE super.onCreate()
        registerPlugin(ChatNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        CallNotifier.ensureChannel(this);
        captureAccept(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        inForeground = true;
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
