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

const RADIO_TIMEOUT_MS = 12000;
const MAX_MATCHES = 5;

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
  const keywords = normalizeStationQuery(query);
  if (!keywords) {
    return [];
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

  return results.filter((item) =>
    /^https:\/\/www\.iheart\.com\/live\/[a-z0-9][a-z0-9-]*\/$/i.test(item.url),
  );
}
