import { randomBytes } from 'node:crypto';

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
 * Public voice chat page. The page token is embedded at render time and the
 * page can also read it from GET /voice/config.
 */
export function renderVoicePage(token) {
  const safeToken = escapeHtml(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="voice-token" content="${safeToken}">
<meta name="theme-color" content="#111827">
<title>Talk to Mike's App</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; }
  body {
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #111827;
    color: #f9fafb;
    display: flex;
    flex-direction: column;
    min-height: 100dvh;
  }
  header { padding: 18px 16px 8px; text-align: center; }
  h1 { margin: 0; font-size: 1.7rem; line-height: 1.2; }
  #status {
    margin: 10px 0 0;
    min-height: 1.6em;
    font-size: 1.15rem;
    color: #a5f3fc;
    text-align: center;
    font-weight: 600;
  }
  #status.error { color: #fca5a5; }
  .controls {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 16px;
  }
  button {
    width: 100%;
    min-height: 68px;
    border: 0;
    border-radius: 18px;
    font-size: 1.35rem;
    font-weight: 700;
    color: #fff;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  button:disabled { opacity: 0.4; cursor: default; }
  #startBtn { background: #16a34a; }
  #startBtn:active:not(:disabled) { background: #15803d; }
  #stopBtn { background: #dc2626; }
  #stopBtn:active:not(:disabled) { background: #b91c1c; }
  #sendBtn { background: #2563eb; }
  #sendBtn:active:not(:disabled) { background: #1d4ed8; }
  .hidden { display: none !important; }
  #logWrap {
    flex: 1;
    padding: 4px 16px 24px;
    overflow-y: auto;
  }
  #log {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 720px;
    margin: 0 auto;
  }
  .entry {
    padding: 12px 14px;
    border-radius: 16px;
    font-size: 1.05rem;
    line-height: 1.4;
    white-space: pre-wrap;
    word-wrap: break-word;
    max-width: 90%;
  }
  .entry.user { align-self: flex-end; background: #1d4ed8; }
  .entry.bot { align-self: flex-start; background: #374151; }
  .entry.note { align-self: center; background: #4b5563; font-size: 0.95rem; text-align: center; }
  .who { display: block; font-size: 0.75rem; opacity: 0.75; margin-bottom: 2px; text-transform: uppercase; letter-spacing: 0.04em; }
</style>
</head>
<body>
<header>
  <h1>Talk to Mike's App</h1>
  <p id="status" aria-live="polite">Tap Start talking, then speak.</p>
</header>
<div class="controls">
  <button id="startBtn" type="button">Start talking</button>
  <button id="sendBtn" type="button" class="hidden">Stop and send</button>
  <button id="stopBtn" type="button" disabled>Stop</button>
</div>
<div id="logWrap"><div id="log"></div></div>
<script>
(function () {
  'use strict';
  var meta = document.querySelector('meta[name="voice-token"]');
  var token = meta ? meta.content : '';
  var startBtn = document.getElementById('startBtn');
  var stopBtn = document.getElementById('stopBtn');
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
    startBtn.disabled = active;
    stopBtn.disabled = !active;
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
      setStatus('Stopped.');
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
    setStatus('Listening... tap Stop and send when you are done.');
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

  startBtn.addEventListener('click', function () {
    if (running) return;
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

  stopBtn.addEventListener('click', function () {
    stopEverything(false);
    addLog('note', 'Session stopped.');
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
