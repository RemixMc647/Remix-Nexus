package com.remixmc647.remixnexus;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.localbroadcastmanager.content.LocalBroadcastManager;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Full-screen, lock-screen incoming call UI (caller photo full screen, like WhatsApp). */
public class IncomingCallActivity extends Activity {

    private String callId, callerName, callerUserId, callType, callerAvatar;
    private ImageView photo;

    private final BroadcastReceiver endedReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            if (callId != null && callId.equals(i.getStringExtra("callId"))) finish();
        }
    };

    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density); }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);

        Intent in = getIntent();
        callId = in.getStringExtra("callId");
        callerName = in.getStringExtra("callerName");
        callerUserId = in.getStringExtra("callerUserId");
        callType = in.getStringExtra("callType");
        callerAvatar = in.getStringExtra("callerAvatar");
        if (callerName == null) callerName = "Someone";

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0b1020"));

        // Full-screen caller photo (if the avatar is an image)
        photo = new ImageView(this);
        photo.setScaleType(ImageView.ScaleType.CENTER_CROP);
        root.addView(photo, new FrameLayout.LayoutParams(-1, -1));

        View dim = new View(this);
        dim.setBackgroundColor(Color.parseColor("#88000000"));
        root.addView(dim, new FrameLayout.LayoutParams(-1, -1));

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);
        col.setPadding(dp(24), dp(96), dp(24), dp(56));

        TextView label = new TextView(this);
        label.setText("video".equals(callType) ? "Remix Nexus video call" : "Remix Nexus voice call");
        label.setTextColor(Color.parseColor("#cfd8ff"));
        label.setTextSize(16);
        label.setGravity(Gravity.CENTER);
        col.addView(label);

        TextView name = new TextView(this);
        name.setText(callerName);
        name.setTextColor(Color.WHITE);
        name.setTextSize(34);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setGravity(Gravity.CENTER);
        name.setPadding(0, dp(12), 0, 0);
        col.addView(name);

        // If avatar is an emoji/text, show it big in the middle
        boolean isUrl = callerAvatar != null && (callerAvatar.startsWith("http") || callerAvatar.startsWith("/"));
        TextView emoji = new TextView(this);
        emoji.setTextSize(120);
        emoji.setGravity(Gravity.CENTER);
        if (!isUrl) emoji.setText(callerAvatar == null || callerAvatar.isEmpty() ? "🎮" : callerAvatar);
        col.addView(emoji, new LinearLayout.LayoutParams(-1, 0, 1f));

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER);

        Button decline = new Button(this);
        decline.setText("Decline");
        decline.setTextColor(Color.WHITE);
        decline.setBackgroundColor(Color.parseColor("#d93636"));
        decline.setOnClickListener(v -> decline());

        Button accept = new Button(this);
        accept.setText("Accept");
        accept.setTextColor(Color.WHITE);
        accept.setBackgroundColor(Color.parseColor("#1fa855"));
        accept.setOnClickListener(v -> accept());

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(64), 1f);
        lp.setMargins(dp(10), 0, dp(10), 0);
        row.addView(decline, lp);
        row.addView(accept, lp);
        col.addView(row, new LinearLayout.LayoutParams(-1, -2));

        root.addView(col, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);

        if (isUrl) loadPhoto(callerAvatar);

        LocalBroadcastManager.getInstance(this).registerReceiver(
                endedReceiver, new IntentFilter("com.remixmc647.remixnexus.CALL_ENDED"));
    }

    private void loadPhoto(String avatar) {
        final String url = avatar.startsWith("/") ? CallNotifier.DEFAULT_BASE_URL + avatar : avatar;
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(6000);
                c.setReadTimeout(8000);
                try (InputStream is = c.getInputStream()) {
                    final Bitmap bmp = BitmapFactory.decodeStream(is);
                    if (bmp != null) runOnUiThread(() -> photo.setImageBitmap(bmp));
                }
            } catch (Exception ignored) { }
        }).start();
    }

    private void cancelNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && callId != null) nm.cancel(callId.hashCode());
    }

    private void accept() {
        cancelNotification();
        startActivity(ChatForegroundService.buildCallIntent(this, callId, callerName, callType, true));
        finish();
    }

    private void decline() {
        cancelNotification();
        Intent i = new Intent(this, ChatForegroundService.class);
        i.setAction(ChatForegroundService.ACTION_DECLINE_CALL);
        i.putExtra(ChatForegroundService.EXTRA_CALL_ID, callId);
        i.putExtra(ChatForegroundService.EXTRA_TO_USER_ID, callerUserId);
        startService(i);
        finish();
    }

    @Override
    protected void onDestroy() {
        LocalBroadcastManager.getInstance(this).unregisterReceiver(endedReceiver);
        super.onDestroy();
    }
}
