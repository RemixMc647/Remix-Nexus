/*==============================
REMIX-NEXUS — VOICE & VIDEO CALLS
Shared by Chat.html (group/room calls) and Contacts.html (1:1 calls).
Talks to the same Socket.io connection those pages already create; this
file only relays WebRTC signaling through the server — actual audio/video
travels directly device-to-device once connected.

NOTE ON RELIABILITY: this uses public Google STUN servers only. That's
enough for most home wifi / most mobile networks, but a small percentage
of connections (strict corporate firewalls, some carrier-grade NAT setups)
will fail to connect without a TURN server. If calls don't connect for some
users, add a TURN server (e.g. a free tier from Twilio, Metered, or your
own coturn) to ICE_SERVERS below.
==============================*/

(function () {
  // TURN credentials are fetched from the server (/api/turn-credentials) so they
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

  let socket = null;
  let ctx = { getMyUserId: () => null, getMyUsername: () => 'You', getMyAvatar: () => '🎮' };

  // ---- CALL STATE ----
  // For a 1:1 call: `call` holds { callId, type, peerUserId, peerUsername, peerAvatar, pc, localStream, remoteStream, direction }
  // For a room call: `roomCall` holds { callId, room, roomName, type, localStream, peers: Map<userId, {pc, username, avatar, stream}> }
  let call = null;
  let roomCall = null;
  let groupCall = null; // ad-hoc group call from Contacts — { callId, type, localStream, peers: Map, invitedIds }
  let incomingInvite = null; // a pending 1:1 invite waiting on Accept/Decline
  let incomingRoomInvite = null; // a pending room-call invite
  let incomingGroupInvite = null; // a pending ad-hoc group-call invite
  let suppressIncomingUI = false; // true while auto-accepting a call the user already answered natively
  let lastAutoAcceptId = '';

  /* -----------------------------------------------------------
     CALL SOUNDS — a ringback tone for the caller ("calling…") and a
     ringtone for the callee ("someone's calling you"), both synthesized
     with the Web Audio API so nothing needs to be hosted. The ringtone
     can be swapped for a preset or a user-uploaded file via
     openRingtoneSettings() further down, same idea as a phone's
     per-device ringtone setting.
  ----------------------------------------------------------- */
  let audioCtx = null;
  function getAudioCtx() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      audioCtx = new Ctx();
    }
    return audioCtx;
  }

  // Browsers block audio until the page has seen at least one real user
  // interaction. This quietly unlocks the AudioContext the first time
  // someone taps/clicks anywhere, so it's already unlocked by the time a
  // real call comes in.
  function unlockAudioOnce() {
    const ctx = getAudioCtx();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    document.removeEventListener('click', unlockAudioOnce);
    document.removeEventListener('touchstart', unlockAudioOnce);
  }
  document.addEventListener('click', unlockAudioOnce);
  document.addEventListener('touchstart', unlockAudioOnce);

  function beep(freq, startTime, duration, volume) {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(volume, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  // ---- OUTGOING RINGBACK (what the caller hears while it rings) ----
  let ringbackTimer = null;
  function playRingbackCycle() {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    beep(480, now, 0.9, 0.12);
    beep(620, now, 0.9, 0.12);
  }
  function startRingback() {
    stopRingback();
    const ctx = getAudioCtx();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    playRingbackCycle();
    ringbackTimer = setInterval(playRingbackCycle, 3000);
  }
  function stopRingback() {
    clearInterval(ringbackTimer);
    ringbackTimer = null;
  }

  // ---- INCOMING RINGTONE (what the callee hears) ----
  const RINGTONE_PRESETS = {
    classic: { label: 'Classic Chime', notes: [659.25, 880.00], toneLen: 0.35, noteGap: 0.10, loopGap: 1300 },
    pulse:   { label: 'Digital Pulse', notes: [440, 440, 440],  toneLen: 0.12, noteGap: 0.10, loopGap: 900 },
    marimba: { label: 'Marimba Rise',  notes: [523.25, 659.25, 783.99], toneLen: 0.22, noteGap: 0.05, loopGap: 1100 },
    retro:   { label: 'Retro Beep',    notes: [300, 300],       toneLen: 0.15, noteGap: 0.15, loopGap: 1000 }
  };
  const RINGTONE_PRESET_KEY = 'remix-nexusRingtonePreset';
  const CUSTOM_RINGTONE_DATA_KEY = 'remix-nexusCustomRingtoneData';
  const CUSTOM_RINGTONE_NAME_KEY = 'remix-nexusCustomRingtoneName';
  const MAX_CUSTOM_RINGTONE_LENGTH = 3_000_000; // ~2.2MB of actual audio

  function getSelectedPresetId() {
    const id = localStorage.getItem(RINGTONE_PRESET_KEY);
    return (id && RINGTONE_PRESETS[id]) ? id : 'classic';
  }

  function playPresetCycle(preset) {
    const ctx = getAudioCtx();
    if (!ctx) return;
    let t = ctx.currentTime;
    preset.notes.forEach((freq) => {
      beep(freq, t, preset.toneLen, 0.18);
      t += preset.toneLen + preset.noteGap;
    });
  }

  let ringtoneTimer = null;
  let ringtoneAudioEl = null;

  function startIncomingRingtone() {
    stopIncomingRingtone();
    if (suppressIncomingUI) return;

    const customData = localStorage.getItem(CUSTOM_RINGTONE_DATA_KEY);
    if (customData) {
      ringtoneAudioEl = new Audio(customData);
      ringtoneAudioEl.loop = true;
      ringtoneAudioEl.play().catch(() => {});
      return;
    }

    const ctx = getAudioCtx();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});

    const preset = RINGTONE_PRESETS[getSelectedPresetId()];
    const cycleLength = preset.notes.length * (preset.toneLen + preset.noteGap) * 1000 + preset.loopGap;
    playPresetCycle(preset);
    ringtoneTimer = setInterval(() => playPresetCycle(preset), cycleLength);
  }

  function stopIncomingRingtone() {
    clearInterval(ringtoneTimer);
    ringtoneTimer = null;
    if (ringtoneAudioEl) {
      ringtoneAudioEl.pause();
      ringtoneAudioEl = null;
    }
  }

  /* -----------------------------------------------------------
     RINGTONE SETTINGS — lets each person choose which sound plays on
     THEIR OWN device when someone calls them. Stored in localStorage,
     same as a phone's per-device ringtone — it never affects what
     anyone else hears.
  ----------------------------------------------------------- */
  let ringtoneModal = null;

  function refreshRingtoneModalSelection() {
    if (!ringtoneModal) return;
    const currentPreset = getSelectedPresetId();
    const hasCustom = !!localStorage.getItem(CUSTOM_RINGTONE_DATA_KEY);

    ringtoneModal.querySelectorAll('[data-preset-id]').forEach((row) => {
      const id = row.dataset.presetId;
      const selected = !hasCustom && currentPreset === id;
      row.textContent = (selected ? '● ' : '○ ') + RINGTONE_PRESETS[id].label;
      row.style.borderColor = selected ? '#0066ff' : 'rgba(255,255,255,0.1)';
    });

    const uploadLabel = document.getElementById('rnRingtoneUploadLabel');
    if (uploadLabel) {
      const text = hasCustom
        ? '● Custom: ' + (localStorage.getItem(CUSTOM_RINGTONE_NAME_KEY) || 'your file')
        : '○ Upload your own sound…';
      Array.from(uploadLabel.childNodes).forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) uploadLabel.removeChild(node);
      });
      uploadLabel.insertBefore(document.createTextNode(text), uploadLabel.firstChild);
    }
  }

  function buildRingtoneModal() {
    if (ringtoneModal) return;

    ringtoneModal = document.createElement('div');
    ringtoneModal.className = 'rn-ringtone-modal';
    ringtoneModal.style.cssText = 'display:none;position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,0.6);align-items:center;justify-content:center;';

    const card = document.createElement('div');
    card.style.cssText = 'background:#0a0d16;border:1px solid rgba(255,255,255,0.1);border-radius:16px;padding:24px;width:90%;max-width:380px;color:#fff;font-family:inherit;';

    const heading = document.createElement('h3');
    heading.textContent = '🔔 Call Ringtone';
    heading.style.cssText = 'margin:0 0 6px;';
    card.appendChild(heading);

    const sub = document.createElement('p');
    sub.textContent = 'Choose the sound that plays when someone calls you.';
    sub.style.cssText = 'margin:0 0 18px;opacity:0.7;font-size:0.9em;';
    card.appendChild(sub);

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-bottom:16px;';

    Object.entries(RINGTONE_PRESETS).forEach(([id, preset]) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.presetId = id;
      row.style.cssText = 'text-align:left;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);color:#fff;padding:10px 14px;border-radius:10px;cursor:pointer;font-family:inherit;font-size:0.95em;';
      row.addEventListener('click', () => {
        localStorage.removeItem(CUSTOM_RINGTONE_DATA_KEY);
        localStorage.removeItem(CUSTOM_RINGTONE_NAME_KEY);
        localStorage.setItem(RINGTONE_PRESET_KEY, id);
        playPresetCycle(preset);
        refreshRingtoneModalSelection();
      });
      list.appendChild(row);
    });
    card.appendChild(list);

    const uploadLabel = document.createElement('label');
    uploadLabel.id = 'rnRingtoneUploadLabel';
    uploadLabel.style.cssText = 'display:block;background:rgba(0,102,255,0.15);border:1px solid rgba(0,102,255,0.4);color:#fff;padding:10px 14px;border-radius:10px;cursor:pointer;margin-bottom:18px;text-align:left;font-size:0.95em;';

    const uploadInput = document.createElement('input');
    uploadInput.type = 'file';
    uploadInput.accept = 'audio/*';
    uploadInput.style.display = 'none';
    uploadInput.addEventListener('change', async () => {
      const file = uploadInput.files && uploadInput.files[0];
      if (!file) return;

      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      if (dataUrl.length > MAX_CUSTOM_RINGTONE_LENGTH) {
        alert('That file is too large — pick a shorter clip (under about 2MB).');
        return;
      }

      localStorage.setItem(CUSTOM_RINGTONE_DATA_KEY, dataUrl);
      localStorage.setItem(CUSTOM_RINGTONE_NAME_KEY, file.name);
      refreshRingtoneModalSelection();

      const preview = new Audio(dataUrl);
      preview.play().catch(() => {});
      setTimeout(() => preview.pause(), 3000);
    });

    uploadLabel.appendChild(uploadInput);
    uploadLabel.addEventListener('click', (e) => {
      // uploadInput lives INSIDE this <label>, so the browser already
      // forwards a click to it natively the instant the label is clicked
      // (same as clicking a <label for="..."> for a checkbox). Without
      // preventDefault() here, that native forward fires AND this handler's
      // own uploadInput.click() fires a moment later — two file-picker
      // opens for one tap. On most browsers the second call cancels the
      // first dialog before a file can be chosen, which is why picking a
      // file looked like it silently did nothing. preventDefault() stops
      // the native forward so only the one manual click() below runs.
      if (e.target === uploadInput) return;
      e.preventDefault();
      uploadInput.click();
    });
    card.appendChild(uploadLabel);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Done';
    closeBtn.style.cssText = 'width:100%;background:linear-gradient(90deg,#0066ff,#00b7ff);border:none;color:#fff;font-weight:600;padding:12px;border-radius:999px;cursor:pointer;font-family:inherit;';
    closeBtn.addEventListener('click', () => { ringtoneModal.style.display = 'none'; });
    card.appendChild(closeBtn);

    ringtoneModal.appendChild(card);
    ringtoneModal.addEventListener('click', (e) => {
      if (e.target === ringtoneModal) ringtoneModal.style.display = 'none';
    });
    document.body.appendChild(ringtoneModal);
  }

  function openRingtoneSettings() {
    buildRingtoneModal();
    refreshRingtoneModalSelection();
    ringtoneModal.style.display = 'flex';
  }

  /* -----------------------------------------------------------
     UI — built once, at runtime, so neither Chat.html nor
     Contacts.html need to be touched beyond adding the call buttons.
  ----------------------------------------------------------- */
  let overlay, remoteVideoEl, localVideoEl, callTitleEl, callSubtitleEl, callTimerEl,
      muteBtn, cameraBtn, hangupBtn, incomingBanner, incomingText, acceptBtn, declineBtn,
      participantsGridEl;

  function buildUI() {
    if (overlay) return;

    overlay = document.createElement('div');
    overlay.id = 'rnCallOverlay';
    overlay.className = 'rn-call-overlay';
    overlay.innerHTML = `
      <video id="rnRemoteVideo" class="rn-remote-video" autoplay playsinline></video>
      <div class="rn-backdrop"></div>
      <video id="rnLocalVideo" class="rn-local-video" autoplay playsinline muted title="Drag me"></video>
      <div id="rnParticipantsGrid" class="rn-participants-grid"></div>
      <button type="button" id="rnMinBtn" class="rn-min-btn" title="Minimize (Esc)">⌄</button>
      <div class="rn-call-info">
        <div class="rn-call-avatar-wrap" id="rnCallAvatarWrap">
          <span class="rn-pulse"></span><span class="rn-pulse rn-pulse2"></span>
          <div class="rn-call-avatar" id="rnCallAvatar">🎮</div>
        </div>
        <h3 id="rnCallTitle">Calling…</h3>
        <p id="rnCallSubtitle" class="rn-call-subtitle"></p>
        <p id="rnCallTimer" class="rn-call-timer"></p>
      </div>
      <div class="rn-call-controls">
        <button type="button" id="rnMuteBtn" class="rn-call-btn" title="Mute (M)">🎤</button>
        <button type="button" id="rnCameraBtn" class="rn-call-btn" title="Camera on/off (V)">📷</button>
        <button type="button" id="rnHangupBtn" class="rn-call-btn rn-hangup" title="Hang up">📞</button>
      </div>
      <div class="rn-mini-bar" id="rnMiniBar">
        <span class="rn-mini-name" id="rnMiniName"></span>
        <span class="rn-mini-timer" id="rnMiniTimer"></span>
        <button type="button" id="rnMiniMute" class="rn-mini-btn" title="Mute">🎤</button>
        <button type="button" id="rnMiniHang" class="rn-mini-btn rn-mini-hang" title="Hang up">📞</button>
      </div>
    `;
    document.body.appendChild(overlay);

    incomingBanner = document.createElement('div');
    incomingBanner.id = 'rnIncomingCall';
    incomingBanner.className = 'rn-incoming-call';
    incomingBanner.innerHTML = `
      <div class="rn-incoming-info">
        <span class="rn-incoming-avatar" id="rnIncomingAvatar">🎮</span>
        <div>
          <strong id="rnIncomingText">Incoming call</strong>
          <span class="rn-incoming-sub" id="rnIncomingSub"></span>
        </div>
      </div>
      <div class="rn-incoming-actions">
        <button type="button" id="rnDeclineBtn" class="rn-incoming-decline" title="Decline">✕</button>
        <button type="button" id="rnAcceptBtn" class="rn-incoming-accept" title="Accept">✓</button>
      </div>
    `;
    // Hidden by default. Relying on the stylesheet's off-screen slide-in
    // position left the banner's buttons peeking out at the top of the
    // screen on phones (notch / safe-area), even with no call ringing.
    incomingBanner.style.display = 'none';
    document.body.appendChild(incomingBanner);

    remoteVideoEl = document.getElementById('rnRemoteVideo');
    localVideoEl = document.getElementById('rnLocalVideo');
    participantsGridEl = document.getElementById('rnParticipantsGrid');
    callTitleEl = document.getElementById('rnCallTitle');
    callSubtitleEl = document.getElementById('rnCallSubtitle');
    callTimerEl = document.getElementById('rnCallTimer');
    muteBtn = document.getElementById('rnMuteBtn');
    cameraBtn = document.getElementById('rnCameraBtn');
    hangupBtn = document.getElementById('rnHangupBtn');
    incomingText = document.getElementById('rnIncomingText');
    acceptBtn = document.getElementById('rnAcceptBtn');
    declineBtn = document.getElementById('rnDeclineBtn');

    muteBtn.addEventListener('click', toggleMute);
    cameraBtn.addEventListener('click', toggleCamera);
    hangupBtn.addEventListener('click', hangUpWhicheverCall);
    acceptBtn.addEventListener('click', acceptIncoming);
    declineBtn.addEventListener('click', declineIncoming);
    wireCallExtras();
  }

  // The hang-up button is shared by both call types, but previously it only
  // ever tore down a 1:1 `call` — a room call was left with `roomCall` still
  // set (mic/camera still on, peer connections still open, server never
  // notified). That stuck `roomCall` then made every future startRoomCall /
  // startDMCall call silently no-op because of the `if (call || roomCall) return;`
  // guards — i.e. the call button "worked once" and never again.
  function hangUpWhicheverCall() {
    if (roomCall) leaveRoomCallLocally(true);
    else if (groupCall) leaveGroupCallLocally(true);
    else if (call) endCall(true);
  }

  function showOverlay(title, subtitle, avatar) {
    buildUI();
    document.getElementById('rnCallAvatar').textContent = avatar || '🎮';
    callTitleEl.textContent = title;
    callSubtitleEl.textContent = subtitle || '';
    callTimerEl.textContent = '';
    overlay.classList.add('active');
    overlay.classList.remove('rn-minimized', 'rn-remote-live');
    overlay.classList.toggle('rn-ringing', /^Calling/i.test(title || '') || /^Calling/i.test(subtitle || ''));
    overlay.dataset.kind = /video/i.test(subtitle || '') ? 'video' : 'voice';
  }

  function hideOverlay() {
    if (!overlay) return;
    overlay.classList.remove('active', 'rn-minimized', 'rn-remote-live', 'rn-ringing');
    clearSpeaking();
    exitGroupMode();
    ['left', 'top', 'right', 'bottom'].forEach(k => { localVideoEl.style[k] = ''; });
    [muteBtn, cameraBtn].forEach(b => b && b.classList.remove('rn-off'));
    muteBtn.textContent = '🎤';
    cameraBtn.textContent = '📷';
    const mm = document.getElementById('rnMiniMute');
    if (mm) mm.textContent = '🎤';
    remoteVideoEl.srcObject = null;
    localVideoEl.srcObject = null;
  }

  function showIncomingBanner(text, sub, avatar) {
    buildUI();
    if (suppressIncomingUI) return;
    document.getElementById('rnIncomingAvatar').textContent = avatar || '🎮';
    incomingText.textContent = text;
    document.getElementById('rnIncomingSub').textContent = sub || '';
    incomingBanner.style.display = 'flex';
    void incomingBanner.offsetWidth; // let the slide-in transition still play
    incomingBanner.classList.add('active');
  }

  function hideIncomingBanner() {
    if (!incomingBanner) return;
    incomingBanner.classList.remove('active');
    incomingBanner.style.display = 'none';
  }

  let timerInterval = null;
  function startTimer() {
    const start = Date.now();
    if (overlay) overlay.classList.remove('rn-ringing');
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      const secs = Math.floor((Date.now() - start) / 1000);
      const m = Math.floor(secs / 60);
      const s = (secs % 60).toString().padStart(2, '0');
      if (callTimerEl) callTimerEl.textContent = `${m}:${s}`;
    }, 1000);
  }
  function stopTimer() {
    clearInterval(timerInterval);
    timerInterval = null;
  }

  /* -----------------------------------------------------------
     CALL EXTRAS (UI only — no signaling changes)
       • speaking rings (Discord green ring around whoever is talking)
       • click a tile to spotlight it, click again to go back to the grid
       • minimize the call to a floating card so you can keep using the app
       • draggable self-view, keyboard shortcuts (M mute, V camera, Esc minimize)
  ----------------------------------------------------------- */
  function hueFrom(str) {
    let h = 0;
    String(str).split('').forEach((c) => { h = (h * 31 + c.charCodeAt(0)) % 360; });
    return h;
  }

  const speakingWatchers = [];
  let speakingTimer = null;

  function watchSpeaking(stream, el) {
    if (!stream || !el || !stream.getAudioTracks().length) return;
    if (el.__rnWatched === stream) return;
    const ac = getAudioCtx();
    if (!ac) return;
    unwatchSpeaking(el);
    try {
      const src = ac.createMediaStreamSource(stream);
      const analyser = ac.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.6;
      src.connect(analyser); // analysis only — never connected to the speakers
      speakingWatchers.push({ el, src, analyser, data: new Uint8Array(analyser.frequencyBinCount), last: 0 });
      el.__rnWatched = stream;
    } catch (err) { /* speaking rings are cosmetic; ignore */ }
    if (!speakingTimer) speakingTimer = setInterval(pollSpeaking, 110);
  }

  function unwatchSpeaking(el) {
    const i = speakingWatchers.findIndex((w) => w.el === el);
    if (i >= 0) {
      try { speakingWatchers[i].src.disconnect(); } catch (err) { /* ignore */ }
      speakingWatchers.splice(i, 1);
    }
    if (el) { el.classList.remove('rn-speaking'); el.__rnWatched = null; }
    if (!speakingWatchers.length && speakingTimer) {
      clearInterval(speakingTimer);
      speakingTimer = null;
    }
  }

  function clearSpeaking() {
    speakingWatchers.slice().forEach((w) => unwatchSpeaking(w.el));
  }

  function pollSpeaking() {
    const now = Date.now();
    speakingWatchers.forEach((w) => {
      w.analyser.getByteFrequencyData(w.data);
      let sum = 0;
      for (let i = 2; i < 40; i++) sum += w.data[i];
      if (sum / 38 > 22) w.last = now;
      w.el.classList.toggle('rn-speaking', now - w.last < 350);
    });
  }

  function handleRemoteStream(stream) {
    remoteVideoEl.srcObject = stream;
    overlay.classList.toggle('rn-remote-live', stream.getVideoTracks().length > 0);
    watchSpeaking(stream, document.getElementById('rnCallAvatarWrap'));
  }

  function togglePin(tile) {
    if (!participantsGridEl) return;
    const wasPinned = tile.classList.contains('rn-pinned');
    participantsGridEl.querySelectorAll('.rn-pinned').forEach((t) => t.classList.remove('rn-pinned'));
    if (!wasPinned) tile.classList.add('rn-pinned');
    participantsGridEl.classList.toggle('rn-has-pin', !wasPinned);
  }

  function wireCallExtras() {
    const setMin = (v) => overlay.classList.toggle('rn-minimized', v);
    const isMin = () => overlay.classList.contains('rn-minimized');

    document.getElementById('rnMinBtn').addEventListener('click', () => setMin(true));
    overlay.addEventListener('click', (e) => { if (isMin() && !e.target.closest('button')) setMin(false); });
    document.getElementById('rnMiniMute').addEventListener('click', (e) => { e.stopPropagation(); toggleMute(); });
    document.getElementById('rnMiniHang').addEventListener('click', (e) => { e.stopPropagation(); hangUpWhicheverCall(); });

    // Mirror the title + timer into the minimized bar.
    const miniName = document.getElementById('rnMiniName');
    const miniTimer = document.getElementById('rnMiniTimer');
    const mirror = () => {
      miniName.textContent = callTitleEl.textContent;
      miniTimer.textContent = callTimerEl.textContent;
    };
    const mo = new MutationObserver(mirror);
    [callTitleEl, callTimerEl].forEach((el) => mo.observe(el, { childList: true, characterData: true, subtree: true }));

    document.addEventListener('keydown', (e) => {
      if (!overlay.classList.contains('active')) return;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (/^(input|textarea|select)$/i.test(tag)) return;
      if (e.key === 'm' || e.key === 'M') toggleMute();
      else if (e.key === 'v' || e.key === 'V') toggleCamera();
      else if (e.key === 'Escape') setMin(!isMin());
    });

    // Draggable self-view (1:1 video calls).
    let drag = null;
    localVideoEl.addEventListener('pointerdown', (e) => {
      const r = localVideoEl.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      localVideoEl.setPointerCapture(e.pointerId);
    });
    localVideoEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const x = Math.min(Math.max(0, e.clientX - drag.dx), window.innerWidth - localVideoEl.offsetWidth);
      const y = Math.min(Math.max(0, e.clientY - drag.dy), window.innerHeight - localVideoEl.offsetHeight);
      Object.assign(localVideoEl.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
    });
    const endDrag = () => { drag = null; };
    localVideoEl.addEventListener('pointerup', endDrag);
    localVideoEl.addEventListener('pointercancel', endDrag);
  }

  /* -----------------------------------------------------------
     PARTICIPANT GRID (room + ad-hoc group calls) — WhatsApp-style
     mosaic. Everyone in the call, including you, gets an equal-size
     tile: their own video if the call is video and their camera's on,
     otherwise an avatar. The grid shape adapts to the participant
     count via the [data-count] CSS selectors in Calls.css.
  ----------------------------------------------------------- */
  function enterGroupMode() {
    overlay.classList.add('rn-group-mode');
    if (participantsGridEl) participantsGridEl.innerHTML = '';
  }

  function exitGroupMode() {
    if (overlay) overlay.classList.remove('rn-group-mode');
    clearSpeaking();
    if (participantsGridEl) { participantsGridEl.classList.remove('rn-has-pin'); participantsGridEl.innerHTML = ''; }
  }

  // Builds one tile's DOM once; renderParticipantsGrid() then just updates
  // its video/avatar visibility on every call rather than rebuilding it,
  // so a peer's video doesn't flicker/reset every time anyone else's
  // stream changes.
  function makeTile(username, avatar, isLocal) {
    const tile = document.createElement('div');
    tile.className = 'rn-tile';
    tile.style.setProperty('--hue', String(hueFrom(username || 'Player')));
    tile.title = 'Click to spotlight';
    tile.addEventListener('click', () => togglePin(tile));

    const video = document.createElement('video');
    video.className = 'rn-tile-video';
    video.autoplay = true;
    video.playsInline = true;
    if (isLocal) video.muted = true; // never echo your own mic back to yourself
    tile.appendChild(video);

    const avatarEl = document.createElement('div');
    avatarEl.className = 'rn-tile-avatar';
    avatarEl.textContent = avatar || '🎮';
    tile.appendChild(avatarEl);

    const label = document.createElement('div');
    label.className = 'rn-tile-label';
    const nameEl = document.createElement('span');
    nameEl.className = 'rn-tile-name';
    nameEl.textContent = isLocal ? 'You' : (username || 'Player');
    label.appendChild(nameEl);
    const micOffEl = document.createElement('span');
    micOffEl.className = 'rn-tile-mic-off';
    micOffEl.textContent = '🔇';
    micOffEl.style.display = 'none';
    label.appendChild(micOffEl);
    tile.appendChild(label);

    return { tile, video, avatarEl, micOffEl };
  }

  function updateTileMedia(refs, stream, showVideo) {
    if (refs.video.srcObject !== stream) refs.video.srcObject = stream || null;
    refs.video.style.display = showVideo ? 'block' : 'none';
    refs.avatarEl.style.display = showVideo ? 'none' : 'flex';
  }

  function renderParticipantsGrid(callObj) {
    if (!participantsGridEl || !callObj) return;

    // Local tile — created once, reused for the life of the call.
    if (!callObj.localTile) {
      callObj.localTile = makeTile(ctx.getMyUsername(), ctx.getMyAvatar(), true);
      participantsGridEl.appendChild(callObj.localTile.tile);
    }
    const localVideoTrack = callObj.localStream.getVideoTracks()[0];
    updateTileMedia(
      callObj.localTile,
      callObj.type === 'video' ? callObj.localStream : null,
      callObj.type === 'video' && !!(localVideoTrack && localVideoTrack.enabled)
    );
    const localAudioTrack = callObj.localStream.getAudioTracks()[0];
    callObj.localTile.micOffEl.style.display = (localAudioTrack && !localAudioTrack.enabled) ? 'inline' : 'none';

    // One tile per remote peer.
    callObj.peers.forEach((peer) => {
      if (!peer.tileRefs) {
        peer.tileRefs = makeTile(peer.username, peer.avatar, false);
        participantsGridEl.appendChild(peer.tileRefs.tile);
      }
      const videoTrack = peer.stream && peer.stream.getVideoTracks()[0];
      updateTileMedia(
        peer.tileRefs,
        peer.stream,
        callObj.type === 'video' && !!(videoTrack && videoTrack.enabled)
      );
    });

    watchSpeaking(callObj.localStream, callObj.localTile.tile);
    callObj.peers.forEach((p) => { if (p.tileRefs && p.stream) watchSpeaking(p.stream, p.tileRefs.tile); });

    const total = callObj.peers.size + 1;
    participantsGridEl.style.setProperty('--n', String(Math.max(1, total - 1)));
    participantsGridEl.dataset.count = total > 9 ? 'many' : String(total);
    callSubtitleEl.textContent = `${total} in call`;
  }

  // Called right before a peer is removed from callObj.peers, so its tile
  // leaves the grid instead of sitting there frozen on the last frame.
  function removePeerTile(peer) {
    if (peer && peer.tileRefs && peer.tileRefs.tile.parentNode) {
      unwatchSpeaking(peer.tileRefs.tile);
      if (peer.tileRefs.tile.classList.contains('rn-pinned') && participantsGridEl) {
        participantsGridEl.classList.remove('rn-has-pin');
      }
      peer.tileRefs.tile.parentNode.removeChild(peer.tileRefs.tile);
    }
  }

  /* -----------------------------------------------------------
     MEDIA + PEER CONNECTION HELPERS
  ----------------------------------------------------------- */
  async function getLocalStream(type) {
    const constraints = type === 'video'
      ? { audio: true, video: { width: { ideal: 640 }, height: { ideal: 480 } } }
      : { audio: true, video: false };
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  // `onFailed` fires once if ICE never reaches "connected"/"completed"
  // within CONNECT_TIMEOUT_MS, or if it explicitly reaches "failed"/
  // "disconnected" and stays there — this is what makes a dead call (rings,
  // then silently hangs forever with STUN-only + both sides behind NAT)
  // show up as an actual error instead of nothing happening.
  const CONNECT_TIMEOUT_MS = 20000;

  function makePeerConnection(onIceCandidate, onTrack, onFailed) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pc.onicecandidate = (e) => {
      if (e.candidate) onIceCandidate(e.candidate);
    };
    pc.ontrack = (e) => onTrack(e.streams[0]);

    let settled = false;
    const connectTimeout = setTimeout(() => {
      if (settled) return;
      const state = pc.iceConnectionState;
      if (state !== 'connected' && state !== 'completed') {
        console.warn('[calls] ICE never connected within timeout (state: ' + state + '). Likely needs a TURN server — see ICE_SERVERS at the top of calls.js.');
        settled = true;
        if (onFailed) onFailed('timeout');
      }
    }, CONNECT_TIMEOUT_MS);

    pc.oniceconnectionstatechange = () => {
      console.log('[calls] ICE connection state:', pc.iceConnectionState);
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        settled = true;
        clearTimeout(connectTimeout);
      } else if (pc.iceConnectionState === 'failed') {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimeout);
          if (onFailed) onFailed('failed');
        }
      }
    };

    return pc;
  }

  function toggleMute() {
    const stream = call ? call.localStream : (roomCall ? roomCall.localStream : (groupCall ? groupCall.localStream : null));
    if (!stream) return;
    stream.getAudioTracks().forEach(t => {
      t.enabled = !t.enabled;
      muteBtn.textContent = t.enabled ? '🎤' : '🔇';
      muteBtn.classList.toggle('rn-off', !t.enabled);
      const mm = document.getElementById('rnMiniMute');
      if (mm) mm.textContent = muteBtn.textContent;
    });
    if (roomCall) renderParticipantsGrid(roomCall);
    else if (groupCall) renderParticipantsGrid(groupCall);
  }

  function toggleCamera() {
    const stream = call ? call.localStream : (roomCall ? roomCall.localStream : (groupCall ? groupCall.localStream : null));
    if (!stream) return;
    const tracks = stream.getVideoTracks();
    if (!tracks.length) return;
    tracks.forEach(t => {
      t.enabled = !t.enabled;
      cameraBtn.textContent = t.enabled ? '📷' : '🚫';
      cameraBtn.classList.toggle('rn-off', !t.enabled);
    });
    if (roomCall) renderParticipantsGrid(roomCall);
    else if (groupCall) renderParticipantsGrid(groupCall);
  }

  /* -----------------------------------------------------------
     1:1 CALLS (Contacts page)
  ----------------------------------------------------------- */
  function generateCallId() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('call-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  }

  // The Nexus AI is a bot, not a person: never allow calls to/with it
  function isAiRoom(r) { return String(r || '').indexOf('nexus-ai') === 0; }

  async function startDMCall(toUserId, toUsername, toAvatar, type) {
    if (isAiRoom(toUserId) || /^nexus ai$/i.test(String(toUsername || '').replace(/^\S*\s/, ''))) return;
    if (!socket || call || roomCall) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Calling needs microphone/camera access, and this browser doesn't support it.");
      return;
    }

    const callId = generateCallId();
    let localStream;
    try {
      localStream = await getLocalStream(type);
    } catch (err) {
      alert('Microphone/camera access was blocked. Allow it in your browser settings to make calls.');
      return;
    }

    const pc = makePeerConnection(
      (candidate) => socket.emit('call:signal', { toUserId, callId, data: { kind: 'candidate', candidate } }),
      (stream) => { handleRemoteStream(stream); },
      () => {
        if (call && call.callId === callId) {
          alert("Call couldn't connect — this usually means a TURN server is needed for one of your networks. See the note at the top of calls.js.");
          endCall(true);
        }
      }
    );
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    call = { callId, type, peerUserId: String(toUserId), peerUsername: toUsername, peerAvatar: toAvatar, pc, localStream, direction: 'outgoing' };

    showOverlay(`Calling ${toUsername}…`, type === 'video' ? 'Video call' : 'Voice call', toAvatar);
    localVideoEl.srcObject = type === 'video' ? localStream : null;
    localVideoEl.style.display = type === 'video' ? 'block' : 'none';
    cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';

    socket.emit('call:invite', { toUserId, callId, type });
    startRingback();

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit('call:signal', { toUserId, callId, data: { kind: 'offer', sdp: offer } });
  }

  function handleCallInvite({ callId, type, fromUserId, fromUsername, fromAvatar } = {}) {
    if (incomingInvite && incomingInvite.callId === callId) return; // duplicate (live + replay)
    if (call && call.callId === callId) return;
    if (call || roomCall) {
      // Already on a call — auto-decline, same as a busy signal.
      socket.emit('call:decline', { toUserId: fromUserId, callId });
      return;
    }
    incomingInvite = { callId, type, fromUserId: String(fromUserId), fromUsername, fromAvatar };
    showIncomingBanner(`${fromUsername || 'Someone'} is calling…`, type === 'video' ? 'Video call' : 'Voice call', fromAvatar);
    startIncomingRingtone();
  }

  async function acceptIncoming() {
    if (!incomingInvite) return;
    const { callId, type, fromUserId, fromUsername, fromAvatar, pendingOfferData, pendingCandidates } = incomingInvite;
    incomingInvite = null;
    hideIncomingBanner();
    stopIncomingRingtone();

    let localStream;
    try {
      localStream = await getLocalStream(type);
    } catch (err) {
      alert('Microphone/camera access was blocked. Allow it in your browser settings to answer calls.');
      socket.emit('call:decline', { toUserId: fromUserId, callId });
      return;
    }

    const pc = makePeerConnection(
      (candidate) => socket.emit('call:signal', { toUserId: fromUserId, callId, data: { kind: 'candidate', candidate } }),
      (stream) => { handleRemoteStream(stream); },
      () => {
        if (call && call.callId === callId) {
          alert("Call couldn't connect — this usually means a TURN server is needed for one of your networks. See the note at the top of calls.js.");
          endCall(true);
        }
      }
    );
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    call = { callId, type, peerUserId: fromUserId, peerUsername: fromUsername, peerAvatar: fromAvatar, pc, localStream, direction: 'incoming' };

    showOverlay(fromUsername || 'Player', type === 'video' ? 'Video call' : 'Voice call', fromAvatar);
    localVideoEl.srcObject = type === 'video' ? localStream : null;
    localVideoEl.style.display = type === 'video' ? 'block' : 'none';
    cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';
    startTimer();

    // The caller's offer may have arrived (and been stashed) before we
    // finished getting camera/mic access and setting up our side.
    if (pendingOfferData) {
      await pc.setRemoteDescription(new RTCSessionDescription(pendingOfferData));
      flushQueuedCandidates(call);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('call:signal', { toUserId: fromUserId, callId, data: { kind: 'answer', sdp: answer } });
      (pendingCandidates || []).forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
    }
  }

  function declineIncoming() {
    if (!incomingInvite) return;
    socket.emit('call:decline', { toUserId: incomingInvite.fromUserId, callId: incomingInvite.callId });
    incomingInvite = null;
    hideIncomingBanner();
    stopIncomingRingtone();
  }

  async function handleCallSignal({ callId, data, fromUserId } = {}) {
    if (!call || call.callId !== callId) {
      // Offer/candidates arrived before Accept finished setting up the peer
      // connection — stash them so acceptIncoming() can replay them once ready.
      if (incomingInvite && incomingInvite.callId === callId) {
        if (data.kind === 'offer') incomingInvite.pendingOfferData = data.sdp;
        if (data.kind === 'candidate') {
          incomingInvite.pendingCandidates = incomingInvite.pendingCandidates || [];
          incomingInvite.pendingCandidates.push(data.candidate);
        }
      }
      return;
    }

    try {
      if (data.kind === 'offer') {
        await call.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(call);
        const answer = await call.pc.createAnswer();
        await call.pc.setLocalDescription(answer);
        socket.emit('call:signal', { toUserId: fromUserId, callId, data: { kind: 'answer', sdp: answer } });
      } else if (data.kind === 'answer') {
        await call.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(call);
        stopRingback();
        startTimer();
      } else if (data.kind === 'candidate') {
        // If the remote description isn't applied yet, addIceCandidate()
        // throws and the old code just swallowed that error — losing the
        // candidate for good. Queuing it here instead means it gets added
        // the moment the offer/answer above finishes, so a candidate that
        // arrives early no longer just vanishes.
        if (call.pc.remoteDescription) {
          await call.pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
        } else {
          call.queuedCandidates = call.queuedCandidates || [];
          call.queuedCandidates.push(data.candidate);
        }
      }
    } catch (err) {
      console.error('Call signal error:', err);
    }
  }

  function flushQueuedCandidates(callObj) {
    if (!callObj.queuedCandidates || !callObj.queuedCandidates.length) return;
    const queued = callObj.queuedCandidates;
    callObj.queuedCandidates = [];
    queued.forEach((c) => callObj.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
  }

  function endCall(notifyPeer) {
    stopRingback();
    if (call) {
      if (notifyPeer && socket) socket.emit('call:end', { toUserId: call.peerUserId, callId: call.callId });
      if (call.localStream) call.localStream.getTracks().forEach(t => t.stop());
      if (call.pc) call.pc.close();
      call = null;
    }
    stopTimer();
    hideOverlay();
  }

  function handleCallEnded({ callId } = {}) {
    if (call && call.callId === callId) endCall(false);
    if (incomingInvite && incomingInvite.callId === callId) {
      incomingInvite = null;
      hideIncomingBanner();
      stopIncomingRingtone();
    }
  }

  function handleCallCancelled({ callId, reason } = {}) {
    let hadIncoming = false;
    if (incomingInvite && incomingInvite.callId === callId) { incomingInvite = null; hadIncoming = true; }
    if (incomingRoomInvite && incomingRoomInvite.callId === callId) { incomingRoomInvite = null; hadIncoming = true; }
    if (incomingGroupInvite && incomingGroupInvite.callId === callId) { incomingGroupInvite = null; hadIncoming = true; }
    if (hadIncoming) {
      hideIncomingBanner();
      stopIncomingRingtone();
    }
    // Caller side: nobody answered within 30s.
    if (call && call.callId === callId && call.direction === 'outgoing' && reason === 'timeout') {
      alert(`${call.peerUsername || 'They'} didn't answer.`);
      endCall(false);
    }
    if (window.__pendingPushCall && window.__pendingPushCall.callId === callId) window.__pendingPushCall = null;
  }

  function handleCallDeclined({ callId } = {}) {
    if (call && call.callId === callId) {
      alert(`${call.peerUsername || 'They'} declined the call.`);
      endCall(false);
    }
  }

  /* -----------------------------------------------------------
     GROUP / ROOM CALLS (Chat page)
  ----------------------------------------------------------- */
  async function startRoomCall(room, roomName, type) {
    if (isAiRoom(room)) return; // can't call the AI
    if (!socket || call || roomCall) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Calling needs microphone/camera access, and this browser doesn't support it.");
      return;
    }

    let localStream;
    try {
      localStream = await getLocalStream(type);
    } catch (err) {
      alert('Microphone/camera access was blocked. Allow it in your browser settings to make calls.');
      return;
    }

    const callId = generateCallId();
    roomCall = { callId, room, roomName, type, localStream, peers: new Map() };

    showOverlay(roomName, type === 'video' ? 'Video call' : 'Voice call', '🎮');
    enterGroupMode();
    cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';
    startTimer();
    renderParticipantsGrid(roomCall);

    socket.emit('roomcall:start', { room, callId, type });
    socket.emit('roomcall:join', { room, callId });
    startRingback();
  }

  function joinRoomCall(room, roomName, callId, type) {
    if (call || roomCall) return;
    (async () => {
      let localStream;
      try {
        localStream = await getLocalStream(type);
      } catch (err) {
        alert('Microphone/camera access was blocked. Allow it in your browser settings to join calls.');
        return;
      }
      roomCall = { callId, room, roomName, type, localStream, peers: new Map() };
      showOverlay(roomName, type === 'video' ? 'Video call' : 'Voice call', '🎮');
      enterGroupMode();
      cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';
      startTimer();
      renderParticipantsGrid(roomCall);
      socket.emit('roomcall:join', { room, callId });
    })();
  }

  function makeRoomPeer(peerUserId, peerEntry) {
    const pc = makePeerConnection(
      (candidate) => socket.emit('roomcall:signal', { room: roomCall.room, callId: roomCall.callId, toUserId: peerUserId, data: { kind: 'candidate', candidate } }),
      (stream) => { peerEntry.stream = stream; renderRoomRemote(); },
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
    );
    roomCall.localStream.getTracks().forEach(track => pc.addTrack(track, roomCall.localStream));
    return pc;
  }

  // Renders every participant's own tile in the grid — replaces the old
  // "pick whichever peer sent media most recently into one video element"
  // approach, which meant only one person was ever visible at a time.
  function renderRoomRemote() {
    if (!roomCall) return;
    renderParticipantsGrid(roomCall);
  }

  async function handleRoomCallParticipants({ room, callId, participants } = {}) {
    if (!roomCall || roomCall.room !== room || roomCall.callId !== callId) return;
    for (const p of participants) {
      if (roomCall.peers.has(p.userId)) continue;
      const peerEntry = { pc: null, username: p.username, avatar: p.avatar, stream: null };
      peerEntry.pc = makeRoomPeer(p.userId, peerEntry);
      roomCall.peers.set(p.userId, peerEntry);
      const offer = await peerEntry.pc.createOffer();
      await peerEntry.pc.setLocalDescription(offer);
      socket.emit('roomcall:signal', { room, callId, toUserId: p.userId, data: { kind: 'offer', sdp: offer } });
    }
    if (roomCall.peers.size > 0) stopRingback();
    renderRoomRemote();
  }

  function handleRoomPeerJoined({ room, callId, userId } = {}) {
    if (!roomCall || roomCall.room !== room || roomCall.callId !== callId) return;
    if (roomCall.peers.has(userId)) return;
    // Wait for them to send us an offer — handled in handleRoomCallSignal.
    renderRoomRemote();
  }

  async function handleRoomCallSignal({ room, callId, data, fromUserId } = {}) {
    if (!roomCall || roomCall.room !== room || roomCall.callId !== callId) return;

    let peer = roomCall.peers.get(fromUserId);
    if (!peer) {
      peer = { pc: null, username: '', avatar: '', stream: null };
      peer.pc = makeRoomPeer(fromUserId, peer);
      roomCall.peers.set(fromUserId, peer);
    }

    try {
      if (data.kind === 'offer') {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        socket.emit('roomcall:signal', { room, callId, toUserId: fromUserId, data: { kind: 'answer', sdp: answer } });
      } else if (data.kind === 'answer') {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(peer);
      } else if (data.kind === 'candidate') {
        if (peer.pc.remoteDescription) {
          await peer.pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
        } else {
          peer.queuedCandidates = peer.queuedCandidates || [];
          peer.queuedCandidates.push(data.candidate);
        }
      }
    } catch (err) {
      console.error('Room call signal error:', err);
    }
  }

  function handleRoomPeerLeft({ room, callId, userId } = {}) {
    if (!roomCall || roomCall.room !== room || roomCall.callId !== callId) return;
    const peer = roomCall.peers.get(userId);
    if (peer) {
      if (peer.pc) peer.pc.close();
      removePeerTile(peer);
      roomCall.peers.delete(userId);
    }
    renderRoomRemote();
  }

  function leaveRoomCallLocally(notifyServer) {
    if (!roomCall) return;
    stopRingback();
    if (notifyServer && socket) socket.emit('roomcall:leave', { room: roomCall.room, callId: roomCall.callId });
    roomCall.peers.forEach(p => p.pc && p.pc.close());
    if (roomCall.localStream) roomCall.localStream.getTracks().forEach(t => t.stop());
    roomCall = null;
    stopTimer();
    hideOverlay();
  }

  function handleRoomCallIncoming({ room, roomName, callId, type, fromUsername } = {}) {
    if (incomingRoomInvite && incomingRoomInvite.callId === callId) return; // duplicate
    if (roomCall && roomCall.callId === callId) return;
    if (call || roomCall) return; // already busy
    incomingRoomInvite = { room, roomName: roomName || room, callId, type, fromUsername };
    showIncomingBanner(`${fromUsername || 'Someone'} started a ${type} call`, 'Tap to join', '🎮');
    startIncomingRingtone();
  }

  /* -----------------------------------------------------------
     AD-HOC GROUP CALLS (Contacts page) — pick several contacts and call
     them all at once, like starting a new group call in WhatsApp. Uses
     the exact same small-mesh approach as room calls (everyone connects
     directly to everyone else), just without a "room" — participants are
     whoever accepted the invite for this callId.
  ----------------------------------------------------------- */
  async function startGroupCall(participantIds, type) {
    if (!socket || call || roomCall || groupCall) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert("Calling needs microphone/camera access, and this browser doesn't support it.");
      return;
    }
    const calleeIds = (participantIds || []).map(String).filter(Boolean);
    if (!calleeIds.length) return;

    let localStream;
    try {
      localStream = await getLocalStream(type);
    } catch (err) {
      alert('Microphone/camera access was blocked. Allow it in your browser settings to make calls.');
      return;
    }

    const callId = generateCallId();
    groupCall = { callId, type, localStream, peers: new Map(), invitedIds: calleeIds };

    showOverlay('Group call', `Calling ${calleeIds.length} ${calleeIds.length === 1 ? 'person' : 'people'}…`, '👥');
    enterGroupMode();
    cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';
    renderParticipantsGrid(groupCall);

    socket.emit('groupcall:invite', { calleeIds, callId, type });
    socket.emit('groupcall:join', { callId });
    startRingback();
  }

  function makeGroupPeer(peerUserId, peerEntry) {
    const pc = makePeerConnection(
      (candidate) => socket.emit('groupcall:signal', { callId: groupCall.callId, toUserId: peerUserId, data: { kind: 'candidate', candidate } }),
      (stream) => { peerEntry.stream = stream; renderGroupRemote(); },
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
    );
    groupCall.localStream.getTracks().forEach(track => pc.addTrack(track, groupCall.localStream));
    return pc;
  }

  // Renders every participant's own tile in the grid — same approach as
  // renderRoomRemote, replacing the old single-video "whoever's loudest"
  // behavior.
  function renderGroupRemote() {
    if (!groupCall) return;
    renderParticipantsGrid(groupCall);
  }

  async function handleGroupCallParticipants({ callId, participants } = {}) {
    if (!groupCall || groupCall.callId !== callId) return;
    for (const p of participants) {
      if (groupCall.peers.has(p.userId)) continue;
      const peerEntry = { pc: null, username: p.username, avatar: p.avatar, stream: null };
      peerEntry.pc = makeGroupPeer(p.userId, peerEntry);
      groupCall.peers.set(p.userId, peerEntry);
      const offer = await peerEntry.pc.createOffer();
      await peerEntry.pc.setLocalDescription(offer);
      socket.emit('groupcall:signal', { callId, toUserId: p.userId, data: { kind: 'offer', sdp: offer } });
    }
    if (groupCall.peers.size > 0) stopRingback();
    renderGroupRemote();
  }

  function handleGroupPeerJoined({ callId, userId } = {}) {
    if (!groupCall || groupCall.callId !== callId) return;
    if (groupCall.peers.has(userId)) return;
    stopRingback();
    // Wait for their offer — handled in handleGroupCallSignal.
    renderGroupRemote();
  }

  async function handleGroupCallSignal({ callId, data, fromUserId } = {}) {
    if (!groupCall || groupCall.callId !== callId) return;

    let peer = groupCall.peers.get(fromUserId);
    if (!peer) {
      peer = { pc: null, username: '', avatar: '', stream: null };
      peer.pc = makeGroupPeer(fromUserId, peer);
      groupCall.peers.set(fromUserId, peer);
    }

    try {
      if (data.kind === 'offer') {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        socket.emit('groupcall:signal', { callId, toUserId: fromUserId, data: { kind: 'answer', sdp: answer } });
      } else if (data.kind === 'answer') {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        flushQueuedCandidates(peer);
      } else if (data.kind === 'candidate') {
        if (peer.pc.remoteDescription) {
          await peer.pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
        } else {
          peer.queuedCandidates = peer.queuedCandidates || [];
          peer.queuedCandidates.push(data.candidate);
        }
      }
    } catch (err) {
      console.error('Group call signal error:', err);
    }
  }

  function handleGroupPeerLeft({ callId, userId } = {}) {
    if (!groupCall || groupCall.callId !== callId) return;
    const peer = groupCall.peers.get(userId);
    if (peer) {
      if (peer.pc) peer.pc.close();
      removePeerTile(peer);
      groupCall.peers.delete(userId);
    }
    renderGroupRemote();
  }

  function leaveGroupCallLocally(notifyServer) {
    if (!groupCall) return;
    stopRingback();
    if (notifyServer && socket) socket.emit('groupcall:leave', { callId: groupCall.callId });
    groupCall.peers.forEach(p => p.pc && p.pc.close());
    if (groupCall.localStream) groupCall.localStream.getTracks().forEach(t => t.stop());
    groupCall = null;
    stopTimer();
    hideOverlay();
  }

  function handleGroupCallInvite({ callId, type, fromUserId, fromUsername, fromAvatar, participantCount } = {}) {
    if (incomingGroupInvite && incomingGroupInvite.callId === callId) return; // duplicate
    if (groupCall && groupCall.callId === callId) return;
    if (call || roomCall || groupCall) {
      // Already on a call — auto-decline, same as a busy signal.
      socket.emit('groupcall:decline', { callId });
      return;
    }
    incomingGroupInvite = { callId, type, fromUserId: String(fromUserId), fromUsername, fromAvatar };
    const countNote = participantCount > 1 ? ` (+${participantCount - 1} more)` : '';
    showIncomingBanner(`${fromUsername || 'Someone'} started a group call${countNote}`, 'Tap to join', fromAvatar || '👥');
    startIncomingRingtone();
  }

  function handleGroupCallDeclined({ callId, byUserId } = {}) {
    if (groupCall && groupCall.callId === callId) {
      const peer = groupCall.peers.get(byUserId);
      // Not fatal to the call — others may still be joining/in it — just
      // a quiet console note rather than interrupting with an alert.
      console.log('[calls] a group call invite was declined:', byUserId, peer ? peer.username : '');
    }
  }

  function joinGroupCall(callId, type) {
    if (call || roomCall || groupCall) return;
    (async () => {
      let localStream;
      try {
        localStream = await getLocalStream(type);
      } catch (err) {
        alert('Microphone/camera access was blocked. Allow it in your browser settings to join calls.');
        socket.emit('groupcall:decline', { callId });
        return;
      }
      groupCall = { callId, type, localStream, peers: new Map(), invitedIds: [] };
      showOverlay('Group call', type === 'video' ? 'Video call' : 'Voice call', '👥');
      enterGroupMode();
      cameraBtn.style.display = type === 'video' ? 'inline-flex' : 'none';
      startTimer();
      renderParticipantsGrid(groupCall);
      socket.emit('groupcall:join', { callId });
    })();
  }

  /* -----------------------------------------------------------
     Native Android hooks.
     - nativeAcceptCall : user tapped Accept on the native call screen / the
       notification's Answer button. The invite may still be on its way from
       the server (app was asleep), so wait up to 45s for it, then accept.
     - nativeDeclineCall: the native side already told the server; just
       clear the local banner/ringtone WITHOUT emitting again.
  ----------------------------------------------------------- */
  let nativeAcceptTimer = null;
  // With a callId, only match that exact call (so a different ringing call is
  // never accepted by mistake); without one, match whatever is ringing.
  function hasIncomingInvite(callId) {
    if (callId) {
      return !!((incomingInvite && incomingInvite.callId === callId) ||
                (incomingRoomInvite && incomingRoomInvite.callId === callId) ||
                (incomingGroupInvite && incomingGroupInvite.callId === callId));
    }
    return !!(incomingInvite || incomingRoomInvite || incomingGroupInvite);
  }
  function acceptWhenInviteArrives(callId) {
    // the same Answer tap can arrive twice (native bridge + deep link): handle it once
    if (callId && callId === lastAutoAcceptId) return;
    lastAutoAcceptId = callId || '';
    if (hasIncomingInvite(callId)) { acceptWhicheverIncoming(); return; }
    if (call || roomCall || groupCall) return; // already on a call
    clearInterval(nativeAcceptTimer);
    suppressIncomingUI = true; // user already tapped Answer: no second Accept/Decline banner or ringtone
    const started = Date.now();
    nativeAcceptTimer = setInterval(() => {
      if (hasIncomingInvite(callId)) {
        clearInterval(nativeAcceptTimer);
        suppressIncomingUI = false;
        acceptWhicheverIncoming();
      } else if (Date.now() - started > 45000) {
        clearInterval(nativeAcceptTimer);
        suppressIncomingUI = false;
      }
    }, 250);
  }
  function clearIncomingLocally() {
    clearInterval(nativeAcceptTimer);
    suppressIncomingUI = false;
    incomingInvite = null;
    incomingRoomInvite = null;
    incomingGroupInvite = null;
    hideIncomingBanner();
    stopIncomingRingtone();
  }
  window.addEventListener('nativeAcceptCall', (e) => acceptWhenInviteArrives(e && e.detail && e.detail.callId));
  window.addEventListener('nativeDeclineCall', clearIncomingLocally);
  window.addEventListener('remix:push-call', (e) => {
    if (e && e.detail && e.detail.accept) acceptWhenInviteArrives(e.detail.callId);
  });

  /* -----------------------------------------------------------
     Wire the shared Accept/Decline banner to whichever kind of
     invite is currently pending (1:1, room, or ad-hoc group).
  ----------------------------------------------------------- */
  const originalAccept = acceptIncoming;
  function acceptWhicheverIncoming() {
    if (incomingInvite) { acceptIncoming(); return; }
    if (incomingRoomInvite) {
      stopIncomingRingtone();
      const { room, roomName, callId, type } = incomingRoomInvite;
      incomingRoomInvite = null;
      hideIncomingBanner();
      joinRoomCall(room, roomName, callId, type);
      return;
    }
    if (incomingGroupInvite) {
      stopIncomingRingtone();
      const { callId, type } = incomingGroupInvite;
      incomingGroupInvite = null;
      hideIncomingBanner();
      joinGroupCall(callId, type);
    }
  }
  function declineWhicheverIncoming() {
    if (incomingInvite) { declineIncoming(); return; }
    if (incomingRoomInvite) {
      stopIncomingRingtone();
      incomingRoomInvite = null;
      hideIncomingBanner();
      return;
    }
    if (incomingGroupInvite) {
      stopIncomingRingtone();
      if (socket) socket.emit('groupcall:decline', { callId: incomingGroupInvite.callId });
      incomingGroupInvite = null;
      hideIncomingBanner();
    }
  }

  /* -----------------------------------------------------------
     PUBLIC API
  ----------------------------------------------------------- */
  function init(socketInstance, context) {
    socket = socketInstance;
    ctx = Object.assign(ctx, context || {});
    buildUI();

    // Re-wire the buttons now that the "whichever" handlers exist.
    acceptBtn.removeEventListener('click', originalAccept);
    acceptBtn.addEventListener('click', acceptWhicheverIncoming);
    declineBtn.removeEventListener('click', declineIncoming);
    declineBtn.addEventListener('click', declineWhicheverIncoming);

    socket.on('call:invite', handleCallInvite);
    socket.on('call:signal', handleCallSignal);
    socket.on('call:ended', handleCallEnded);
    socket.on('call:declined', handleCallDeclined);
    socket.on('call:cancelled', handleCallCancelled);

    socket.on('roomcall:incoming', handleRoomCallIncoming);
    socket.on('roomcall:participants', handleRoomCallParticipants);
    socket.on('roomcall:peer-joined', handleRoomPeerJoined);
    socket.on('roomcall:signal', handleRoomCallSignal);
    socket.on('roomcall:peer-left', handleRoomPeerLeft);

    socket.on('groupcall:invite', handleGroupCallInvite);
    socket.on('groupcall:participants', handleGroupCallParticipants);
    socket.on('groupcall:peer-joined', handleGroupPeerJoined);
    socket.on('groupcall:signal', handleGroupCallSignal);
    socket.on('groupcall:peer-left', handleGroupPeerLeft);
    socket.on('groupcall:declined', handleGroupCallDeclined);

    // Ask the server to replay any call that's still ringing for us. Done
    // now (listeners are attached) and on every reconnect — this is how a call
    // that started while the app was closed shows its Accept/Decline screen.
    socket.on('connect', syncRingingCalls);
    syncRingingCalls();
    wireNativeWakeHooks();
    window.RemixCallsReady = true; // MainActivity waits for this before sending Accept
  }

  function syncRingingCalls() {
    if (socket && socket.connected) socket.emit('call:sync');
  }

  // Android: when the user taps the incoming-call notification, the app is
  // brought forward but its socket may still be asleep/disconnected. Wake it
  // up so the server can replay the ringing call right away.
  let nativeHooksWired = false;
  function wireNativeWakeHooks() {
    if (nativeHooksWired) return;
    nativeHooksWired = true;

    const wake = () => {
      if (!socket) return;
      if (!socket.connected) socket.connect();
      else syncRingingCalls();
    };

    // call-native.js fires this when remixnexus://call?... opens the app
    window.addEventListener('remix:push-call', wake);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wake();
    });
    window.addEventListener('focus', wake);

    // The app may have been launched by the notification before this file loaded
    if (window.__pendingPushCall) {
      const pending = window.__pendingPushCall;
      wake();
      if (pending.accept) acceptWhenInviteArrives(pending.callId);
      window.__pendingPushCall = null;
    }
  }

  function attachSocket(socketInstance) {
    // Contacts.js creates its socket asynchronously after login — call this
    // once that socket exists (init() calls it internally too).
    init(socketInstance, ctx);
  }

  window.RemixCalls = {
    init,
    attachSocket,
    startDMCall,
    startRoomCall,
    startGroupCall,
    isBusy: () => !!(call || roomCall || groupCall),
    leaveRoomCall: () => leaveRoomCallLocally(true),
    leaveGroupCall: () => leaveGroupCallLocally(true),
    openRingtoneSettings
  };
})();
