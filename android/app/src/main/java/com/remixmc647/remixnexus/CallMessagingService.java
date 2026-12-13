package com.remixmc647.remixnexus;

import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * Receives the server's DATA-ONLY high-priority FCM message
 * (type = incoming_call / call_cancel), even when the app is closed, and
 * shows the WhatsApp-style full-screen call. Every other push is passed to
 * Capacitor's own MessagingService, so chat pushes keep working.
 */
public class CallMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> d = message.getData();
        String type = d == null ? null : d.get("type");

        if ("incoming_call".equals(type)) {
            CallNotifier.show(this,
                    d.get("callerName"),
                    d.get("callId"),
                    d.get("fromUserId"),
                    d.get("callType"),
                    d.get("callerAvatar"));
            return;
        }
        if ("call_cancel".equals(type)) {
            CallNotifier.cancel(this, d.get("callId"));
            return;
        }
        super.onMessageReceived(message);
    }
}
