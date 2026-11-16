/**
 * nexus-ai.js — free AI bot for Remix Nexus rooms (Groq free tier)
 *
 * Adds its OWN listener on every socket connection, so you do not have to
 * touch your existing 'chat:message' handler.
 *
 * HOW USERS TALK TO IT
 *  - Text:        "@ai what's the best Minecraft seed?"
 *  - Image:       send an image with a caption starting "@ai" (or message.askAI = true)
 *  - Voice note:  say "Hey AI, ..." / "Nexus AI, ..." at the start of the voice note,
 *                 OR send it with a caption starting "@ai" (or message.askAI = true)
 *  - Voice reply: when the question came by voice note (or message.wantVoice = true),
 *                 the AI replies with text AND a short spoken clip in message.audio
 *
 * SETUP
 *  1. Free key at https://console.groq.com -> Render > Environment > GROQ_API_KEY
 *  2. Put this file next to server.js
 *  3. In server.js, AFTER makeMessageId() is defined (just below removeOnline), add:
 *
 *       require('./nexus-ai').init({ io, RoomMessage, makeMessageId });
 *
 *  4. For voice replies, open this page once and accept the terms (free):
 *       https://console.groq.com/playground?model=canopylabs/orpheus-v1-english
 *
 * NEEDS Node 18+ (built-in fetch, FormData, Blob). Render uses this by default.
 */

const MODEL = 'openai/gpt-oss-120b';                         // text questions
const VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct'; // image questions
const STT_MODEL = 'whisper-large-v3-turbo';                  // voice note -> text
const TTS_MODEL = 'canopylabs/orpheus-v1-english';           // text -> voice
const TTS_VOICE = 'troy';                                    // autumn, diana, hannah, austin, daniel, troy
// ^ check console.groq.com/docs for current model names if any of these stop working

const COOLDOWN_MS = 3000;            // wait between questions, per user
const DAILY_LIMIT = 30;              // questions per user per day
const CONTEXT_MESSAGES = 6;          // recent room messages sent as context

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB voice note cap
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;  // 3 MB image cap (Groq limit is 4 MB base64)
const TTS_MAX_CHARS = 200;                // Orpheus input limit per request

// Voice notes only wake the AI if they START with one of these
const WAKE_WORDS = /^\s*(hey[, ]+)?(@?ai|nexus( ai)?)\b[,.!:\s]*/i;

const AI_NAME = 'Nexus AI';
const AI_ID = 'nexus-ai';

const lastCall = new Map(); // userId -> timestamp
const daily = new Map();    // userId -> { day, count }


/* ------------------------------------------------------------------ */
/*  Rate limits                                                        */
/* ------------------------------------------------------------------ */

function checkLimits(userId) {
  const now = Date.now();

  if (now - (lastCall.get(userId) || 0) < COOLDOWN_MS) {
    return 'Easy, wait a few seconds 🙂';
  }

  const today = new Date().toISOString().slice(0, 10);
  let d = daily.get(userId);

  if (!d || d.day !== today) {
    d = { day: today, count: 0 };
    daily.set(userId, d);
  }

  if (d.count >= DAILY_LIMIT) return "You've hit today's AI limit. Try again tomorrow!";

  lastCall.set(userId, now);
  d.count++;
  return null;
}


/* ------------------------------------------------------------------ */
/*  Finding + loading media from a chat message                        */
/* ------------------------------------------------------------------ */

// Field names your client might use. Add yours here if it's different.
const AUDIO_KEYS = ['audio', 'voice', 'voiceNote', 'voiceUrl', 'audioUrl'];
const IMAGE_KEYS = ['image', 'imageUrl', 'img', 'photo', 'picture'];

function asSrc(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return v.url || v.data || v.src || v.dataUrl || null;
  return null;
}

function pickMedia(msg, keys, kind) {
  for (const k of keys) {
    const s = asSrc(msg[k]);
    if (s) return s;
  }

  // Generic shapes: { type: 'audio', url } or attachment(s) with a mime type
  const list = [].concat(msg.attachment || [], msg.attachments || [], msg.file || []);

  if (msg.type === kind || (msg.mime && String(msg.mime).startsWith(kind + '/'))) {
    const s = asSrc(msg.url || msg.data || msg.src);
    if (s) return s;
  }

  for (const a of list) {
    const mime = String((a && (a.mime || a.type || a.mimetype)) || '');
    if (mime === kind || mime.startsWith(kind + '/')) {
      const s = asSrc(a);
      if (s) return s;
    }
  }

  return null;
}

// Your chat sends photos as message.media = { type: 'image', data: 'data:image/...' }
function pickImage(msg) {
  if (msg.media && typeof msg.media.data === 'string' && msg.media.data.startsWith('data:image/')) {
    return msg.media.data;
  }
  return pickMedia(msg, IMAGE_KEYS, 'image');
}

function baseUrl() {
  return (
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://localhost:${process.env.PORT || 3000}`
  ).replace(/\/$/, '');
}

