import { createHmac, randomBytes } from 'node:crypto';

import { MAX_AUDIO_BYTES } from './transcribe.js';

export const VOICE_TOKEN_HEADER = 'x-voice-token';
export const MAX_VOICE_TEXT_CHARS = 1000;
export const MAX_VOICE_SESSION_CHARS = 100;
export const VOICE_REPLY_MAX_CHARS = 600;

export const VOICE_FALLBACK_REPLY =
  'Sorry, I could not answer that right now. Please try again.';
export const VOICE_TRANSCRIBE_NOT_CONFIGURED =
  'Voice recording is not set up on the server. GROQ_API_KEY is missing.';
export const VOICE_TRANSCRIBE_FAILED =
  'I could not hear that recording. Please try again.';
export const VOICE_TRANSCRIBE_TOO_BIG =
  'That recording is too long. Keep it short and try again.';
export const VOICE_TRANSCRIBE_EMPTY =
  'That recording was empty. Please try again.';
export const VOICE_TRANSCRIBE_BAD_TYPE =
  'I could not read that recording. Please try again.';

/** Random per-process token that keeps the voice API away from random callers. */
export function createVoiceToken() {
  return randomBytes(24).toString('hex');
}

/**
 * Stable key for the voice page and its API. A fixed VOICE_TOKEN is used when
 * set. Otherwise the key is derived from the existing Slack signing secret so
 * Talk live buttons in older Slack messages keep working after a restart.
 */
export function deriveVoiceToken(secret) {
  const value = typeof secret === 'string' ? secret.trim() : '';
  if (!value) {
    return createVoiceToken();
  }
  return createHmac('sha256', value)
    .update('slack-bot-talk-live-voice-token')
    .digest('hex');
}

/**
 * Make a reply safe to read out loud: no markdown, no links, no lists, and
 * only a few short sentences.
 */
