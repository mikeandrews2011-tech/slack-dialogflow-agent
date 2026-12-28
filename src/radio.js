import { BROWSER_USER_AGENT } from './web.js';

export const IHEART_HOME_URL = 'https://www.iheart.com';
export const IHEART_SEARCH_URL =
  'https://api.iheart.com/api/v1/catalog/searchAll';
export const IHEART_STATION_URL =
  'https://us.api.iheart.com/api/v2/content/liveStations';
export const IHEART_LIVE_BASE = 'https://www.iheart.com/live';

export const STATION_NOT_FOUND_REPLY =
  "I could not find an iHeartRadio station for that. Give me a city or call sign, for example 'play z100 chicago'.";
export const STATION_SEARCH_FAILED_REPLY =
  'I could not check iHeartRadio right now. Please try again in a moment.';
export const STATION_EMPTY_QUERY_REPLY =
  "Tell me which station to find, for example 'play z100 chicago'.";
export const STATION_PICK_NO_LIST_REPLY =
  "I do not have a station list from this chat yet. Tell me which station to find, for example 'play z100 chicago'.";
export const DEFAULT_STATION_QUERY = 'minneapolis';
export const STATION_LIST_TTL_MS = 30 * 60 * 1000;

export function stationPickOutOfRangeReply(count) {
  const total = Math.max(1, Number(count) || 1);
  return `I only have ${total} station${total === 1 ? '' : 's'} in the last list. Pick 1${total > 1 ? ` to ${total}` : ''}.`;
}

const RADIO_TIMEOUT_MS = 12000;
const MAX_MATCHES = 5;
const LOCAL_STATION_RE = /minneapolis|st\.?\s*paul|twin cities|minnesota|,\s*mn\b/i;
const DEFAULT_MUSIC_RE =
  /^(?:please\s+)?(?:play|playing|put\s+on|stream|listen(?:\s+to)?|iheart(?:radio)?|music|radio|songs?|tunes?|anything|something)$/i;
const DEFAULT_MUSIC_PHRASE_RE =
  /^(?:(?:play|playing|put\s+on|stream|listen(?:\s+to)?|iheart(?:radio)?)\s+)?(?:(?:some|any|a|the|me)\s+)*(?:music|songs?|tunes?|radio|stations?|anything|something)(?:\s+(?:now|please|for me))*$/i;

export class RadioError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RadioError';
  }
}

function clean(value, max = 120) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Turn "play z100 chicago" or "iheart z100" into the words to search for.
 */
export function normalizeStationQuery(input) {
  let text = String(input ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    return '';
  }
  const prefix =
    /^(?:please\s+)?(?:play|open|find|put\s+on|iheartradio|iheart(?:\.com)?)\s+/i;
  for (let i = 0; i < 2 && prefix.test(text); i += 1) {
    text = text.replace(prefix, '');
  }
  text = text.replace(/^(?:the\s+)?(?:iheartradio|iheart)\s+station\s+/i, '');
  text = text.replace(
    /\s+(?:on|at)\s+(?:iheartradio|iheart)(?:\.com)?[.!?]*$/i,
    '',
  );
  text = text.replace(/[.!?]+$/, '').trim();
  return text.slice(0, 100);
}

/**
 * True when the ask has no station name ("play", "play music", "play some
 * songs"). These asks use local Minneapolis stations.
 */
export function isDefaultStationQuery(input) {
  const value = String(input ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
  if (!value) {
    return true;
  }
  return DEFAULT_MUSIC_RE.test(value) || DEFAULT_MUSIC_PHRASE_RE.test(value);
}

/** Keep only stations in the Minneapolis area. */
export function filterLocalStations(stations) {
  if (!Array.isArray(stations)) {
    return [];
  }
  return stations.filter((station) =>
    LOCAL_STATION_RE.test(`${station?.detail ?? ''} ${station?.name ?? ''}`),
  );
}

/**
 * Read a pick from the last station list: "play one", "play 1", "play number
 * 2", "the first one", "play that one", "open link 1". Returns the 1-based
 * index and whether the ask used "open", or null for any other text.
 */
export function parseStationSelection(input) {
  const value = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) {
    return null;
  }
  const words = {
    one: 1,
    first: 1,
    '1': 1,
    two: 2,
    second: 2,
    '2': 2,
    three: 3,
    third: 3,
    '3': 3,
    four: 4,
    fourth: 4,
    '4': 4,
    five: 5,
    fifth: 5,
    '5': 5,
  };
  const withVerb = value.match(
    /^(?:please\s+)?(play|put\s+on|stream|listen\s+to|open|start|select|choose|pick)\s+(.*)$/,
  );
  let open = false;
  let rest = value;
  if (withVerb) {
    open = withVerb[1] === 'open';
    rest = withVerb[2];
  } else if (!/^(?:the|number|that|this)\b/.test(value)) {
    return null;
  }
  rest = rest.replace(/^(?:the|that|this)\s+/, '');
  if (/^(?:that|it)$/.test(rest)) {
    return { index: 1, open };
  }
  const match = rest.match(
    /^(?:(?:link|station)\s+)?(?:number\s+)?(one|two|three|four|five|first|second|third|fourth|fifth|[1-5])(?:\s+(?:one|link|station))?$/,
  );
  if (!match) {
    return null;
  }
  const index = words[match[1]];
  return index ? { index, open } : null;
}

