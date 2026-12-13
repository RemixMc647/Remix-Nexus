package com.remixmc647.remixnexus;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.localbroadcastmanager.content.LocalBroadcastManager;

/** Builds the WhatsApp-style incoming call notification (used by BOTH the FCM push and the socket service). */
public final class CallNotifier {
    private CallNotifier() {}

    public static final String CHANNEL_ID_CALLS = "incoming_calls_v3";
    /** Used to turn relative avatar paths (/uploads/x.jpg) into full URLs. */
    public static final String DEFAULT_BASE_URL = "https://remix-nexus-tygt.onrender.com";

    public static void ensureChannel(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID_CALLS) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID_CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Rings for incoming voice/video calls");
        ch.setBypassDnd(true);
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[]{0, 800, 600, 800, 600, 800});
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        AudioAttributes aa = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build();
        ch.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), aa);
        nm.createNotificationChannel(ch);
    }

    public static void show(Context c, String callerName, String callId, String callerUserId,
                            String callType, String callerAvatar) {
        if (callId == null || callId.isEmpty()) return;
        // App is open on a page that already shows Accept/Decline: don't show a second one.
        if (MainActivity.inForeground && MainActivity.callsUiReady) return;
        ensureChannel(c);
        int base = callId.hashCode();
        if (callerName == null || callerName.isEmpty()) callerName = "Someone";

        // 1) Lock-screen full screen call UI
        Intent full = new Intent(c, IncomingCallActivity.class);
        full.putExtra("callerName", callerName);
        full.putExtra("callId", callId);
        full.putExtra("callerUserId", callerUserId);
        full.putExtra("callType", callType);
        full.putExtra("callerAvatar", callerAvatar);
        full.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent fullPi = PendingIntent.getActivity(c, base, full,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 2) Tap on the notification -> straight into the app (Accept/Decline shown there)
        PendingIntent tapPi = PendingIntent.getActivity(c, base + 1,
                ChatForegroundService.buildCallIntent(c, callId, callerName, callType, false),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 3) Answer -> into the app AND auto-accept
        PendingIntent answerPi = PendingIntent.getActivity(c, base + 2,
                ChatForegroundService.buildCallIntent(c, callId, callerName, callType, true),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // 4) Decline -> service (no activity launch, so no trampoline block)
        Intent decline = new Intent(c, ChatForegroundService.class);
        decline.setAction(ChatForegroundService.ACTION_DECLINE_CALL);
        decline.putExtra(ChatForegroundService.EXTRA_CALL_ID, callId);
        decline.putExtra(ChatForegroundService.EXTRA_TO_USER_ID, callerUserId);
        PendingIntent declinePi = PendingIntent.getService(c, base + 3, decline,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String text = "video".equals(callType) ? "Incoming video call" : "Incoming voice call";

        NotificationCompat.Builder b = new NotificationCompat.Builder(c, CHANNEL_ID_CALLS)
                .setSmallIcon(c.getApplicationInfo().icon)
                .setContentTitle(callerName)
                .setContentText(text)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setFullScreenIntent(fullPi, true)
                .setContentIntent(tapPi)
                .addAction(0, "Decline", declinePi)
                .addAction(0, "Answer", answerPi)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
                .setOngoing(true)
                .setTimeoutAfter(45_000)
                .setAutoCancel(true);

        Notification n = b.build();
        n.flags |= Notification.FLAG_INSISTENT; // keep ringing until answered/cancelled

        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(base, n);
    }

    public static void cancel(Context c, String callId) {
        if (callId == null || callId.isEmpty()) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(callId.hashCode());
        Intent i = new Intent("com.remixmc647.remixnexus.CALL_ENDED");
        i.putExtra("callId", callId);
        LocalBroadcastManager.getInstance(c).sendBroadcast(i); // closes the full-screen UI if open
    }
}
