/*==============================
REMIX-NEXUS — NATIVE CALL PUSH (runs only inside the Android app)
Add to EVERY page of the app (index/login/home/Chat/Contacts), after auth.js:
  <script src="call-native.js"></script>
Safe on the normal website: it does nothing outside the Capacitor app.

What this file does:
 1. Registers for push and uploads the FCM token (retries until you're logged in).
 2. Handles a call notification being TAPPED, in every situation:
      - app killed        -> getLaunchUrl() / launch notification
      - app in background -> appUrlOpen / pushNotificationActionPerformed
      - app in foreground -> pushNotificationReceived
 3. If the user is on a page that doesn't load calls.js (home, login...),
    it remembers the call and sends them to Contacts/Chat, where calls.js
    shows Accept/Decline (or auto-accepts when Answer was tapped).
==============================*/
(function () {
  const Cap = window.Capacitor;
  if (!Cap || !Cap.isNativePlatform || !Cap.isNativePlatform()) return;

  const { PushNotifications, App } = Cap.Plugins || {};
  const API_BASE = window.location.origin;
  const PENDING_KEY = 'remix_pending_call';
  const PENDING_MAX_AGE_MS = 60 * 1000; // a ringing call is useless after ~1 min
  const onCallsPage = !!(document.getElementById('roomList') || document.getElementById('contactList'));
  let lastToken = null;
  let tokenSent = false;

  /* ---------- 1. PUSH TOKEN ---------- */
  async function sendTokenToServer(token) {
    token = token || lastToken;
    const auth = window.AUTH && AUTH.getToken ? AUTH.getToken() : null;
    if (!auth || !token) return false; // not logged in yet — retried below
    try {
      const res = await fetch(API_BASE + '/api/push-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth },
        body: JSON.stringify({ token, platform: 'android' })
      });
      tokenSent = res.ok;
      return res.ok;
    } catch (err) {
      console.warn('push token upload failed', err);
      return false;
    }
  }

  // Keep trying until the token reaches the server (login may happen later).
  setInterval(() => { if (lastToken && !tokenSent) sendTokenToServer(lastToken); }, 5000);

  window.RemixNativePush = {
    sync: () => { tokenSent = false; return sendTokenToServer(lastToken); }
  };

  /* ---------- 2. CALL TAP HANDLING ---------- */
  function readPending() {
    try {
      const raw = localStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d || Date.now() - d.ts > PENDING_MAX_AGE_MS) { localStorage.removeItem(PENDING_KEY); return null; }
      return d;
    } catch (e) { return null; }
  }
  function savePending(d) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify(Object.assign({ ts: Date.now() }, d))); } catch (e) {}
  }
  function clearPending() { try { localStorage.removeItem(PENDING_KEY); } catch (e) {} }

  let lastHandledKey = '';
  function deliverCall(detail) {
    if (!detail || !detail.callId) return;
    // de-dupe: the same tap can arrive via getLaunchUrl + appUrlOpen + action event
    const key = detail.callId + '|' + (detail.accept ? '1' : '0');
    if (key === lastHandledKey) return;
    lastHandledKey = key;
    setTimeout(() => { if (lastHandledKey === key) lastHandledKey = ''; }, 3000);

    window.__pendingPushCall = detail;

    if (onCallsPage || window.RemixCalls) {
      // calls.js is here: it listens for this and shows Accept/Decline (or auto-accepts)
      window.dispatchEvent(new CustomEvent('remix:push-call', { detail }));
    } else {
      // Wrong page (home/login) — calls.js isn't loaded. Remember and go to a calls page.
      savePending(detail);
      window.location.href = detail.room ? './Chat.html' : './Contacts.html';
    }
  }

  function handleCallUrl(url) {
    if (!url || url.indexOf('remixnexus://call') !== 0) return;
    let u;
    try { u = new URL(url); } catch (e) { return; }
    deliverCall({
      callId: u.searchParams.get('callId'),
      callerName: u.searchParams.get('callerName'),
      callType: u.searchParams.get('callType'),
      room: u.searchParams.get('room'),
      accept: u.searchParams.get('accept') === '1'
    });
  }

  // Tap on an FCM notification: data comes in notification.data, not as a URL.
  function handleNotificationAction(action) {
    const n = (action && action.notification) || {};
    const d = n.data || {};
    if (d.url && String(d.url).indexOf('remixnexus://call') === 0) { handleCallUrl(d.url); return; }
    const isCall = d.type === 'call' || d.callId;
    if (!isCall) return;
    const actionId = String(action.actionId || '').toLowerCase();
    if (actionId === 'decline' || actionId === 'reject') {
      window.dispatchEvent(new CustomEvent('nativeDeclineCall', { detail: { callId: d.callId } }));
      return;
    }
    deliverCall({
      callId: d.callId,
      callerName: d.callerName || d.fromUsername,
      callType: d.callType || d.type_call || 'voice',
      room: d.room || null,
      accept: actionId === 'accept' || actionId === 'answer' || d.accept === '1' || d.accept === true
    });
  }

  // Page just loaded after a redirect from a tap on the wrong page
  const stored = readPending();
  if (stored && (onCallsPage || window.RemixCalls)) {
    clearPending();
    window.__pendingPushCall = stored; // calls.js picks this up in init()
    window.dispatchEvent(new CustomEvent('remix:push-call', { detail: stored }));
  }

  if (App) {
    App.addListener('appUrlOpen', (e) => handleCallUrl(e && e.url));
    App.getLaunchUrl().then((r) => r && handleCallUrl(r.url)).catch(() => {});
    // coming back to the foreground: make sure the token is current
    App.addListener('appStateChange', (s) => { if (s && s.isActive) sendTokenToServer(lastToken); });
  }

  /* ---------- PUSH SETUP ---------- */
  async function initPush() {
    if (!PushNotifications) return;
    try {
      // Register listeners BEFORE requesting permission / register()
      PushNotifications.addListener('registration', (t) => {
        lastToken = t.value;
        tokenSent = false;
        sendTokenToServer(lastToken);
      });
      PushNotifications.addListener('registrationError', (e) => console.warn('push registration error', e));
      PushNotifications.addListener('pushNotificationActionPerformed', handleNotificationAction);
      PushNotifications.addListener('pushNotificationReceived', (n) => {
        const d = (n && n.data) || {};
        if (d.callId || d.type === 'call') {
          // app is open: just wake the socket so the live invite shows right away
          window.dispatchEvent(new CustomEvent('remix:push-call', { detail: { callId: d.callId, accept: false } }));
        }
      });

      const perm = await PushNotifications.requestPermissions(); // Android 13+ POST_NOTIFICATIONS
      if (perm.receive !== 'granted') return;
      await PushNotifications.register();
    } catch (err) {
      console.warn('push init failed', err);
    }
  }

  initPush();

  /* ---------- 3. IN-CALL NATIVE HELPERS (mic service, speaker button, proximity) ---------- */
  const CN = Cap.Plugins && Cap.Plugins.ChatNotifications;
  let nativeCallActive = false;
  let lastReady = null;
  let speakerOn = false;

  function ensureSpeakerBtn() {
    const controls = document.querySelector('#rnCallOverlay .rn-call-controls');
    if (!controls || document.getElementById('rnSpeakerBtn')) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'rnSpeakerBtn';
    b.className = 'rn-call-btn';
    b.title = 'Speaker';
    b.textContent = speakerOn ? '\uD83D\uDD0A' : '\uD83D\uDD08';
    b.addEventListener('click', () => {
      speakerOn = !speakerOn;
      b.textContent = speakerOn ? '\uD83D\uDD0A' : '\uD83D\uDD08';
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
      if (sb) sb.textContent = speakerOn ? '\uD83D\uDD0A' : '\uD83D\uDD08';
      if (CN && CN.setCallActive) Promise.resolve(CN.setCallActive({ active: busy, video })).catch(() => {});
    }
    if (busy) ensureSpeakerBtn();

    // tell native whether this page can show the in-app Accept/Decline banner
    const ready = !!window.RemixCallsReady;
    if (ready !== lastReady) {
      lastReady = ready;
      if (CN && CN.setCallsUi) Promise.resolve(CN.setCallsUi({ ready })).catch(() => {});
    }
    // user tapped "Answer" on the native notification / lock screen -> accept that call
    if (ready && CN && CN.getPendingAccept) {
      Promise.resolve(CN.getPendingAccept()).then((r) => {
        if (r && r.callId) {
          window.dispatchEvent(new CustomEvent('nativeAcceptCall', { detail: { callId: r.callId } }));
        }
      }).catch(() => {});
    }
  }, 700);
})();
