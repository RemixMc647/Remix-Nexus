#!/usr/bin/env python3
"""
Remix Nexus - calling fixes. Run from the repo root (~/Remix-Nexus):  python fix-calls.py
Safe to run twice (already-applied steps are skipped). Originals go to .bak-fix/
"""
import os, re, shutil, sys

ROOT = os.getcwd()
BAK = os.path.join(ROOT, '.bak-fix')
JAVA = 'android/app/src/main/java/com/remixmc647/remixnexus/'
report = []


def log(status, label):
    report.append((status, label))
    print(('  [%s] ' % status) + label)


def load(path):
    with open(path, encoding='utf-8', newline='') as f:
        s = f.read()
    crlf = '\r\n' in s
    return s.replace('\r\n', '\n'), crlf


def save(path, s, crlf):
    if crlf:
        s = s.replace('\n', '\r\n')
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(s)


def backup(path):
    os.makedirs(BAK, exist_ok=True)
    dst = os.path.join(BAK, path.replace('/', '__'))
    if not os.path.exists(dst):
        shutil.copy2(path, dst)


def patch(path, steps):
    print('\n' + path)
    if not os.path.exists(path):
        log('MISSING', path + ' not found (run me from ~/Remix-Nexus)')
        return
    s, crlf = load(path)
    changed = False
    for st in steps:
        label = st['label']
        if st['done'] in s:
            log('skip', label + ' (already applied)')
            continue
        if st.get('regex'):
            m = re.search(st['old'], s, re.S)
            if not m:
                log('FAIL', label + ' (anchor not found)')
                continue
            s = s[:m.start()] + st['new'] + s[m.end():]
        else:
            if st['old'] not in s:
                log('FAIL', label + ' (anchor not found)')
                continue
            s = s.replace(st['old'], st['new'], 1)
        changed = True
        log('ok', label)
    if changed:
        backup(path)
        save(path, s, crlf)


def create(path, text):
    print('\n' + path)
    if os.path.exists(path):
        log('skip', 'already exists')
        return
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    save(path, text, False)
    log('ok', 'created')


# ---------------------------------------------------------------- 1. DECLINE WHEN APP IS CLOSED
SVC = JAVA + 'ChatForegroundService.java'
patch(SVC, [
    dict(label='import SharedPreferences',
         done='import android.content.SharedPreferences;',
         old='import android.content.Intent;\n',
         new='import android.content.Intent;\nimport android.content.SharedPreferences;\n'),
    dict(label='import Handler/Looper',
         done='import android.os.Handler;',
         old='import android.os.IBinder;\n',
         new='import android.os.Handler;\nimport android.os.IBinder;\nimport android.os.Looper;\n'),
    dict(label='decline block in onStartCommand',
         done='// app was closed: short-lived socket',
         old='''        if (ACTION_DECLINE_CALL.equals(intent.getAction())) {
            emitCallDecline(intent.getStringExtra(EXTRA_TO_USER_ID), intent.getStringExtra(EXTRA_CALL_ID));
            if (socket == null) { stopSelf(startId); return START_NOT_STICKY; }
            return START_STICKY;
        }
''',
         new='''        if (ACTION_DECLINE_CALL.equals(intent.getAction())) {
            emitCallDecline(intent.getStringExtra(EXTRA_TO_USER_ID), intent.getStringExtra(EXTRA_CALL_ID));
            if (socket == null) {
                // app was closed: short-lived socket sends the decline, then we stop
                new Handler(Looper.getMainLooper()).postDelayed(() -> { if (socket == null) stopSelf(); }, 12000);
                return START_NOT_STICKY;
            }
            return START_STICKY;
        }
'''),
    dict(label='remember backend URL + token for later declines',
         done='putString("backendUrl"',
         old='        String roomsJson = intent.getStringExtra(EXTRA_ROOMS);\n',
         new='''        String roomsJson = intent.getStringExtra(EXTRA_ROOMS);
        if (backendUrl != null && token != null) {
            getSharedPreferences("remix_native", MODE_PRIVATE).edit()
                    .putString("backendUrl", backendUrl).putString("token", token).apply();
        }
'''),
    dict(label='emitCallDecline falls back to temp socket',
         done='sendDeclineViaTempSocket(toUserId, callId);',
         old='''                socket.emit("call:decline", payload);
            } catch (JSONException ignored) { }
        }
''',
         new='''                socket.emit("call:decline", payload);
            } catch (JSONException ignored) { }
        } else {
            sendDeclineViaTempSocket(toUserId, callId);
        }
'''),
    dict(label='add sendDeclineViaTempSocket()',
         done='private void sendDeclineViaTempSocket',
         old='    private void connectSocket(String backendUrl, String token, String roomsJson) {\n',
         new='''    /** App/service was closed (call came in by FCM): connect briefly, tell the server we declined, disconnect. */
    private void sendDeclineViaTempSocket(String toUserId, String callId) {
        SharedPreferences p = getSharedPreferences("remix_native", MODE_PRIVATE);
        String url = p.getString("backendUrl", CallNotifier.DEFAULT_BASE_URL);
        String token = p.getString("token", null);
        if (token == null || toUserId == null || callId == null) return;
        try {
            IO.Options o = new IO.Options();
            o.forceNew = true;
            o.reconnection = false;
            Map<String, String> a = new HashMap<>();
            a.put("token", token);
            o.auth = a;
            final Socket s = IO.socket(url, o);
            final JSONObject payload = new JSONObject();
            payload.put("toUserId", toUserId);
            payload.put("callId", callId);
            final Handler h = new Handler(Looper.getMainLooper());
            s.on(Socket.EVENT_CONNECT, args -> {
                s.emit("call:decline", payload);
                h.postDelayed(() -> { s.off(); s.disconnect(); }, 1500);
            });
            s.connect();
            h.postDelayed(() -> { s.off(); s.disconnect(); }, 10000); // safety net
        } catch (Exception ignored) { }
    }

    private void connectSocket(String backendUrl, String token, String roomsJson) {
'''),
    dict(label='remove duplicate old calls channel (v2)',
         done='// (calls channel lives in CallNotifier)',
         regex=True,
         old=r'        NotificationChannel calls = new NotificationChannel\(.*?manager\.createNotificationChannel\(calls\);\n',
         new='        // (calls channel lives in CallNotifier)\n'),
])