/** Reply for one picked station: a Slack link on Slack, words on a call. */
export function formatSelectedStation(station, { slackLinks = false } = {}) {
  const name = clean(station?.name, 80) || 'iHeartRadio station';
  const detail = clean(station?.detail, 160);
  const url = String(station?.url ?? '').trim();
  if (slackLinks && /^https?:\/\//i.test(url)) {
    const link = `<${url}|${slackLinkLabel(name)}>`;
    return detail ? `Playing: ${link} — ${detail}` : `Playing: ${link}`;
  }
  const spokenDetail = detail
    .replace(/\s*·\s*/g, ', ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  return spokenDetail
    ? `Playing ${name}, ${spokenDetail}.`
    : `Playing ${name}.`;
}

/**
 * Remember the last station list shown in each chat, so "play one" picks from
 * that list. This is per-process and bounded like the other chat memory.
 */
export function createStationListStore({
  maxLists = 200,
  ttlMs = STATION_LIST_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const lists = new Map();

  function prune() {
    const current = now();
    for (const [key, entry] of lists) {
      if (current - entry.updatedAt > ttlMs) {
        lists.delete(key);
      }
    }
  }

  return {
    save(key, stations) {
      const mapKey = String(key ?? '').trim();
      if (!mapKey || !Array.isArray(stations) || stations.length === 0) {
        return;
      }
      prune();
      lists.set(mapKey, {
        stations: stations.slice(0, 5).map((station) => ({
          name: clean(station?.name, 80),
          url: String(station?.url ?? '').trim(),
          detail: clean(station?.detail, 160),
        })),
        updatedAt: now(),
      });
      while (lists.size > maxLists) {
        lists.delete(lists.keys().next().value);
      }
    },
    get(key) {
      const mapKey = String(key ?? '').trim();
      if (!mapKey) {
        return [];
      }
      prune();
      const entry = lists.get(mapKey);
      return entry ? entry.stations.map((station) => ({ ...station })) : [];
    },
  };
}

export function buildIheartSearchUrl(query) {
  const url = new URL(IHEART_SEARCH_URL);
  url.searchParams.set('keywords', query);
  url.searchParams.set('bestMatch', 'True');
  url.searchParams.set('queryStation', 'True');
  url.searchParams.set('queryArtist', 'False');
  url.searchParams.set('queryTrack', 'False');
  url.searchParams.set('queryTalkShow', 'False');
  url.searchParams.set('startIndex', '0');
  url.searchParams.set('maxRows', '10');
  url.searchParams.set('queryFeaturedStation', 'True');
  url.searchParams.set('queryBundle', 'False');
  url.searchParams.set('queryTalkTheme', 'False');
  url.searchParams.set('amp_version', '4.11.0');
  return url.toString();
}

export function extractStations(data, max = MAX_MATCHES) {
  const rows = Array.isArray(data?.stations) ? data.stations : [];
  const seen = new Set();
  const stations = [];
  for (const row of rows) {
    const id = Number(row?.id);
    const name = clean(row?.name, 80);
    if (!Number.isInteger(id) || id <= 0 || !name || seen.has(id)) {
      continue;
    }
    seen.add(id);
    stations.push({
      id,
      name,
      frequency: clean(row?.frequency, 20),
      callLetters: clean(row?.callLetters, 20),
      description: clean(row?.description, 160),
    });
    if (stations.length >= max) {
      break;
    }
  }
  return stations;
}

function primaryMarket(hit) {
  const markets = Array.isArray(hit?.markets) ? hit.markets : [];
  return markets.find((market) => market?.primary) ?? markets[0] ?? null;
}

function describeStation(hit, station) {
  const market = primaryMarket(hit);
  const city = clean(market?.city, 60);
  const state = clean(market?.stateAbbreviation, 10);
  const cityText = [city, state].filter(Boolean).join(', ');
  const frequency = clean(hit?.freq, 20) || station.frequency;
  const band = clean(hit?.band, 8);
  const frequencyText = frequency
    ? `${frequency}${band ? ` ${band}` : ''}`
    : '';
  const callLetters = clean(hit?.callLetters, 20) || station.callLetters;
  const parts = [cityText, frequencyText, callLetters].filter(Boolean);
  return parts.join(' · ') || station.description || 'iHeartRadio station';
}

function slackLinkLabel(name) {
  const text = clean(name, 80).replace(/[<>|]/g, ' ');
  return clean(text, 80) || 'iHeartRadio station';
}

/**
 * Format station matches as Slack links. Every address is wrapped in
 * <url|Station name> so Slack shows a tappable station name, never a bare URL.
 */
export function formatStationResults(stations) {
  if (!Array.isArray(stations) || stations.length === 0) {
    return STATION_NOT_FOUND_REPLY;
  }
  const lines = ['iHeartRadio matches:'];
  stations.forEach((station, index) => {
    lines.push(
      `${index + 1}. <${station.url}|${slackLinkLabel(station.name)}> — ${clean(station.detail, 120) || 'iHeartRadio station'}`,
    );
  });
  return lines.join('\n');
}

async function radioFetch(url, fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new RadioError(`request failed: ${error?.message ?? error}`);
  }
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new RadioError(`HTTP ${response.status}`);
  }
  return response;
}

