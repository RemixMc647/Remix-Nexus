package com.remixmc647.remixnexus;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.localbroadcastmanager.content.LocalBroadcastManager;

/** Lock-screen "incoming call" screen. Accept opens the app and answers; Decline hangs up. */
public class IncomingCallActivity extends Activity {

    private String callId, callerName, callerUserId, callType;

    private final BroadcastReceiver endedReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            if (callId != null && callId.equals(i.getStringExtra("callId"))) finish();
        }
    };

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
        if (callerName == null) callerName = "Someone";

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#0b1020"));
        root.setPadding(48, 48, 48, 48);

        TextView label = new TextView(this);
        label.setText("video".equals(callType) ? "Incoming video call" : "Incoming voice call");
        label.setTextColor(Color.parseColor("#9fb4ff"));
        label.setTextSize(16);
        label.setGravity(Gravity.CENTER);

        TextView name = new TextView(this);
        name.setText(callerName);
        name.setTextColor(Color.WHITE);
        name.setTextSize(32);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setGravity(Gravity.CENTER);
        name.setPadding(0, 24, 0, 96);

        Button accept = new Button(this);
        accept.setText("Accept");
        accept.setTextColor(Color.WHITE);
        accept.setBackgroundColor(Color.parseColor("#1fa855"));
        accept.setOnClickListener(v -> accept());

        Button decline = new Button(this);
        decline.setText("Decline");
        decline.setTextColor(Color.WHITE);
        decline.setBackgroundColor(Color.parseColor("#d93636"));
        decline.setOnClickListener(v -> decline());

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 180);
        lp.setMargins(0, 24, 0, 24);

        root.addView(label);
        root.addView(name);
        root.addView(accept, lp);
        root.addView(decline, lp);
        setContentView(root);

        LocalBroadcastManager.getInstance(this).registerReceiver(
                endedReceiver, new IntentFilter("com.remixmc647.remixnexus.CALL_ENDED"));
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