export function sanitizeVoiceReply(text) {
  let value = String(text ?? '');
  value = value.replace(/<([a-z][a-z0-9+.-]*:\/\/[^|>\s]+)\|([^>]+)>/gi, '$2');
  value = value.replace(/<https?:\/\/[^>]+>/gi, ' ');
  value = value.replace(/<@[^>]+>/g, ' ');
  value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  value = value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  value = value.replace(/https?:\/\/\S+/gi, ' ');
  value = value.replace(/`([^`]*)`/g, '$1');
  value = value.replace(/\*\*([^*]+)\*\*/g, '$1');
  value = value.replace(/__([^_]+)__/g, '$1');
  value = value.replace(/^[ \t]*#{1,6}[ \t]*/gm, '');
  value = value.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  value = value.replace(/[ \t]*\n[ \t]*/g, ' ');
  value = value.replace(/\s+/g, ' ').trim();
  if (!value) {
    return '';
  }

  // Keep at most 4 sentences and stay inside the speech length limit.
  const sentences = value.split(/(?<=[.!?])\s+/).filter(Boolean);
  let result = '';
  for (const sentence of sentences.slice(0, 4)) {
    const next = `${result} ${sentence.trim()}`.trim();
    if (next.length > VOICE_REPLY_MAX_CHARS) {
      break;
    }
    result = next;
  }
  if (!result) {
    const cut = value.slice(0, VOICE_REPLY_MAX_CHARS);
    const lastSpace = cut.lastIndexOf(' ');
    result = (lastSpace > VOICE_REPLY_MAX_CHARS * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
  }
  return result;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/**
 * Extract the audio bytes from a raw or multipart request body.
 */
export function extractVoiceAudio(req) {
  const contentType = String(req.get('content-type') ?? '');
  const body = Buffer.isBuffer(req.body) ? req.body : null;
  if (!body || body.length === 0) {
    return null;
  }

  const multipart = contentType.match(/^multipart\/form-data;.*boundary=(?:"([^"]+)"|([^;]+))/i);
  if (multipart) {
    const boundary = `--${(multipart[1] || multipart[2] || '').trim()}`;
    const boundaryBuffer = Buffer.from(boundary, 'utf8');
    const headerEnd = Buffer.from('\r\n\r\n', 'utf8');
    let offset = body.indexOf(boundaryBuffer);
    while (offset !== -1) {
      const partStart = offset + boundaryBuffer.length + 2; // skip \r\n
      const next = body.indexOf(boundaryBuffer, partStart);
      if (next === -1) {
        break;
      }
      let part = body.subarray(partStart, next);
      if (part.length >= 2 && part.subarray(part.length - 2).toString('utf8') === '\r\n') {
        part = part.subarray(0, part.length - 2);
      }
      const split = part.indexOf(headerEnd);
      if (split !== -1) {
        const headerText = part.subarray(0, split).toString('utf8');
        const data = part.subarray(split + 4);
        const isFile =
          /filename=/i.test(headerText) || /name="(?:file|audio)"/i.test(headerText);
        if (isFile && data.length > 0) {
          const mimeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
          const nameMatch = headerText.match(/filename="([^"]+)"/i);
          return {
            audio: Buffer.from(data),
            mimeType: (mimeMatch?.[1] ?? 'application/octet-stream').trim().toLowerCase(),
            filename: (nameMatch?.[1] ?? 'voice.webm').replace(/[^\w.-]+/g, '_'),
          };
        }
      }
      offset = next;
    }
    return null;
  }

  if (!/^(?:audio\/|application\/octet-stream)/i.test(contentType)) {
    return null;
  }
  const mimeType = contentType.split(';')[0].trim().toLowerCase();
  const rawName = String(req.get('x-audio-filename') ?? '').trim();
  const filename = rawName.replace(/[^\w.-]+/g, '_') || 'voice.webm';
  return { audio: Buffer.from(body), mimeType, filename };
}

export const VOICE_TRANSCRIBE_BODY_LIMIT = MAX_AUDIO_BYTES + 64 * 1024;

/**
 * Tiny launcher page for the Slack "Talk live" button. It opens the voice
 * widget in a small popup window. If the browser blocks the popup, it goes
 * straight to the voice widget in the same window.
 */
export function renderVoiceLauncher(token) {
  const target = `/voice?key=${encodeURIComponent(String(token ?? ''))}`;
  const targetJson = JSON.stringify(target).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#4A154B">
<title>Talk live</title>
<style>
  :root {
    color-scheme: light dark;
    --page-bg: #f8f4f8;
    --card-bg: #ffffff;
    --card-border: #e2d6e3;
    --text: #1d1c1d;
    --muted: #616061;
    --badge-bg: #f2e7f3;
    --badge-text: #4a154b;
    --button-bg: #4a154b;
    --button-text: #ffffff;
    --shadow: 0 18px 44px rgba(74, 21, 75, 0.16), 0 2px 8px rgba(0, 0, 0, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page-bg: #120712;
      --card-bg: #221224;
      --card-border: #3b233d;
      --text: #f8f4f8;
      --muted: #c9b8cb;
      --badge-bg: rgba(236, 178, 46, 0.16);
      --badge-text: #ecb22e;
      --button-bg: #ecb22e;
      --button-text: #1d1c1d;
      --shadow: 0 18px 44px rgba(0, 0, 0, 0.45);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif; background: var(--page-bg); color: var(--text); }
  main { width: 100%; max-width: 320px; padding: 20px; border-radius: 18px; background: var(--card-bg); border: 1px solid var(--card-border); box-shadow: var(--shadow); text-align: center; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: var(--badge-bg); color: var(--badge-text); font-size: 0.68rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
  h1 { margin: 10px 0 6px; font-size: 1.15rem; color: var(--text); }
  p { margin: 0 0 14px; color: var(--muted); font-size: 0.92rem; line-height: 1.4; }
  a { display: inline-block; padding: 12px 18px; border-radius: 12px; background: var(--button-bg); color: var(--button-text); font-weight: 700; text-decoration: none; }
</style>
</head>
<body>
<main>
  <span class="badge">CASE11</span>
  <h1>Talk live</h1>
  <p id="status">Opening Talk live...</p>
  <a id="openLink" href="${escapeHtml(target)}">Open Talk live</a>
</main>
<script>
(function () {
  'use strict';
  var target = ${targetJson};
  var width = 400;
  var height = 720;
  var left = Math.max(0, Math.round(((window.screenX || 0) + ((window.outerWidth || width) - width) / 2)));
  var top = Math.max(0, Math.round(((window.screenY || 0) + ((window.outerHeight || height) - height) / 2)));
  var features = 'popup=yes,width=' + width + ',height=' + height + ',left=' + left + ',top=' + top + ',resizable=yes,scrollbars=yes';
  var statusEl = document.getElementById('status');
  var opened = null;
  try {
    opened = window.open(target, 'case11_talk_live', features);
  } catch (e) {
    opened = null;
  }
  if (opened && !opened.closed) {
    try { opened.focus(); } catch (e) {}
    statusEl.textContent = 'Talk live opened in a small window.';
  } else {
    statusEl.textContent = 'Opening Talk live...';
    window.location.replace(target);
  }
})();
</script>
</body>
</html>`;
}

