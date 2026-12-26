import { BROWSER_USER_AGENT } from './web.js';

const YOUTUBE_TIMEOUT_MS = 10000;

export function extractYouTubeVideoId(input) {
  const raw = String(input ?? '').trim();
  if (!raw) {
    return '';
  }
  if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) {
    return raw;
  }
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return '';
  }
  const host = url.hostname.replace(/^www\./i, '').toLowerCase();
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
    return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : '';
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com') {
    const v = url.searchParams.get('v');
    if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
      return v;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (['shorts', 'embed', 'live', 'v'].includes(parts[0]) && /^[a-zA-Z0-9_-]{11}$/.test(parts[1] ?? '')) {
      return parts[1];
    }
  }
  return '';
}

function decodeHtml(value) {
  return String(value ?? '')
    .replace(/&#(\d+);/g, (match, code) => {
      const n = Number(code);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code) => {
      const n = parseInt(code, 16);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');
}

/** Read a JSON array value after "key": in HTML without relying on fragile regex. */
function extractJsonArrayAfter(html, key) {
  const marker = `"${key}":`;
  const startAt = html.indexOf(marker);
  if (startAt < 0) {
    return null;
  }
  let i = startAt + marker.length;
  while (i < html.length && /\s/.test(html[i])) i += 1;
  if (html[i] !== '[') {
    return null;
  }
  const start = i;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function cleanTranscriptText(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function parseJson3Transcript(data) {
  const events = Array.isArray(data?.events) ? data.events : [];
  const pieces = [];
  for (const event of events) {
    if (!Array.isArray(event?.segs)) continue;
    let line = '';
    for (const seg of event.segs) {
      if (typeof seg?.utf8 === 'string') line += seg.utf8;
    }
    if (line.trim()) pieces.push(line);
  }
  return cleanTranscriptText(pieces.join(' '));
}

function parseXmlTranscript(xml) {
  const pieces = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let match;
  while ((match = re.exec(String(xml ?? '')))) {
    const text = decodeHtml(match[1]).replace(/\s+/g, ' ').trim();
    if (text) pieces.push(text);
  }
  return cleanTranscriptText(pieces.join(' '));
}

function extractWatchTitle(html) {
  const match = String(html ?? '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) {
    return '';
  }
  return decodeHtml(match[1])
    .replace(/\s*-\s*YouTube\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read the public captions for a YouTube video from the watch page. It needs
 * no API key. Returns { available, text, language, title, reason }.
 */
export async function fetchYouTubeTranscript(
  videoInput,
  { fetchImpl = fetch, timeoutMs = YOUTUBE_TIMEOUT_MS, language = 'en' } = {},
) {
  const videoId = extractYouTubeVideoId(videoInput);
  if (!videoId) {
    return { available: false, reason: 'bad-id', text: '', language: '', title: '' };
  }
  let response;
  try {
    response = await fetchImpl(
      `https://www.youtube.com/watch?v=${videoId}&hl=en&bpctr=9999999999`,
      {
        method: 'GET',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch (error) {
    return {
      available: false,
      reason: `network: ${error?.message ?? error}`,
      text: '',
      language: '',
      title: '',
    };
  }
  if (!response.ok) {
    return { available: false, reason: `HTTP ${response.status}`, text: '', language: '', title: '' };
  }
  const html = await response.text().catch(() => '');
  const title = extractWatchTitle(html);
  const tracks = extractJsonArrayAfter(html, 'captionTracks');
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return { available: false, reason: 'no-captions', text: '', language: '', title };
  }
  const wanted = String(language ?? '').toLowerCase().slice(0, 2);
  const track =
    tracks.find((t) => String(t?.languageCode ?? '').toLowerCase().startsWith(wanted)) ||
    tracks.find((t) => String(t?.languageCode ?? '').toLowerCase().startsWith('en')) ||
    tracks[0];
  const baseUrl = typeof track?.baseUrl === 'string' ? track.baseUrl : '';
  if (!baseUrl) {
    return { available: false, reason: 'no-captions', text: '', language: '', title };
  }

  // Prefer JSON3, then fall back to XML captions.
  let text = '';
  try {
    const jsonUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
    const captionResponse = await fetchImpl(jsonUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (captionResponse.ok) {
      const data = await captionResponse.json().catch(() => null);
      text = parseJson3Transcript(data);
    }
  } catch {
    text = '';
  }
  if (!text) {
    try {
      const captionResponse = await fetchImpl(baseUrl, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (captionResponse.ok) {
        text = parseXmlTranscript(await captionResponse.text().catch(() => ''));
      }
    } catch {
      text = '';
    }
  }
  if (!text) {
    return {
      available: false,
      reason: 'no-transcript-text',
      text: '',
      language: String(track?.languageCode ?? ''),
      title,
    };
  }
  return {
    available: true,
    text,
    language: String(track?.languageCode ?? ''),
    title,
    reason: '',
  };
}
