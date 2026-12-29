import { searchNewsItems } from './search.js';
import { fetchSportsSummaries, lookupLastGame, lookupNextGame } from './sports.js';
import { DEFAULT_WEATHER_CITY, lookupPhoneWeather } from './weather.js';

export const WEATHER_CACHE_TTL_MS = 30 * 60 * 1000;
export const WEATHER_STALE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const NEWS_CACHE_TTL_MS = 60 * 60 * 1000;
export const SPORTS_CACHE_TTL_MS = 60 * 60 * 1000;
export const SPORTS_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const NEXT_GAME_TTL_MS = 10 * 60 * 1000;
export const SEEN_CITY_TTL_MS = 24 * 60 * 60 * 1000;
export const WARM_TIMEOUT_MS = 8000;
export const NEWS_REFRESH_ATTEMPTS = 3;
export const NEWS_REFRESH_RETRY_DELAY_MS = 1000;

function cityKey(city) {
  return String(city ?? '')
    .trim()
    .toLowerCase();
}

function isoTime(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

/**
 * Run a lookup with a hard timeout so a slow network cannot hold the phone
 * webhook until Dialogflow's cutoff.
 */
async function runWithTimeout(task, ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return task();
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Weather lookup timed out after ${ms} ms.`)),
      ms,
    );
  });
  try {
    return await Promise.race([Promise.resolve().then(task), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * In-memory cache for phone answers: weather by city, news headlines, and
 * Minnesota sports scores. A missing entry fetches live once. After a restart
 * the maps are simply empty. A failed refresh keeps the last good copy.
 */
export function createPreloadCache({
  now = () => Date.now(),
  weatherLookup = lookupPhoneWeather,
  newsSearch = searchNewsItems,
  sportsFetcher = fetchSportsSummaries,
  nextGameLookup = lookupNextGame,
  lastGameLookup = lookupLastGame,
  newsRetryDelayMs = NEWS_REFRESH_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
} = {}) {
  const weather = new Map();
  const seenCities = new Map();
  const nextGames = new Map();
  const lastGames = new Map();
  let news = null;
  let sports = null;

  function ageOf(entry) {
    if (!entry) {
      return Infinity;
    }
    return Math.max(0, now() - entry.updatedAt);
  }

  function noteCity(key, display) {
    const previous = seenCities.get(key);
    seenCities.set(key, {
      display: previous?.display || display || key,
      lastSeenAt: now(),
    });
  }

  /** Read the weather cache only. Never waits on a live lookup. */
  function readWeather(
    city = DEFAULT_WEATHER_CITY,
    { maxStaleMs = WEATHER_STALE_MAX_AGE_MS } = {},
  ) {
    const key = cityKey(String(city ?? '').trim() || DEFAULT_WEATHER_CITY);
    const entry = weather.get(key);
    const age = ageOf(entry);
    const fresh = Boolean(entry) && age < WEATHER_CACHE_TTL_MS;
    const hasData = Boolean(entry) && age <= maxStaleMs;
    return {
      fresh,
      hasData,
      ageMs: Number.isFinite(age) ? age : null,
      updatedAt: isoTime(entry?.updatedAt),
      data: entry?.data ?? null,
    };
  }

  async function getWeather(
    city = DEFAULT_WEATHER_CITY,
    {
      timeoutMs,
      maxStaleMs = WEATHER_STALE_MAX_AGE_MS,
    } = {},
  ) {
    const query = String(city ?? '').trim() || DEFAULT_WEATHER_CITY;
    const key = cityKey(query);
    noteCity(key, query);
    const entry = weather.get(key);
    const age = ageOf(entry);
    if (entry && age < WEATHER_CACHE_TTL_MS) {
      return entry.data;
    }
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    try {
      const data = await runWithTimeout(
        () =>
          weatherLookup(
            query,
            budget > 0 ? { timeoutMs: budget } : {},
          ),
        budget,
      );
      weather.set(key, { data, updatedAt: now() });
      if (data?.place) {
        noteCity(key, data.place);
      }
      return data;
    } catch (error) {
      // A stale copy from the warm cache is better than a failure line. The
      // reply says it is from the last check so it stays honest.
      if (entry && age <= maxStaleMs) {
        logger?.warn?.(
          'Weather live lookup failed for %s; using last good copy: %s',
          key,
          error?.message ?? error,
        );
        return { ...entry.data, stale: true };
      }
      throw error;
    }
  }

  /** Read the news cache only. Never waits on a live lookup. */
  function readNews({ maxAgeMs = NEWS_CACHE_TTL_MS } = {}) {
    const age = ageOf(news);
    const fresh = Boolean(news) && age < maxAgeMs;
    const hasData =
      Boolean(news) && Array.isArray(news.data) && news.data.length > 0;
    return {
      fresh,
      hasData,
      ageMs: Number.isFinite(age) ? age : null,
      updatedAt: isoTime(news?.updatedAt),
      items: hasData ? news.data : [],
    };
  }

  async function getNews(query = 'current news', { timeoutMs } = {}) {
    if (news && ageOf(news) < NEWS_CACHE_TTL_MS) {
      return news.data;
    }
    try {
      const items = await newsSearch(
        query,
        Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {},
      );
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('News lookup returned no items.');
      }
      news = { data: items, updatedAt: now() };
      return news.data;
    } catch (error) {
      // Keep the last good items so the bot still has news to answer with.
      if (news && Array.isArray(news.data) && news.data.length > 0) {
        logger?.warn?.(
          'News live lookup failed; using last good copy: %s',
          error?.message ?? error,
        );
        return news.data;
      }
      throw error;
    }
  }

  /**
   * Sports are read from cache only. The phone path never waits on a live
   * scoreboard call.
   */
  function readSports({ maxAgeMs = SPORTS_MAX_AGE_MS } = {}) {
    const ageMs = ageOf(sports);
    const fresh = Boolean(sports) && ageMs <= maxAgeMs;
    return {
      fresh,
      hasData: Boolean(sports) && Array.isArray(sports.data) && sports.data.length > 0,
      ageMs: Number.isFinite(ageMs) ? ageMs : null,
      updatedAt: isoTime(sports?.updatedAt),
      items: fresh ? sports.data : [],
    };
  }

  /**
   * Fetch fresh scoreboard summaries on demand and replace the cache. Used by
   * the Slack fast path when the cache is cold; phone keeps cache-only reads.
   */
  async function getSports({ timeoutMs } = {}) {
    const items = await sportsFetcher(
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {},
    );
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Sports lookup returned no items.');
    }
    sports = { data: items, updatedAt: now() };
    return sports.data;
  }

  // One ESPN summary per team, cached for 10 minutes. A good answer also
  // refreshes the matching sports cache entry.
  async function getTeamGame(store, lookup, teamKey, label, timeoutMs) {
    const key = String(teamKey ?? '').trim();
    if (!key) {
      throw new Error('A team is required.');
    }
    const entry = store.get(key);
    const age = entry ? Math.max(0, now() - entry.updatedAt) : Infinity;
    if (entry && age < NEXT_GAME_TTL_MS) {
      return entry.summary;
    }
    const summary = await lookup(
      key,
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {},
    );
    const text = typeof summary === 'string' ? summary.trim() : '';
    if (!text) {
      throw new Error(`${label} lookup returned no text.`);
    }
    store.set(key, { summary: text, updatedAt: now() });
    if (sports && Array.isArray(sports.data)) {
      let changed = false;
      const data = sports.data.map((item) => {
        if (item?.key === key && item.summary !== text) {
          changed = true;
          return { ...item, summary: text };
        }
        return item;
      });
      if (changed) {
        sports = { data, updatedAt: now() };
      }
    }
    return text;
  }

  function getNextGame(teamKey, { timeoutMs } = {}) {
    return getTeamGame(nextGames, nextGameLookup, teamKey, 'Next game', timeoutMs);
  }

  function getLastGame(teamKey, { timeoutMs } = {}) {
    return getTeamGame(lastGames, lastGameLookup, teamKey, 'Last game', timeoutMs);
  }

  async function refreshWeather(results) {
    // Remove cities that have not been seen for 24 hours.
    for (const [key, info] of seenCities) {
      if (now() - info.lastSeenAt > SEEN_CITY_TTL_MS) {
        seenCities.delete(key);
      }
    }
    const targets = new Map();
    targets.set(cityKey(DEFAULT_WEATHER_CITY), DEFAULT_WEATHER_CITY);
    for (const [key, info] of seenCities) {
      if (!targets.has(key)) {
        targets.set(key, info.display || key);
      }
    }

    for (const [key, display] of targets) {
      const entry = { city: display };
      try {
        const data = await weatherLookup(display, {
          timeoutMs: WARM_TIMEOUT_MS,
        });
        weather.set(key, { data, updatedAt: now() });
        noteCity(key, data?.place || display);
        results.weather[key] = {
          ...entry,
          ok: true,
          updatedAt: isoTime(weather.get(key).updatedAt),
        };
      } catch (error) {
        logger?.error?.(
          'Warm weather lookup failed for %s: %s',
          key,
          error?.message ?? error,
        );
        results.weather[key] = {
          ...entry,
          ok: false,
          error: error?.message ?? 'error',
          keptLastGood: weather.has(key),
          updatedAt: isoTime(weather.get(key)?.updatedAt),
        };
      }
    }
  }

  async function refreshNews(results) {
    let lastError = null;
    for (let attempt = 1; attempt <= NEWS_REFRESH_ATTEMPTS; attempt += 1) {
      try {
        const items = await newsSearch('current news', {
          timeoutMs: WARM_TIMEOUT_MS,
        });
        if (!Array.isArray(items) || items.length === 0) {
          throw new Error('News lookup returned no items.');
        }
        // Only a good fetch replaces the cache. A failed refresh keeps the
        // last good items so the bot still has news to answer with.
        news = { data: items, updatedAt: now() };
        results.news = {
          ok: true,
          items: items.length,
          updatedAt: isoTime(news.updatedAt),
        };
        return;
      } catch (error) {
        lastError = error;
        if (attempt < NEWS_REFRESH_ATTEMPTS) {
          logger?.warn?.(
            'Warm news lookup attempt %d/%d failed: %s; retrying in %d ms',
            attempt,
            NEWS_REFRESH_ATTEMPTS,
            error?.message ?? error,
            newsRetryDelayMs,
          );
          await sleep(newsRetryDelayMs);
        }
      }
    }
    logger?.error?.(
      'Warm news lookup failed after %d attempts: %s',
      NEWS_REFRESH_ATTEMPTS,
      lastError?.message ?? lastError,
    );
    results.news = {
      ok: false,
      error: lastError?.message ?? 'error',
      keptLastGood: Boolean(news),
      updatedAt: isoTime(news?.updatedAt),
    };
  }

  async function refreshSports(results) {
    try {
      const items = await sportsFetcher({ timeoutMs: WARM_TIMEOUT_MS });
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Sports lookup returned no items.');
      }
      sports = { data: items, updatedAt: now() };
      results.sports = {
        ok: true,
        teams: items.length,
        updatedAt: isoTime(sports.updatedAt),
      };
    } catch (error) {
      logger?.error?.(
        'Warm sports lookup failed: %s',
        error?.message ?? error,
      );
      results.sports = {
        ok: false,
        error: error?.message ?? 'error',
        keptLastGood: Boolean(sports),
        updatedAt: isoTime(sports?.updatedAt),
      };
    }
  }

  async function refreshAll() {
    const results = {
      refreshedAt: isoTime(now()),
      weather: {},
      news: {},
      sports: {},
    };
    await refreshWeather(results);
    await refreshNews(results);
    await refreshSports(results);
    results.refreshedAt = isoTime(now());
    return results;
  }

  function entryStatus(entry) {
    const ageMs = ageOf(entry);
    return {
      lastUpdated: isoTime(entry?.updatedAt),
      ageSeconds: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
    };
  }

  function status() {
    const cities = {};
    let latest = null;
    for (const [key, entry] of weather) {
      cities[key] = entryStatus(entry);
      if (!latest || entry.updatedAt > latest.updatedAt) {
        latest = entry;
      }
    }
    return {
      weather: {
        ...entryStatus(latest),
        fresh:
          Boolean(latest) && ageOf(latest) < WEATHER_CACHE_TTL_MS,
        cities,
      },
      news: {
        ...entryStatus(news),
        fresh: Boolean(news) && ageOf(news) < NEWS_CACHE_TTL_MS,
        items: news?.data?.length ?? 0,
      },
      sports: {
        ...entryStatus(sports),
        fresh: Boolean(sports) && ageOf(sports) < SPORTS_CACHE_TTL_MS,
        items: sports?.data?.length ?? 0,
      },
    };
  }

  return {
    readWeather,
    readNews,
    getWeather,
    getNews,
    getSports,
    getNextGame,
    getLastGame,
    readSports,
    refreshAll,
    status,
  };
}