/**
 * Public voice chat page. The page token is embedded at render time, read from
 * the URL key parameter when present, and can also come from /voice/config.
 */
export function renderVoicePage(token) {
  const safeToken = escapeHtml(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="voice-token" content="${safeToken}">
<meta name="theme-color" content="#4A154B">
<title>Talk to Mike's App</title>
<style>
  :root {
    color-scheme: light dark;
    --page-bg: #f8f4f8;
    --card-bg: #ffffff;
    --card-border: #e2d6e3;
    --text: #1d1c1d;
    --muted: #616061;
    --badge-bg: #f2e7f3;
    --badge-text: #4a154b;
    --aubergine: #4a154b;
    --yellow: #ecb22e;
    --status: #4a154b;
    --danger: #c0264a;
    --mic-bg: #ecb22e;
    --mic-icon: #4a154b;
    --mic-active-bg: #4a154b;
    --mic-active-icon: #ecb22e;
    --send-bg: #4a154b;
    --send-text: #ffffff;
    --user-bg: #4a154b;
    --user-text: #ffffff;
    --bot-bg: #f1edf1;
    --bot-text: #1d1c1d;
    --note-bg: #f8f4f8;
    --note-text: #616061;
    --shadow: 0 18px 44px rgba(74, 21, 75, 0.16), 0 2px 8px rgba(0, 0, 0, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page-bg: #120712;
      --card-bg: #221224;
      --card-border: #3b233d;
      --text: #f8f4f8;
      --muted: #c9b8cb;
      --badge-bg: rgba(236, 178, 46, 0.16);
      --badge-text: #ecb22e;
      --status: #ecb22e;
      --danger: #ff8fa3;
      --send-bg: #ecb22e;
      --send-text: #2a0b2c;
      --user-bg: #ecb22e;
      --user-text: #1d1c1d;
      --bot-bg: #352038;
      --bot-text: #f8f4f8;
      --note-bg: #2e1a30;
      --note-text: #d6c7d8;
      --shadow: 0 18px 44px rgba(0, 0, 0, 0.45);
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100%; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    background: var(--page-bg);
    color: var(--text);
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
  }
  .widget {
    width: 100%;
    max-width: 360px;
    min-height: min(620px, calc(100dvh - 24px));
    max-height: calc(100dvh - 24px);
    padding: 18px 16px 14px;
    border-radius: 18px;
    border: 1px solid var(--card-border);
    background: var(--card-bg);
    box-shadow: var(--shadow);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    overflow: hidden;
  }
  .head { text-align: center; }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--badge-bg);
    color: var(--badge-text);
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  h1 { margin: 8px 0 0; font-size: 1.15rem; line-height: 1.25; font-weight: 700; color: var(--text); }
  .mic-wrap { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; padding: 8px 0 2px; }
  .mic {
    width: 132px;
    height: 132px;
    border: 0;
    border-radius: 50%;
    color: var(--mic-icon);
    background: var(--mic-bg);
    cursor: pointer;
    box-shadow: 0 10px 24px rgba(74, 21, 75, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    transition: transform 0.12s ease, background 0.2s ease, color 0.2s ease, box-shadow 0.2s ease;
  }
  .mic svg { width: 58px; height: 58px; fill: currentColor; }
  .mic:hover { filter: brightness(1.03); }
  .mic:active { transform: scale(0.96); }
  .mic:focus-visible { outline: 3px solid var(--aubergine); outline-offset: 4px; }
  .mic.active {
    color: var(--mic-active-icon);
    background: var(--mic-active-bg);
    box-shadow: 0 0 0 5px rgba(236, 178, 46, 0.35), 0 12px 28px rgba(74, 21, 75, 0.3);
    animation: pulse 1.6s ease-in-out infinite;
  }
  .mic:disabled { opacity: 0.45; cursor: default; }
  @keyframes pulse {
    0%, 100% { box-shadow: 0 0 0 5px rgba(236, 178, 46, 0.35), 0 12px 28px rgba(74, 21, 75, 0.3); }
    50% { box-shadow: 0 0 0 14px rgba(236, 178, 46, 0), 0 12px 28px rgba(74, 21, 75, 0.3); }
  }
  #status {
    margin: 0;
    min-height: 1.6em;
    font-size: 1.05rem;
    line-height: 1.35;
    color: var(--status);
    text-align: center;
    font-weight: 600;
  }
  #status.error { color: var(--danger); }
  .actions { width: 100%; display: flex; justify-content: center; gap: 8px; }
  button.send {
    min-height: 44px;
    padding: 0 18px;
    border: 0;
    border-radius: 12px;
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--send-text);
    background: var(--send-bg);
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  button.send:active { filter: brightness(0.94); }
  .hidden { display: none !important; }
  .log-wrap { width: 100%; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 2px 4px; }
  #log { display: flex; flex-direction: column; gap: 8px; }
  .entry {
    padding: 8px 11px;
    border-radius: 12px;
    font-size: 0.88rem;
    line-height: 1.35;
    white-space: pre-wrap;
    word-wrap: break-word;
    max-width: 92%;
  }
  .entry.user { align-self: flex-end; background: var(--user-bg); color: var(--user-text); }
  .entry.bot { align-self: flex-start; background: var(--bot-bg); color: var(--bot-text); }
  .entry.note { align-self: center; background: var(--note-bg); color: var(--note-text); font-size: 0.78rem; text-align: center; }
  .who { display: block; font-size: 0.68rem; opacity: 0.75; margin-bottom: 2px; text-transform: uppercase; letter-spacing: 0.04em; }
  @media (max-height: 540px) {
    .widget { min-height: 0; max-height: calc(100dvh - 16px); border-radius: 14px; }
    .mic { width: 104px; height: 104px; }
    .mic svg { width: 46px; height: 46px; }
  }
</style>
</head>
<body>
<main class="widget" aria-label="Talk live">
  <header class="head">
    <span class="badge">CASE11</span>
    <h1>Talk to Mike's App</h1>
  </header>
  <div class="mic-wrap">
    <button id="micBtn" class="mic" type="button" aria-label="Start talking" aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 15.5a3.5 3.5 0 0 0 3.5-3.5V6a3.5 3.5 0 1 0-7 0v6a3.5 3.5 0 0 0 3.5 3.5Zm5.25-3.5a.75.75 0 0 0-1.5 0 3.75 3.75 0 0 1-7.5 0 .75.75 0 0 0-1.5 0 5.25 5.25 0 0 0 4.5 5.2V19h-2a.75.75 0 0 0 0 1.5h5.5a.75.75 0 0 0 0-1.5h-2v-1.8a5.25 5.25 0 0 0 4.5-5.2Z"/></svg>
    </button>
  </div>
  <p id="status" aria-live="polite">Tap the mic to start</p>
  <div class="actions">
    <button id="sendBtn" type="button" class="send hidden">Stop and send</button>
  </div>
  <div id="logWrap" class="log-wrap"><div id="log"></div></div>
</main>
<script>
(function () {
  'use strict';
  var meta = document.querySelector('meta[name="voice-token"]');
  var token = meta ? meta.content : '';
  try {
    var params = new URLSearchParams(window.location.search || '');
    token = params.get('key') || params.get('token') || token;
  } catch (e) {}
  var micBtn = document.getElementById('micBtn');
  var sendBtn = document.getElementById('sendBtn');
  var statusEl = document.getElementById('status');
  var logEl = document.getElementById('log');

  var running = false;
  var sessionId = 's-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var recognition = null;
  var recorder = null;
  var stream = null;
  var chunks = [];
  var heardText = '';
  var recordDiscard = false;
  var currentAudio = null;

  function setStatus(text, isError) {
    statusEl.textContent = text;
    statusEl.className = isError ? 'error' : '';
  }

  function addLog(who, text) {
    var entry = document.createElement('div');
    entry.className = 'entry ' + who;
    var label = document.createElement('span');
    label.className = 'who';
    label.textContent = who === 'user' ? 'You' : who === 'bot' ? 'App' : 'Note';
    entry.appendChild(label);
    entry.appendChild(document.createTextNode(text));
    logEl.appendChild(entry);
    entry.scrollIntoView({ block: 'end' });
  }

  function setButtons(active) {
    micBtn.classList.toggle('active', active);
    micBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    micBtn.setAttribute('aria-label', active ? 'Stop talking' : 'Start talking');
  }

  function resetButtons() {
    running = false;
    setButtons(false);
    sendBtn.classList.add('hidden');
  }

  function stopEverything(silent) {
    running = false;
    recordDiscard = true;
    if (recognition) {
      try { recognition.onend = null; recognition.onerror = null; recognition.abort(); } catch (e) {}
      recognition = null;
    }
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (e) {}
    }
    if (stream) {
      stream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} });
      stream = null;
    }
    if (currentAudio) {
      try { currentAudio.pause(); } catch (e) {}
      currentAudio = null;
    }
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (e) {}
    }
    resetButtons();
    if (!silent) {
      setStatus('Tap the mic to start');
    }
  }

  function pickVoice() {
    if (!('speechSynthesis' in window)) return null;
    var voices = window.speechSynthesis.getVoices() || [];
    var english = voices.filter(function (voice) { return /^en(-|_|$)/i.test(voice.lang || ''); });
    if (english.length === 0) return null;
    var preferred = ['natural', 'neural', 'female', 'aria', 'jenny', 'zira', 'samantha', 'google us english', 'google uk english female'];
    for (var i = 0; i < preferred.length; i += 1) {
      var match = english.find(function (voice) {
        return (voice.name || '').toLowerCase().indexOf(preferred[i]) !== -1;
      });
      if (match) return match;
    }
    return english[0];
  }

  var voicesReady = false;
  if ('speechSynthesis' in window) {
    window.speechSynthesis.onvoiceschanged = function () { voicesReady = true; };
    try { window.speechSynthesis.getVoices(); } catch (e) {}
  }

  function speak(text, after) {
    setStatus('Speaking...');
    if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
      setTimeout(function () { if (running) after(); }, 900);
      return;
    }
    var synth = window.speechSynthesis;
    try { synth.cancel(); } catch (e) {}
    var utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 1;
    var voice = pickVoice();
    if (voice) utterance.voice = voice;
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      if (running) setTimeout(after, 250);
    }
    utterance.onend = finish;
    utterance.onerror = finish;
    try {
      synth.speak(utterance);
    } catch (e) {
      finish();
    }
  }

  // Play the reply audio made by the Dialogflow agent voice. If the reply has
  // no audio, the browser voice (speak) is used instead.
  function playAudio(base64, mime, after) {
    setStatus('Speaking...');
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      currentAudio = null;
      if (running) setTimeout(after, 250);
    }
    try {
      var audio = new Audio('data:' + (mime || 'audio/mpeg') + ';base64,' + base64);
      currentAudio = audio;
      audio.onended = finish;
      audio.onerror = finish;
      var playing = audio.play();
      if (playing && typeof playing.catch === 'function') {
        playing.catch(finish);
      }
    } catch (e) {
      finish();
    }
  }

  var SR_broken = false;

  function returnToListening() {
    if (!running) return;
    if (SR && !SR_broken) {
      startListening();
    } else {
      startRecorder();
    }
  }

  function askServer(text) {
    addLog('user', text);
    setStatus('Thinking...');
    fetch('/voice/answer', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-voice-token': token
      },
      body: JSON.stringify({ sessionId: sessionId, text: text })
    })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (result) {
        if (!result.ok || !result.data.reply) {
          throw new Error((result.data && result.data.error) || 'The app could not answer.');
        }
        var reply = result.data.reply;
        addLog('bot', reply);
        if (result.data.audioBase64) {
          playAudio(
            result.data.audioBase64,
            result.data.audioMime || 'audio/mpeg',
            returnToListening
          );
        } else {
          speak(reply, returnToListening);
        }
      })
      .catch(function (error) {
        addLog('note', error.message || 'Something went wrong.');
        setStatus('Something went wrong. Tap Start talking to try again.', true);
        stopEverything(true);
      });
  }

  function sendRecording(blob) {
    setStatus('Thinking...');
    fetch('/voice/transcribe', {
      method: 'POST',
      headers: {
        'content-type': blob.type || 'audio/webm',
        'x-voice-token': token,
        'x-audio-filename': 'voice.webm'
      },
      body: blob
    })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (result) {
        if (!result.ok || !result.data.text) {
          throw new Error((result.data && result.data.error) || 'I could not hear that recording.');
        }
        askServer(result.data.text);
      })
      .catch(function (error) {
        addLog('note', error.message || 'I could not hear that recording.');
        setStatus('Could not send the recording. Tap Start talking to try again.', true);
        stopEverything(true);
      });
  }

  function startRecorder() {
    if (!running) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      addLog('note', 'Voice recording is not supported in this browser. Try Chrome.');
      setStatus('Voice recording is not supported in this browser.', true);
      stopEverything(true);
      return;
    }
    setStatus('Listening...');
    sendBtn.classList.remove('hidden');
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(function (mediaStream) {
        if (!running) {
          mediaStream.getTracks().forEach(function (track) { track.stop(); });
          return;
        }
        stream = mediaStream;
        chunks = [];
        recordDiscard = false;
        var options = {};
        var types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
        for (var i = 0; i < types.length; i += 1) {
          if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(types[i])) {
            options = { mimeType: types[i] };
            break;
          }
        }
        try {
          recorder = new MediaRecorder(mediaStream, options);
        } catch (e) {
          recorder = new MediaRecorder(mediaStream);
        }
        recorder.ondataavailable = function (event) {
          if (event.data && event.data.size > 0) chunks.push(event.data);
        };
        recorder.onstop = function () {
          var blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          chunks = [];
          if (stream) {
            stream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} });
            stream = null;
          }
          if (recordDiscard || !running || blob.size === 0) {
            return;
          }
          sendRecording(blob);
        };
        recorder.start();
      })
      .catch(function () {
        addLog('note', 'I could not use the microphone. Check the permission and try again.');
        setStatus('Microphone permission is needed.', true);
        stopEverything(true);
      });
  }

  function startListening() {
    if (!running) return;
    if (!SR) {
      SR_broken = true;
      startRecorder();
      return;
    }
    setStatus('Listening...');
    sendBtn.classList.add('hidden');
    heardText = '';
    try {
      recognition = new SR();
    } catch (e) {
      SR_broken = true;
      startRecorder();
      return;
    }
    recognition.lang = 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = function (event) {
      var text = '';
      for (var i = event.resultIndex || 0; i < event.results.length; i += 1) {
        var result = event.results[i];
        if (result && result[0] && result[0].transcript) {
          text += result[0].transcript;
        }
      }
      heardText = (heardText + ' ' + text).trim();
    };
    recognition.onerror = function (event) {
      var code = event && event.error;
      if (!running) return;
      if (code === 'no-speech' || code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        recognition = null;
        SR_broken = true;
        addLog('note', 'Speech recognition is blocked. Using the microphone recorder instead.');
        startRecorder();
        return;
      }
      recognition = null;
      SR_broken = true;
      startRecorder();
    };
    recognition.onend = function () {
      recognition = null;
      if (!running) return;
      if (heardText) {
        var text = heardText;
        heardText = '';
        askServer(text);
      } else {
        startListening();
      }
    };
    try {
      recognition.start();
    } catch (e) {
      recognition = null;
      SR_broken = true;
      startRecorder();
    }
  }

  micBtn.addEventListener('click', function () {
    if (running) {
      stopEverything(false);
      addLog('note', 'Session stopped.');
      return;
    }
    running = true;
    setButtons(true);
    sendBtn.classList.add('hidden');
    SR_broken = false;
    addLog('note', 'Session started.');
    setStatus('Starting...');
    if (SR) {
      startListening();
    } else {
      startRecorder();
    }
  });

  sendBtn.addEventListener('click', function () {
    if (!recorder || recorder.state === 'inactive') return;
    setStatus('Thinking...');
    sendBtn.classList.add('hidden');
    try { recorder.stop(); } catch (e) {}
  });
})();
</script>
</body>
</html>`;
}
