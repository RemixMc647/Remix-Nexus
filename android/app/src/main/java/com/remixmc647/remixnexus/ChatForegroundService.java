package com.remixmc647.remixnexus;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.localbroadcastmanager.content.LocalBroadcastManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.URISyntaxException;
import java.util.HashMap;
import java.util.Map;

import io.socket.client.IO;
import io.socket.client.Socket;
import io.socket.emitter.Emitter;

/**
 * Keeps a Socket.io connection alive in the background for chat + call
 * notifications. Call notifications open MainActivity DIRECTLY through an
 * activity PendingIntent (no service/receiver in between), which is what
 * Android 12+ requires for a tap to be allowed to open the app.
 */
public class ChatForegroundService extends Service {

    public static final String CHANNEL_ID_STATUS = "chat_service_status";
    public static final String CHANNEL_ID_MESSAGES = "chat_messages";
    public static final String CHANNEL_ID_CALLS = "incoming_calls_v2";
    private static final int STATUS_NOTIFICATION_ID = 1001;

    public static final String EXTRA_BACKEND_URL = "backendUrl";
    public static final String EXTRA_TOKEN = "token";
    public static final String EXTRA_USER_ID = "userId";
    public static final String EXTRA_ROOMS = "rooms";

    public static final String ACTION_DECLINE_CALL = "com.remixmc647.remixnexus.ACTION_DECLINE_CALL";
    public static final String EXTRA_CALL_ID = "callId";
    public static final String EXTRA_TO_USER_ID = "toUserId";

    private Socket socket;
    private String myUserId;
    private int notificationIdCounter = 2000;

