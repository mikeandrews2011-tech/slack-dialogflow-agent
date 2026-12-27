import { BROWSER_USER_AGENT } from './web.js';

// Deezer's public API needs no key. Each track gives a stable track page link
// and a free 30-second preview MP3.
export const DEEZER_SEARCH_URL = 'https://api.deezer.com/search';
export const DEEZER_CHART_URL = 'https://api.deezer.com/chart/0/tracks';
// Fallback link when no song source answers or no song is found.
export const FMA_SEARCH_URL = 'https://freemusicarchive.org/search';

const SONG_TIMEOUT_MS = 8000;
const MAX_SONGS = 5;

export class SongError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SongError';
  }
}

function clean(value, max = 120) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const SONG_WORD_RE = /\b(?:songs?|tracks?)\b/i;
const MAKE_SONG_RE = /\b(?:make|create|write|compose|generate|record)\b/i;
const SONG_ASK_RE =
  /\b(?:play|playing|put\s+on|stream|find|search|need|want|give|send|show|get|listen|link|links|suggest|recommend)\b|^\s*(?:a\s+|some\s+)?songs?\s+by\b/i;

/**
 * True when the request asks for a song (or a link to one), not a station.
 * Station requests like "play iheart edm", "play 90s", or "play z100 chicago"
 * return false and keep the existing station behavior.
 */
export function isSongRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value || !SONG_WORD_RE.test(value)) {
    return false;
  }
  if (MAKE_SONG_RE.test(value)) {
    return false;
  }
  return SONG_ASK_RE.test(value);
}

const SONG_PREFIX_RES = [
  /^(?:please|hey|ok(?:ay)?|hi)\s+/i,
  /^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i,
  /^i\s+(?:need|want|would\s+like|'d\s+like)\s+(?:to\s+)?/i,
  /^(?:a\s+link\s+to|the\s+link\s+to)\s+/i,
  /^(?:links?|link)\s+(?:to|for)\s+/i,
  /^(?:give|send|show|get|find|search|look\s+up|lookup)\s+(?:me\s+)?(?:for\s+)?/i,
  /^(?:play|playing|put\s+on|stream|listen\s+to)\s+/i,
  /^(?:a|an|the|some|any|me|us)\s+/i,
  /^(?:songs?|tracks?)\s+/i,
  /^by\s+/i,
];

/**
 * Turn "i need a link to a song" or "play song by Queen" into search words.
 * Returns '' for a general song request with no title or artist.
 */
export function normalizeSongQuery(input) {
  let text = String(input ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    return '';
  }
  for (let round = 0; round < 10; round += 1) {
    const before = text;
    for (const pattern of SONG_PREFIX_RES) {
      if (pattern.test(text)) {
        text = text.replace(pattern, '').trim();
      }
    }
    if (text === before) {
      break;
    }
  }
  text = text
    .replace(/(?:^|\s+)(?:please|for me)$/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
  if (/^(?:songs?|tracks?|music)$/i.test(text)) {
    return '';
  }
  return text.slice(0, 100);
}

export function buildDeezerUrl(query, limit = MAX_SONGS) {
  const keywords = normalizeSongQuery(query);
  const url = new URL(keywords ? DEEZER_SEARCH_URL : DEEZER_CHART_URL);
  if (keywords) {
    url.searchParams.set('q', keywords);
  }
  url.searchParams.set('limit', String(limit));
  return url.toString();
}

export function extractSongs(data, max = MAX_SONGS) {
  const rows = Array.isArray(data?.data) ? data.data : [];
  const seen = new Set();
  const songs = [];
  for (const row of rows) {
    const title = clean(row?.title, 100);
    const artist = clean(row?.artist?.name, 80);
    const url = typeof row?.link === 'string' ? row.link.trim() : '';
    if (!title || !/^https:\/\/(?:www\.)?deezer\.com\/track\/\d+$/i.test(url)) {
      continue;
    }
    if (seen.has(url)) {
      continue;
    }
    seen.add(url);
    const previewUrl =
      typeof row?.preview === 'string' && /^https:\/\//i.test(row.preview)
        ? row.preview.trim()
        : '';
    songs.push({ title, artist, url, previewUrl });
    if (songs.length >= max) {
      break;
    }
  }
  return songs;
}

async function songFetch(url, fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new SongError(`request failed: ${error?.message ?? error}`);
  }
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new SongError(`HTTP ${response.status}`);
  }
  return response;
}

/**
 * Look up songs with Deezer's free public API. A query with no title or artist
 * returns the current chart. Each result has a track page link and, when
 * available, a free 30-second preview link.
 */
export async function searchSongs(
  query,
  { fetchImpl = fetch, timeoutMs = SONG_TIMEOUT_MS, maxMatches = MAX_SONGS } = {},
) {
  const response = await songFetch(
    buildDeezerUrl(query, maxMatches),
    fetchImpl,
    timeoutMs,
  );
  const data = await response.json().catch(() => null);
  if (!data) {
    throw new SongError('Song search returned invalid JSON.');
  }
  return extractSongs(data, maxMatches);
}

function slackLabel(value, fallback) {
  const text = clean(value, 120).replace(/[<>|]/g, ' ').trim();
  return text || fallback;
}

/**
 * Format song matches as Slack links. The title links to the song page, and a
 * free 30-second preview link is added when one exists.
 */
export function formatSongResults(songs) {
  if (!Array.isArray(songs) || songs.length === 0) {
    return '';
  }
  const lines = ['Song matches:'];
  songs.forEach((song, index) => {
    const title = slackLabel(song?.title, 'Song');
    const artist = slackLabel(song?.artist, '');
    let line = `${index + 1}. <${song.url}|${title}>`;
    if (artist) {
      line += ` — ${artist}`;
    }
    if (song.previewUrl) {
      line += ` · <${song.previewUrl}|free 30-second preview>`;
    }
    lines.push(line);
  });
  return lines.join('\n');
}

export function freeMusicArchiveUrl(query) {
  const keywords = normalizeSongQuery(query);
  const url = new URL(FMA_SEARCH_URL);
  if (keywords) {
    url.searchParams.set('quicksearch', keywords);
  }
  return url.toString();
}

/**
 * Plain fallback line with a Free Music Archive link, used when no song source
 * answers or no song is found.
 */
export function formatSongFallback(query) {
  const keywords = normalizeSongQuery(query);
  const label = keywords
    ? slackLabel(`Free Music Archive: ${keywords}`, 'Free Music Archive')
    : 'Free Music Archive songs';
  return `No song matches right now. Free music archive: <${freeMusicArchiveUrl(query)}|${label}>`;
}