// Returns { buffer, mime } from a data URL, full URL, or a /relative/path on your server
async function loadBinary(src, maxBytes) {
  const m = /^data:([^;,]+)[^,]*;base64,(.*)$/s.exec(src);

  if (m) {
    const buffer = Buffer.from(m[2], 'base64');
    if (buffer.length > maxBytes) throw new Error('file too large');
    return { buffer, mime: m[1].toLowerCase() };
  }

  let url = src;
  if (url.startsWith('/')) url = baseUrl() + url;
  if (!/^https?:\/\//i.test(url)) throw new Error('unsupported media source');

  const r = await fetch(url);
  if (!r.ok) throw new Error(`media fetch ${r.status}`);

  const buffer = Buffer.from(await r.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error('file too large');

  const mime = (r.headers.get('content-type') || '').split(';')[0].toLowerCase();
  return { buffer, mime };
}

function audioExt(mime, src) {
  if (/webm/.test(mime)) return 'webm';
  if (/ogg|opus/.test(mime)) return 'ogg';
  if (/mp4|m4a|aac/.test(mime)) return 'm4a';
  if (/wav/.test(mime)) return 'wav';
  if (/mpeg|mp3/.test(mime)) return 'mp3';

  const e = /\.(webm|ogg|m4a|mp4|wav|mp3|flac)(\?|$)/i.exec(src || '');
  return e ? e[1].toLowerCase() : 'webm';
}


/* ------------------------------------------------------------------ */
/*  Groq calls                                                         */
/* ------------------------------------------------------------------ */

const GROQ = 'https://api.groq.com/openai/v1';
const authHeader = () => ({ Authorization: `Bearer ${process.env.GROQ_API_KEY}` });

// Voice note -> text
async function transcribe(src) {
  const { buffer, mime } = await loadBinary(src, MAX_AUDIO_BYTES);

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime || 'audio/webm' }), `voice.${audioExt(mime, src)}`);
  form.append('model', STT_MODEL);
  form.append('response_format', 'json');

  const r = await fetch(`${GROQ}/audio/transcriptions`, {
    method: 'POST',
    headers: authHeader(),
    body: form,
  });

  if (!r.ok) throw new Error(`Whisper error ${r.status}`);
  const data = await r.json();
  return (data.text || '').trim();
}

// Image src -> data URL that Groq can read (works for private/relative paths too)
async function toImageDataUrl(src) {
  const { buffer, mime } = await loadBinary(src, MAX_IMAGE_BYTES);
  const type = mime && mime.startsWith('image/') ? mime : 'image/jpeg';
  return `data:${type};base64,${buffer.toString('base64')}`;
}

// Text question (optionally with an image) -> text answer
async function askGroq(prompt, history, opts = {}) {
  const { imageDataUrl, voice } = opts;

  let system =
    'You are Nexus AI, a friendly assistant inside Remix Nexus, a gaming community chat app. ' +
    'Keep replies short, casual and fun. Plain text only.';

  if (voice) {
    system +=
      ' Your answer will be read out loud, so reply in ONE or TWO short sentences, ' +
      'under 180 characters total, with no emojis, lists or special symbols.';
  }

  const userContent = imageDataUrl
    ? [
        { type: 'text', text: prompt || 'What is in this image? Describe it briefly.' },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ]
    : prompt;

  const r = await fetch(`${GROQ}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify({
      model: imageDataUrl ? VISION_MODEL : MODEL,
      max_tokens: 500,
      messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: userContent }],
    }),
  });

  if (!r.ok) throw new Error(`Groq error ${r.status}`);
  const data = await r.json();
  return (data.choices?.[0]?.message?.content || '...').trim();
}

// Text -> spoken audio as { data, duration } (throws if it fails)
async function speak(text) {
  let t = text
    .replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, '') // strip emojis
    .replace(/\s+/g, ' ')
    .trim();

  if (!t) return null;

  if (t.length > TTS_MAX_CHARS) {
    t = t.slice(0, TTS_MAX_CHARS);
    const cut = Math.max(t.lastIndexOf('. '), t.lastIndexOf('! '), t.lastIndexOf('? '), t.lastIndexOf(' '));
    if (cut > 60) t = t.slice(0, cut + 1).trim();
  }

  const r = await fetch(`${GROQ}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify({
      model: TTS_MODEL,
      voice: TTS_VOICE,
      input: t,
      response_format: 'wav',
    }),
  });

  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`TTS error ${r.status} ${body.slice(0, 200)}`);
  }

  const buf = Buffer.from(await r.arrayBuffer());

  // Work out the clip length from the WAV header (byte rate lives at offset 28)
  let duration = 0;
  if (buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF') {
    const byteRate = buf.readUInt32LE(28) || 48000;
    duration = Math.round((buf.length - 44) / byteRate);
  }

  return { data: `data:audio/wav;base64,${buf.toString('base64')}`, duration };
}


/* ------------------------------------------------------------------ */
/*  Socket wiring                                                      */
/* ------------------------------------------------------------------ */

