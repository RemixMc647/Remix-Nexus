package com.remixmc647.remixnexus;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins must be registered BEFORE super.onCreate()
        registerPlugin(ChatNotificationPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