# ---------------------------------------------------------------- 2. MICROPHONE FOREGROUND SERVICE
create(JAVA + 'CallAudioService.java', '''package com.remixmc647.remixnexus;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * Runs only while a call is open. A microphone-type foreground service is what
 * lets Android 11+ keep delivering mic audio after the user leaves the app.
 */
public class CallAudioService extends Service {
    private static final String CHANNEL_ID = "call_ongoing";
    private static final int NOTIFICATION_ID = 1002;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                    NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Ongoing call", NotificationManager.IMPORTANCE_LOW);
                    ch.setDescription("Shown while a call is in progress");
                    nm.createNotificationChannel(ch);
                }
            }
            Intent open = new Intent(this, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 7, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
                    .setSmallIcon(getApplicationInfo().icon)
                    .setContentTitle("Remix Nexus")
                    .setContentText("Call in progress - tap to return")
                    .setOngoing(true)
                    .setCategory(NotificationCompat.CATEGORY_CALL)
                    .setContentIntent(pi)
                    .build();
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Exception e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) { return null; }
}
''')

patch('android/app/src/main/AndroidManifest.xml', [
    dict(label='FOREGROUND_SERVICE_MICROPHONE permission',
         done='FOREGROUND_SERVICE_MICROPHONE',
         old='    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE" />\n',
         new='    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_SPECIAL_USE" />\n'
             '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />\n'),
    dict(label='register CallAudioService',
         done='.CallAudioService',
         old='        <!-- Keeps the socket alive in the background -->\n',
         new='''        <!-- Keeps the mic alive while a call is open (Android 11+) -->
        <service
            android:name=".CallAudioService"
            android:exported="false"
            android:foregroundServiceType="microphone" />

        <!-- Keeps the socket alive in the background -->
'''),
])