function init({ io, RoomMessage, makeMessageId }) {
  // audio is only sent live to the room (not saved to the database)
  async function postAIMessage(room, text, audio) {
    const id = makeMessageId();
    const time = Date.now();

    try {
      await RoomMessage.create({
        id, room, author: AI_NAME, authorId: AI_ID, text, time: new Date(time),
      });
    } catch (e) {
      console.error('[nexus-ai] could not save reply:', e.message);
    }

    io.to(room).emit('chat:message', {
      room,
      message: {
        id,
        author: AI_NAME,
        authorId: AI_ID,
        text,
        time,
        replyTo: null,
        audio: audio || null, // { data: 'data:audio/wav;base64,...', duration }
        isAI: true,
      },
    });
  }

  async function recentContext(room) {
    try {
      const rows = await RoomMessage.find({ room, text: { $ne: '' } })
        .sort({ time: -1 })
        .limit(CONTEXT_MESSAGES)
        .lean();

      return rows.reverse().map((m) =>
        m.authorId === AI_ID
          ? { role: 'assistant', content: m.text }
          : { role: 'user', content: `${m.author}: ${m.text}` }
      );
    } catch {
      return [];
    }
  }

  io.on('connection', (socket) => {
    socket.on('chat:message', async (payload) => {
      try {
        const room = payload && payload.room;
        const msg = payload && payload.message;
        if (!room || !msg || msg.authorId === AI_ID) return;

        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        const audioSrc = pickMedia(msg, AUDIO_KEYS, 'audio');
        const imageSrc = pickImage(msg);

        // Each user's private "nexus-ai-dm:<id>" room is a chat with the AI,
        // so everything sent there is for the AI (no "@ai" or wake word needed).
        const privateAI = String(room).startsWith('nexus-ai-dm:');
        const typedTrigger = privateAI || /^@ai\b/i.test(text) || msg.askAI === true;

        // Nothing to do: no @ai, no flag, and no voice note that could contain a wake word
        if (!typedTrigger && !audioSrc) return;

        if (!process.env.GROQ_API_KEY) {
          if (typedTrigger) return postAIMessage(room, 'AI is not set up yet (missing GROQ_API_KEY).');
          return;
        }

        // Caption / typed part of the question
        let prompt = text.replace(/^@ai\b/i, '').trim();
        let heardVoice = false;

        // ---- Voice note -> text ----
        if (audioSrc) {
          let transcript = '';

          // Long voice notes between friends aren't for the AI: skip them (saves free quota)
          const secs = Number(msg.audio && msg.audio.duration) || 0;
          if (!typedTrigger && secs > 60) return;

          try {
            transcript = await transcribe(audioSrc);
          } catch (e) {
            console.error('[nexus-ai] transcription failed:', e.message);
            if (typedTrigger) return postAIMessage(room, "I couldn't hear that voice note. Try again?");
            return;
          }

          if (!transcript) {
            if (typedTrigger) return postAIMessage(room, "I couldn't make out any words in that voice note.");
            return;
          }

          if (typedTrigger) {
            prompt = (prompt + ' ' + transcript).trim();
          } else if (WAKE_WORDS.test(transcript)) {
            prompt = transcript.replace(WAKE_WORDS, '').trim() || transcript;
          } else {
            return; // normal voice note between users, not for the AI
          }

          heardVoice = true;
        }

        // ---- Image -> data URL ----
        let imageDataUrl = null;

        if (imageSrc && typedTrigger) {
          try {
            imageDataUrl = await toImageDataUrl(imageSrc);
          } catch (e) {
            console.error('[nexus-ai] image load failed:', e.message);
            return postAIMessage(room, "I couldn't open that image (max 3 MB). Try a smaller one?");
          }
        }

        if (!prompt && !imageDataUrl) return;

        const blocked = checkLimits(String(socket.userId || socket.id));
        if (blocked) return postAIMessage(room, blocked);

        // Recent chat as context; drop the last entry (the question itself,
        // which is passed separately as the prompt) if it's already saved.
        let history = await recentContext(room);
        if (prompt && history.length && history[history.length - 1].content.includes(prompt)) {
          history = history.slice(0, -1);
        }

        const wantVoice = heardVoice || msg.wantVoice === true;

        try {
          const answer = await askGroq(prompt, history, { imageDataUrl, voice: wantVoice });

          let audio = null;

          if (wantVoice) {
            try {
              audio = await speak(answer);
            } catch (e) {
              console.error('[nexus-ai] voice reply failed (sending text only):', e.message);
            }
          }

          await postAIMessage(room, answer, audio);
        } catch (e) {
          console.error('[nexus-ai]', e.message);
          await postAIMessage(room, 'AI is offline right now. Try again in a bit.');
        }
      } catch (e) {
        console.error('[nexus-ai] handler error:', e);
      }
    });
  });

  console.log('✨ Nexus AI ready (text, voice notes, images, voice replies)');
}

module.exports = { init };