async function fetchStationDetail(station, fetchImpl, timeoutMs) {
  const response = await radioFetch(
    `${IHEART_STATION_URL}/${station.id}`,
    fetchImpl,
    timeoutMs,
  );
  const data = await response.json().catch(() => null);
  return Array.isArray(data?.hits) ? data.hits[0] ?? null : null;
}

/**
 * Ask iHeart for the station's own page. The /live/<id>/ address redirects to
 * the canonical /live/<slug>-<id>/ page; read that redirect and keep it.
 */
async function resolveStationUrl(station, fetchImpl, timeoutMs) {
  const fallback = `${IHEART_LIVE_BASE}/${station.id}/`;
  try {
    const response = await fetchImpl(`${IHEART_LIVE_BASE}/${station.id}/`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    const location = response.headers.get('location');
    if (location) {
      const next = new URL(location, IHEART_LIVE_BASE);
      const hostOk =
        next.hostname === 'www.iheart.com' || next.hostname.endsWith('.iheart.com');
      if (
        next.protocol === 'https:' &&
        hostOk &&
        /^\/live\/[a-z0-9][a-z0-9-]*\/?$/i.test(next.pathname)
      ) {
        const canonical = new URL(next.href);
        canonical.search = '';
        canonical.hash = '';
        if (!canonical.pathname.endsWith('/')) {
          canonical.pathname = `${canonical.pathname}/`;
        }
        return canonical.toString();
      }
    }
  } catch {
    // Use the iHeart live address below.
  }
  return fallback;
}

/**
 * Look up iHeartRadio stations with iHeart's public catalog API. Every link in
 * the result comes from iHeart itself: the canonical page URL from the
 * station's own redirect, or its /live/<id>/ page.
 */
export async function lookupIheartStations(
  query,
  { fetchImpl = fetch, timeoutMs = RADIO_TIMEOUT_MS, maxMatches = MAX_MATCHES } = {},
) {
  let keywords = normalizeStationQuery(query);
  if (!keywords) {
    return [];
  }
  let localOnly = false;
  if (isDefaultStationQuery(keywords)) {
    keywords = DEFAULT_STATION_QUERY;
    localOnly = true;
  }

  const searchResponse = await radioFetch(
    buildIheartSearchUrl(keywords),
    fetchImpl,
    timeoutMs,
  );
  const searchData = await searchResponse.json().catch(() => null);
  if (!searchData) {
    throw new RadioError('iHeart search returned invalid JSON.');
  }
  const stations = extractStations(searchData, maxMatches);
  if (stations.length === 0) {
    return [];
  }

  const results = await Promise.all(
    stations.map(async (station) => {
      const [detailResult, urlResult] = await Promise.allSettled([
        fetchStationDetail(station, fetchImpl, timeoutMs),
        resolveStationUrl(station, fetchImpl, timeoutMs),
      ]);
      const hit =
        detailResult.status === 'fulfilled' ? detailResult.value : null;
      const url =
        urlResult.status === 'fulfilled'
          ? urlResult.value
          : `${IHEART_LIVE_BASE}/${station.id}/`;
      return {
        name: clean(hit?.name, 80) || station.name,
        url,
        detail: describeStation(hit, station),
      };
    }),
  );

  const valid = results.filter((item) =>
    /^https:\/\/www\.iheart\.com\/live\/[a-z0-9][a-z0-9-]*\/$/i.test(item.url),
  );
  return localOnly ? filterLocalStations(valid) : valid;
}