# ---------------------------------------------------------------- 3. SPEAKER + PROXIMITY (native plugin)
patch(JAVA + 'ChatNotificationPlugin.java', [
    dict(label='plugin imports',
         done='import android.media.AudioManager;',
         old='import android.os.Build;\n',
         new='import android.media.AudioManager;\nimport android.os.Build;\nimport android.os.PowerManager;\n'),
    dict(label='setCallActive / setSpeaker methods',
         done='public void setCallActive',
         old='    @PluginMethod\n    public void stop(PluginCall call) {\n',
         new='''    // ---- in-call helpers (called from call-native.js) ----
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
'''),
    dict(label='stop() clears saved token + call service',
         done='.remove("token")',
         old='        getContext().stopService(intent);\n',
         new='''        getContext().stopService(intent);
        try { getContext().stopService(new Intent(getContext(), CallAudioService.class)); } catch (Exception ignored) { }
        getContext().getSharedPreferences("remix_native", Context.MODE_PRIVATE).edit()
                .remove("token").remove("backendUrl").apply(); // logged out: forget credentials
'''),
])

patch('call-native.js', [
    dict(label='mic service + speaker button + proximity hooks',
         done='IN-CALL NATIVE HELPERS',
         old='  initPush();\n})();',
         new='''  initPush();

  /* ---------- 3. IN-CALL NATIVE HELPERS (mic service, speaker button, proximity) ---------- */
  const CN = Cap.Plugins && Cap.Plugins.ChatNotifications;
  let nativeCallActive = false;
  let speakerOn = false;

  function ensureSpeakerBtn() {
    const controls = document.querySelector('#rnCallOverlay .rn-call-controls');
    if (!controls || document.getElementById('rnSpeakerBtn')) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'rnSpeakerBtn';
    b.className = 'rn-call-btn';
    b.title = 'Speaker';
    b.textContent = speakerOn ? '\\uD83D\\uDD0A' : '\\uD83D\\uDD08';
    b.addEventListener('click', () => {
      speakerOn = !speakerOn;
      b.textContent = speakerOn ? '\\uD83D\\uDD0A' : '\\uD83D\\uDD08';
      if (CN && CN.setSpeaker) Promise.resolve(CN.setSpeaker({ on: speakerOn })).catch(() => {});
    });
    controls.insertBefore(b, document.getElementById('rnHangupBtn'));
  }

  setInterval(() => {
    const busy = !!(window.RemixCalls && window.RemixCalls.isBusy && window.RemixCalls.isBusy());
    if (busy !== nativeCallActive) {
      nativeCallActive = busy;
      const cam = document.getElementById('rnCameraBtn');
      const video = !!(cam && cam.style.display !== 'none');
      speakerOn = busy && video;
      const sb = document.getElementById('rnSpeakerBtn');
      if (sb) sb.textContent = speakerOn ? '\\uD83D\\uDD0A' : '\\uD83D\\uDD08';
      if (CN && CN.setCallActive) Promise.resolve(CN.setCallActive({ active: busy, video })).catch(() => {});
    }
    if (busy) ensureSpeakerBtn();
  }, 700);
})();'''),
])

# ---------------------------------------------------------------- 4. TURN credentials out of the client + group-call failure handling
patch('calls.js', [
    dict(label='replace hard-coded TURN list with server-fetched credentials',
         done='async function loadIceServers',
         regex=True,
         old=r"  const ICE_SERVERS = \[.*?\n  \];\n",
         new='''  // TURN credentials are fetched from the server (/api/turn-credentials) so they
  // are never hard-coded in this public file. STUN-only until they arrive.
  const BASE_STUN = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  let ICE_SERVERS = BASE_STUN.slice();
  let turnLoaded = false;
  async function loadIceServers() {
    try {
      const auth = window.AUTH && AUTH.getToken ? AUTH.getToken() : null;
      if (!auth) return; // not logged in yet - retried below
      const res = await fetch(window.location.origin + '/api/turn-credentials', {
        headers: { Authorization: 'Bearer ' + auth },
        cache: 'no-store'
      });
      if (!res.ok) return;
      const list = await res.json();
      if (Array.isArray(list) && list.length) {
        ICE_SERVERS = BASE_STUN.concat(list);
        turnLoaded = true;
      }
    } catch (e) { console.warn('[calls] could not load TURN credentials', e); }
  }
  loadIceServers();
  setInterval(() => { if (!turnLoaded) loadIceServers(); }, 5000);   // retry until logged in
  setInterval(loadIceServers, 20 * 60 * 1000);                       // refresh credentials
'''),
    dict(label='room call: handle failed peer connections',
         done='[calls] room peer failed',
         old='''      (stream) => { peerEntry.stream = stream; renderRoomRemote(); }
    );''',
         new='''      (stream) => { peerEntry.stream = stream; renderRoomRemote(); },
      () => {
        console.warn('[calls] room peer failed');
        try { peerEntry.pc && peerEntry.pc.close(); } catch (e) {}
        removePeerTile(peerEntry);
        if (!roomCall) return;
        roomCall.peers.forEach((v, k) => { if (v === peerEntry) roomCall.peers.delete(k); });
        renderRoomRemote();
        if (roomCall.peers.size === 0) {
          alert("Couldn't connect to the call. Check your connection and try again.");
          leaveRoomCallLocally(true);
        }
      }
    );'''),
    dict(label='group call: handle failed peer connections',
         done='[calls] group peer failed',
         old='''      (stream) => { peerEntry.stream = stream; renderGroupRemote(); }
    );''',
         new='''      (stream) => { peerEntry.stream = stream; renderGroupRemote(); },
      () => {
        console.warn('[calls] group peer failed');
        try { peerEntry.pc && peerEntry.pc.close(); } catch (e) {}
        removePeerTile(peerEntry);
        if (!groupCall) return;
        groupCall.peers.forEach((v, k) => { if (v === peerEntry) groupCall.peers.delete(k); });
        renderGroupRemote();
        if (groupCall.peers.size === 0) {
          alert("Couldn't connect to the call. Check your connection and try again.");
          leaveGroupCallLocally(true);
        }
      }
    );'''),
])