    /** remixnexus://call?... deep link that call-native.js turns into the Accept/Decline screen (or auto-accepts). */
    public static Intent buildCallIntent(Context ctx, String callId, String callerName, String callType, boolean accept) {
        Uri uri = new Uri.Builder()
                .scheme("remixnexus").authority("call")
                .appendQueryParameter("callId", callId == null ? "" : callId)
                .appendQueryParameter("callerName", callerName == null ? "" : callerName)
                .appendQueryParameter("callType", callType == null ? "voice" : callType)
                .appendQueryParameter("accept", accept ? "1" : "0")
                .build();
        Intent i = new Intent(Intent.ACTION_VIEW, uri, ctx, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return i;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;

        if (ACTION_DECLINE_CALL.equals(intent.getAction())) {
            emitCallDecline(intent.getStringExtra(EXTRA_TO_USER_ID), intent.getStringExtra(EXTRA_CALL_ID));
            return START_STICKY;
        }

        String backendUrl = intent.getStringExtra(EXTRA_BACKEND_URL);
        String token = intent.getStringExtra(EXTRA_TOKEN);
        myUserId = intent.getStringExtra(EXTRA_USER_ID);
        String roomsJson = intent.getStringExtra(EXTRA_ROOMS);

        // Android 14+ requires the foreground service TYPE (declared in the manifest too)
        Notification n = buildStatusNotification("Connecting…");
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(STATUS_NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(STATUS_NOTIFICATION_ID, n);
        }
        if (socket != null) { socket.off(); socket.disconnect(); socket = null; } // no duplicate connections
        connectSocket(backendUrl, token, roomsJson);

        return START_STICKY;
    }

    private void emitCallDecline(String toUserId, String callId) {
        if (callId == null) return;
        if (socket != null && toUserId != null) {
            try {
                JSONObject payload = new JSONObject();
                payload.put("toUserId", toUserId);
                payload.put("callId", callId);
                socket.emit("call:decline", payload);
            } catch (JSONException ignored) { }
        }
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.cancel(callId.hashCode());
    }

    private void connectSocket(String backendUrl, String token, String roomsJson) {
        try {
            IO.Options options = new IO.Options();
            options.reconnection = true;
            options.reconnectionDelay = 2000;
            options.forceNew = true;

            Map<String, String> auth = new HashMap<>();
            if (token != null) auth.put("token", token);
            options.auth = auth;

            socket = IO.socket(backendUrl, options);

            socket.on(Socket.EVENT_CONNECT, args -> {
                updateStatusNotification("Live — listening for messages");
                subscribeToRooms(roomsJson);
            });
            socket.on(Socket.EVENT_DISCONNECT, args -> updateStatusNotification("Reconnecting…"));
            socket.on(Socket.EVENT_CONNECT_ERROR, args -> updateStatusNotification("Connection error — retrying…"));

            socket.on("chat:message", handleIncomingMessage);
            socket.on("call:invite", handleIncomingCall);
            socket.on("call:ended", handleCallEnded);
            socket.on("call:cancelled", handleCallEnded);

            socket.connect();
        } catch (URISyntaxException e) {
            updateStatusNotification("Invalid backend URL");
        }
    }

    private void subscribeToRooms(String roomsJson) {
        if (socket == null || roomsJson == null) return;
        try {
            JSONArray rooms = new JSONArray(roomsJson);
            JSONObject payload = new JSONObject();
            payload.put("rooms", rooms);
            socket.emit("chat:subscribeRooms", payload);
        } catch (JSONException ignored) { }
    }

    private final Emitter.Listener handleIncomingMessage = args -> {
        if (args.length == 0) return;
        try {
            JSONObject data = (JSONObject) args[0];
            String room = data.optString("room", "");
            JSONObject message = data.optJSONObject("message");
            if (message == null) return;

            String authorId = message.optString("authorId", null);
            if (myUserId != null && authorId != null && authorId.equals(myUserId)) return;

            String author = message.optString("author", "Someone");
            String text = message.optString("text", "");
            String preview;
            if (!text.isEmpty()) {
                preview = text.length() > 100 ? text.substring(0, 100) + "…" : text;
            } else if (message.has("audio") && !message.isNull("audio")) {
                preview = "🎤 Voice note";
            } else if (message.has("media") && !message.isNull("media")) {
                JSONObject media = message.optJSONObject("media");
                preview = (media != null && "video".equals(media.optString("type"))) ? "🎬 Video" : "🖼️ Photo";
            } else {
                preview = "New message";
            }
            showMessageNotification(author, room, preview);
        } catch (Exception ignored) { }
    };

    /** server "call:invite": { callId, type, fromUserId, fromUsername, fromAvatar } */
    private final Emitter.Listener handleIncomingCall = args -> {
        if (args.length == 0) return;
        try {
            JSONObject data = (JSONObject) args[0];
            String callId = data.optString("callId", "");
            if (callId.isEmpty()) return;
            showIncomingCallNotification(
                    data.optString("fromUsername", "Unknown"),
                    callId,
                    data.optString("fromUserId", ""),
                    data.optString("type", "voice"));
        } catch (Exception ignored) { }
    };

    private final Emitter.Listener handleCallEnded = args -> {
        if (args.length == 0) return;
        try {
            JSONObject data = (JSONObject) args[0];
            String callId = data.optString("callId", "");
            if (callId.isEmpty()) return;

            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.cancel(callId.hashCode());

            Intent cancelIntent = new Intent("com.remixmc647.remixnexus.CALL_ENDED");
            cancelIntent.putExtra("callId", callId);
            LocalBroadcastManager.getInstance(this).sendBroadcast(cancelIntent);
        } catch (Exception ignored) { }
    };

    private void showMessageNotification(String author, String room, String preview) {
        Intent openIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pendingIntent = null;
        if (openIntent != null) {
            openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            pendingIntent = PendingIntent.getActivity(this, room.hashCode(), openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID_MESSAGES)
                .setSmallIcon(getApplicationInfo().icon)
                .setContentTitle(author)
                .setContentText(preview)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setGroup("room:" + room);
        if (pendingIntent != null) builder.setContentIntent(pendingIntent);

        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.notify(notificationIdCounter++, builder.build());
    }

    private void showIncomingCallNotification(String callerName, String callId, String callerUserId, String callType) {
        int base = callId.hashCode();

        // Lock-screen full-screen screen
        Intent full = new Intent(this, IncomingCallActivity.class);
        full.putExtra("callerName", callerName);
        full.putExtra("callId", callId);
        full.putExtra("callerUserId", callerUserId);
        full.putExtra("callType", callType);
        full.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent fullPi = PendingIntent.getActivity(this, base, full,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // TAP on the notification body -> straight into the app (shows Accept/Decline there)
        PendingIntent tapPi = PendingIntent.getActivity(this, base + 1,
                buildCallIntent(this, callId, callerName, callType, false),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // ANSWER button -> straight into the app AND auto-accepts
        PendingIntent answerPi = PendingIntent.getActivity(this, base + 2,
                buildCallIntent(this, callId, callerName, callType, true),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // DECLINE button -> service (no activity launch, so no trampoline problem)
        Intent decline = new Intent(this, ChatForegroundService.class);
        decline.setAction(ACTION_DECLINE_CALL);
        decline.putExtra(EXTRA_CALL_ID, callId);
        decline.putExtra(EXTRA_TO_USER_ID, callerUserId);
        PendingIntent declinePi = PendingIntent.getService(this, base + 3, decline,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String contentText = "video".equals(callType) ? "Incoming video call" : "Incoming voice call";

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID_CALLS)
                .setSmallIcon(getApplicationInfo().icon)
                .setContentTitle(callerName)
                .setContentText(contentText)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setFullScreenIntent(fullPi, true)
                .setContentIntent(tapPi)
                .addAction(0, "Decline", declinePi)
                .addAction(0, "Answer", answerPi)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setTimeoutAfter(45_000)
                .setAutoCancel(true);

        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.notify(base, builder.build());
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        NotificationChannel status = new NotificationChannel(
                CHANNEL_ID_STATUS, "Chat connection status", NotificationManager.IMPORTANCE_MIN);
        status.setDescription("Keeps chat connected in the background");
        manager.createNotificationChannel(status);

        NotificationChannel messages = new NotificationChannel(
                CHANNEL_ID_MESSAGES, "New chat messages", NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription("Alerts for new chat messages");
        manager.createNotificationChannel(messages);

        NotificationChannel calls = new NotificationChannel(
                CHANNEL_ID_CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        calls.setDescription("Alerts for incoming voice/video calls");
        calls.setBypassDnd(true);
        calls.enableVibration(true);
        calls.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(calls);
    }

    private Notification buildStatusNotification(String statusText) {
        return new NotificationCompat.Builder(this, CHANNEL_ID_STATUS)
                .setSmallIcon(getApplicationInfo().icon)
                .setContentTitle("Remix Nexus")
                .setContentText(statusText)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setOngoing(true)
                .build();
    }

    private void updateStatusNotification(String statusText) {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) manager.notify(STATUS_NOTIFICATION_ID, buildStatusNotification(statusText));
    }

    @Override
    public void onDestroy() {
        if (socket != null) { socket.disconnect(); socket.off(); }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) { return null; }
}
