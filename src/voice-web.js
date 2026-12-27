import { createHmac, randomBytes } from 'node:crypto';

import { MAX_AUDIO_BYTES } from './transcribe.js';

export const VOICE_TOKEN_HEADER = 'x-voice-token';
// Voice answers ask Dialogflow first, like Slack and the phone. This step
// limit leaves time inside the 4.5 s webhook deadline for the fast paths
// and the AI fallback.
export const VOICE_DIALOGFLOW_TIMEOUT_MS = 2500;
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

export const VOICE_LOG_QUESTION_MAX_CHARS = 300;
export const VOICE_LOG_ANSWER_MAX_CHARS = 400;
export const VOICE_LOG_MIN_INTERVAL_MS = 1000;
export const VOICE_LOG_DUPLICATE_WINDOW_MS = 10 * 1000;
export const VOICE_LOG_WINDOW_MS = 60 * 1000;
export const VOICE_LOG_MAX_PER_WINDOW = 20;

function clipText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return '';
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One short Slack DM line pair for a voiced question and its answer. */
export function formatVoiceTurnLog(question, answer) {
  const q = clipText(question, VOICE_LOG_QUESTION_MAX_CHARS);
  const a = clipText(answer, VOICE_LOG_ANSWER_MAX_CHARS);
  if (!q || !a) {
    return '';
  }
  return `Voice: ${q}\nBot: ${a}`;
}

/**
 * Small guard for the voice DM mirror. Rapid repeats are dropped, but a
 * normal one-at-a-time spoken exchange passes. All state is per process.
 */
export function createVoiceTurnGuard({
  now = () => Date.now(),
  minIntervalMs = VOICE_LOG_MIN_INTERVAL_MS,
  duplicateWindowMs = VOICE_LOG_DUPLICATE_WINDOW_MS,
  windowMs = VOICE_LOG_WINDOW_MS,
  maxPerWindow = VOICE_LOG_MAX_PER_WINDOW,
} = {}) {
  let lastAt = -Infinity;
  const times = [];
  const seen = new Map();

  return {
    allow({ key = '', text = '' } = {}) {
      const current = Number(now());
      const stamp = `${key}\n${text}`;
      const lastSeen = seen.get(stamp);
      if (lastSeen !== undefined && current - lastSeen < duplicateWindowMs) {
        return false;
      }
      if (current - lastAt < minIntervalMs) {
        return false;
      }
      while (times.length > 0 && current - times[0] > windowMs) {
        times.shift();
      }
      if (times.length >= maxPerWindow) {
        return false;
      }
      lastAt = current;
      times.push(current);
      seen.set(stamp, current);
      while (seen.size > 500) {
        seen.delete(seen.keys().next().value);
      }
      return true;
    },
  };
}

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

export const WIDGET_HOST = '127.0.0.1';
export const WIDGET_PORT = 47832;
export const WIDGET_OPEN_PATH = '/open';
export const WIDGET_PING_PATH = '/ping';
export const WIDGET_START_LINE =
  'Start the CASE11 voice widget on your PC, then tap Talk live again.';

/**
 * Handoff page for the Slack "Talk live" button. Slack can only open a URL,
 * so this small page checks for the widget on Mike's PC. If the widget is
 * running, the page moves to the widget's local /open address, which opens
 * the widget with the mic listening. If not, the page shows one plain line.
 * The old big /voice page is never opened from here.
 */
export function renderTalkHandoff(token = '') {
  const key = encodeURIComponent(String(token ?? ''));
  const startLine = escapeHtml(WIDGET_START_LINE);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#4A154B">
<title>Talk live</title>
<style>
  :root { color-scheme: light dark; --bg: #f8f4f8; --text: #1d1c1d; --muted: #616061; }
  @media (prefers-color-scheme: dark) { :root { --bg: #120712; --text: #f8f4f8; --muted: #c9b8cb; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif; background: var(--bg); color: var(--text); }
  p { margin: 0; max-width: 420px; text-align: center; font-size: 1rem; line-height: 1.45; }
  #start { color: var(--muted); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<p id="opening">Opening Talk live...</p>
<p id="start" hidden>${startLine}</p>
<script>
(function () {
  'use strict';
  var host = ${JSON.stringify(WIDGET_HOST)};
  var port = ${JSON.stringify(WIDGET_PORT)};
  var base = 'http://' + host + ':' + port;
  var opening = document.getElementById('opening');
  var start = document.getElementById('start');
  var key = '';
  try { key = new URLSearchParams(window.location.search || '').get('key') || ''; } catch (e) {}
  var done = false;
  function showStart() {
    if (done) return;
    done = true;
    opening.hidden = true;
    start.hidden = false;
  }
  function openWidget() {
    if (done) return;
    done = true;
    window.location.replace(base + ${JSON.stringify(WIDGET_OPEN_PATH)} + (key ? '?key=' + encodeURIComponent(key) : ''));
  }
  var timer = setTimeout(showStart, 1800);
  var probe = new Image();
  probe.onload = function () { clearTimeout(timer); openWidget(); };
  probe.onerror = function () { clearTimeout(timer); showStart(); };
  probe.src = base + ${JSON.stringify(WIDGET_PING_PATH)} + '?t=' + Date.now();
})();
</script>
</body>
</html>`;
}