create('turn-route.js', '''// GET /api/turn-credentials -> array of ICE servers (temporary Metered credentials).
// Needs two env vars on Render:  METERED_DOMAIN (e.g. remix-nexus.metered.live)  and  METERED_API_KEY
module.exports = function mountTurnRoute(app) {
  app.get('/api/turn-credentials', async (req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || auth.length < 20) {
      return res.status(401).json({ error: 'login required' });
    }
    const domain = process.env.METERED_DOMAIN;
    const key = process.env.METERED_API_KEY;
    if (!domain || !key) return res.status(503).json({ error: 'TURN not configured' });
    try {
      const r = await fetch('https://' + domain + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(key));
      if (!r.ok) return res.status(502).json({ error: 'TURN provider error' });
      res.set('Cache-Control', 'no-store');
      res.json(await r.json());
    } catch (e) {
      res.status(502).json({ error: 'TURN provider unreachable' });
    }
  });
};
''')

print('\nserver.js')
if os.path.exists('server.js'):
    s, crlf = load('server.js')
    if "require('./turn-route')" in s:
        log('skip', 'turn route already mounted')
    else:
        m = re.search(r'^(const|let|var)\s+app\s*=\s*express\(\)\s*;?[^\n]*\n', s, re.M)
        if m:
            backup('server.js')
            s = s[:m.end()] + "require('./turn-route')(app); // TURN credentials endpoint\n" + s[m.end():]
            save('server.js', s, crlf)
            log('ok', 'mounted /api/turn-credentials')
        else:
            log('FAIL', "couldn't find 'const app = express()'. Add this line right after it:  require('./turn-route')(app);")
else:
    log('MISSING', 'server.js not found')

# ---------------------------------------------------------------- 5. HOST CHECK (report only)
print('\nHost check (which onrender.com hosts are used where):')
hosts = {}
for dp, dn, fn in os.walk('.'):
    dn[:] = [d for d in dn if d not in ('node_modules', '.git', 'build', '.bak-fix', 'www')]
    for f in fn:
        if f.endswith(('.js', '.html', '.json', '.java', '.md', '.yml', '.xml')) and f != 'package-lock.json':
            p = os.path.join(dp, f)
            try:
                txt = open(p, encoding='utf-8', errors='ignore').read()
            except Exception:
                continue
            for h in set(re.findall(r'[a-z0-9\-]+\.onrender\.com', txt)):
                hosts.setdefault(h, []).append(p)
for h, files in sorted(hosts.items()):
    print('  ' + h)
    for p in files:
        print('      ' + p)
if len(hosts) > 1:
    print('  -> MORE THAN ONE HOST. Pick the real one, then see step 4 in the instructions.')

fails = [r for r in report if r[0] in ('FAIL', 'MISSING')]
print('\nDone. %d ok, %d skipped, %d need attention.' % (
    len([r for r in report if r[0] == 'ok']),
    len([r for r in report if r[0] == 'skip']),
    len(fails)))
sys.exit(1 if fails else 0)
