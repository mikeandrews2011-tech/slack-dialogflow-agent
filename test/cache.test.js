import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPreloadCache,
  NEWS_CACHE_TTL_MS,
  NEWS_REFRESH_ATTEMPTS,
  NEWS_REFRESH_RETRY_DELAY_MS,
  SPORTS_CACHE_TTL_MS,
  SPORTS_MAX_AGE_MS,
  WEATHER_CACHE_TTL_MS,
  WEATHER_STALE_MAX_AGE_MS,
} from '../src/cache.js';
import { searchNewsItems } from '../src/search.js';
import {
  ESPN_SCOREBOARD_URLS,
  fetchSportsSummaries,
  SPORTS_STALE_REPLY,
  summarizeTeam,
} from '../src/sports.js';

function scoreboardEvent({
  date = '2026-12-20T18:00:00Z',
  state = 'post',
  completed = state === 'post',
  home = { abbreviation: 'min', displayName: 'Minnesota Vikings', score: '24' },
  away = { abbreviation: 'GB', displayName: 'Green Bay Packers', score: '17' },
} = {}) {
  return {
    date,
    status: { type: { state, completed } },
    competitions: [
      {
        status: { type: { state, completed } },
        competitors: [
          { homeAway: 'home', score: home.score, team: { abbreviation: home.abbreviation, displayName: home.displayName } },
          { homeAway: 'away', score: away.score, team: { abbreviation: away.abbreviation, displayName: away.displayName } },
        ],
      },
    ],
  };
}

const vikings = { key: 'vikings', name: 'Vikings', league: 'nfl', abbreviation: 'min' };

test('weather cache uses a copy under 30 minutes and refetches after that', async () => {
  let now = 1_000_000;
  const calls = [];
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async (city) => {
      calls.push(city);
      return { temperature: 34, phrase: 'cloudy', place: 'Minneapolis' };
    },
  });

  const first = await cache.getWeather('Minneapolis', { timeoutMs: 1500 });
  assert.equal(first.temperature, 34);
  assert.equal(calls.length, 1);

  now += 60_000;
  const second = await cache.getWeather('minneapolis', { timeoutMs: 1500 });
  assert.equal(second.phrase, 'cloudy');
  assert.equal(calls.length, 1, 'under 30 minutes uses the cached copy');

  now += WEATHER_CACHE_TTL_MS;
  await cache.getWeather('Minneapolis');
  assert.equal(calls.length, 2, 'after 30 minutes fetches again');

  const status = cache.status();
  assert.equal(status.weather.fresh, true);
  assert.equal(status.weather.ageSeconds, 0);
  assert.ok(status.weather.cities.minneapolis.lastUpdated);
});

test('weather cache serves the last good copy when a refresh fails or hangs', async () => {
  let now = 2_000_000;
  let calls = 0;
  let fail = false;
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async () => {
      calls += 1;
      if (fail) {
        throw new Error('mock weather outage');
      }
      return { temperature: 34, phrase: 'cloudy', place: 'Minneapolis' };
    },
    logger: { error() {} },
  });

  await cache.getWeather('Minneapolis', { timeoutMs: 1500 });
  now += WEATHER_CACHE_TTL_MS + 1;
  fail = true;

  const stale = await cache.getWeather('Minneapolis', { timeoutMs: 1500 });
  assert.equal(stale.temperature, 34);
  assert.equal(stale.stale, true);
  assert.equal(calls, 2, 'an old copy is used instead of throwing');

  now += WEATHER_STALE_MAX_AGE_MS + 1;
  await assert.rejects(
    cache.getWeather('Minneapolis', { timeoutMs: 1500 }),
    /mock weather outage/,
  );
  assert.equal(calls, 3, 'very old copies are not served');

  const hanging = createPreloadCache({
    weatherLookup: () => new Promise(() => {}),
    logger: { error() {} },
  });
  const startedAt = Date.now();
  await assert.rejects(
    hanging.getWeather('Minneapolis', { timeoutMs: 40 }),
    /timed out/,
  );
  assert.ok(Date.now() - startedAt < 500, 'a hung lookup is cut off quickly');
});

test('news cache serves a copy under 60 minutes and refetches after that', async () => {
  let now = 5_000_000;
  const calls = [];
  const cache = createPreloadCache({
    now: () => now,
    newsSearch: async (query) => {
      calls.push(query);
      return [{ title: 'Headline one', source: '', published: '' }];
    },
  });

  await cache.getNews('current news', { timeoutMs: 1500 });
  now += 30 * 60 * 1000;
  const cached = await cache.getNews('current news', { timeoutMs: 1500 });
  assert.equal(cached[0].title, 'Headline one');
  assert.equal(calls.length, 1);

  now += NEWS_CACHE_TTL_MS;
  await cache.getNews('current news', { timeoutMs: 1500 });
  assert.equal(calls.length, 2, 'after 60 minutes fetches again');

  const status = cache.status();
  assert.equal(status.news.fresh, true);
  assert.equal(status.news.items, 1);
  assert.equal(status.news.ageSeconds, 0);
});

test('sports summaries cover final scores, live games, next games, and empty data', () => {
  const win = summarizeTeam(
    vikings,
    [scoreboardEvent({ state: 'post', completed: true })],
  );
  assert.equal(
    win,
    'The Vikings last played the Green Bay Packers and won 24 to 17.',
  );

  const loss = summarizeTeam(vikings, [
    scoreboardEvent({
      state: 'post',
      completed: true,
      home: { abbreviation: 'min', displayName: 'Minnesota Vikings', score: '10' },
      away: { abbreviation: 'GB', displayName: 'Green Bay Packers', score: '31' },
    }),
  ]);
  assert.equal(
    loss,
    'The Vikings last played the Green Bay Packers and lost 10 to 31.',
  );

  const live = summarizeTeam(vikings, [
    scoreboardEvent({
      state: 'in',
      completed: false,
      home: { abbreviation: 'min', displayName: 'Minnesota Vikings', score: '14' },
      away: { abbreviation: 'GB', displayName: 'Green Bay Packers', score: '7' },
    }),
  ]);
  assert.equal(
    live,
    'The Vikings are playing the Green Bay Packers and lead 14 to 7.',
  );

  const next = summarizeTeam(vikings, [
    scoreboardEvent({
      state: 'pre',
      completed: false,
      date: '2026-12-27T18:00:00Z',
      home: { abbreviation: 'min', displayName: 'Minnesota Vikings' },
      away: { abbreviation: 'GB', displayName: 'Green Bay Packers' },
    }),
  ]);
  assert.match(next, /^The Vikings next play the Green Bay Packers on /);
  assert.match(next, /at /);

  const latestFinalWins = summarizeTeam(vikings, [
    scoreboardEvent({
      state: 'post',
      completed: true,
      date: '2026-12-01T18:00:00Z',
      home: { abbreviation: 'min', displayName: 'Minnesota Vikings', score: '3' },
      away: { abbreviation: 'GB', displayName: 'Green Bay Packers', score: '99' },
    }),
    scoreboardEvent({ state: 'post', completed: true, date: '2026-12-20T18:00:00Z' }),
  ]);
  assert.match(latestFinalWins, /and won 24 to 17/);

  assert.equal(summarizeTeam(vikings, []), 'The Vikings have no recent games.');

  const united = summarizeTeam(
    { key: 'minnesota-united', name: 'Minnesota United', league: 'mls', abbreviation: 'min' },
    [],
  );
  assert.equal(united, 'Minnesota United have no recent games.');
});

test('fetchSportsSummaries reads ESPN scoreboards for all Minnesota teams', async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    const events = url === ESPN_SCOREBOARD_URLS.nfl
      ? [scoreboardEvent({ state: 'post', completed: true })]
      : [];
    return new Response(JSON.stringify({ events }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const items = await fetchSportsSummaries({ fetchImpl });
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((item) => item.key),
    ['vikings', 'timberwolves', 'twins', 'wild', 'lynx', 'minnesota-united'],
  );
  assert.equal(
    items[0].summary,
    'The Vikings last played the Green Bay Packers and won 24 to 17.',
  );
  assert.equal(items[1].summary, 'The Timberwolves have no recent games.');
  assert.equal(requests.length, 6);
  assert.ok(requests.includes(ESPN_SCOREBOARD_URLS.wnba));
  assert.ok(requests.includes(ESPN_SCOREBOARD_URLS.mls));

  await assert.rejects(
    fetchSportsSummaries({
      fetchImpl: async () => new Response('nope', { status: 503 }),
    }),
    /ESPN API returned HTTP 503/,
  );
});

test('warm refresh updates Minneapolis plus seen cities, news, and sports', async () => {
  let now = 10_000_000;
  const weatherCalls = [];
  const newsCalls = [];
  const sportsCalls = [];
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async (city) => {
      weatherCalls.push(city);
      return { temperature: 34, phrase: 'cloudy', place: city };
    },
    newsSearch: async (query) => {
      newsCalls.push(query);
      return [{ title: 'Headline', source: '', published: '' }];
    },
    sportsFetcher: async () => {
      sportsCalls.push('sports');
      return [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }];
    },
  });

  // A phone weather question marks Austin as a seen city.
  await cache.getWeather('Austin');
  weatherCalls.length = 0;

  const report = await cache.refreshAll();
  assert.ok(report.refreshedAt);
  assert.ok(report.weather.minneapolis.ok);
  assert.ok(report.weather.austin.ok);
  assert.deepEqual(weatherCalls, ['Minneapolis', 'Austin']);
  assert.equal(report.news.ok, true);
  assert.equal(report.news.items, 1);
  assert.equal(newsCalls[0], 'current news');
  assert.equal(report.sports.ok, true);
  assert.equal(report.sports.teams, 1);
  assert.equal(sportsCalls.length, 1);

  const status = cache.status();
  assert.equal(status.weather.fresh, true);
  assert.equal(status.weather.ageSeconds, 0);
  assert.equal(status.news.ageSeconds, 0);
  assert.equal(status.sports.ageSeconds, 0);

  // Cities not seen for 24 hours drop out of warm targets.
  now += 24 * 60 * 60 * 1000 + 1;
  weatherCalls.length = 0;
  await cache.refreshAll();
  assert.ok(!weatherCalls.includes('Austin'));
});

test('warm news refresh retries with a short gap and succeeds when a later try works', async () => {
  assert.equal(NEWS_REFRESH_ATTEMPTS, 3);
  assert.equal(NEWS_REFRESH_RETRY_DELAY_MS, 1000);
  const delays = [];
  let newsCalls = 0;
  const cache = createPreloadCache({
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: async () => {
      newsCalls += 1;
      if (newsCalls === 1) {
        throw new Error('mock news outage');
      }
      return [
        { title: 'Headline', source: '', published: '' },
        { title: 'Second headline', source: '', published: '' },
      ];
    },
    sportsFetcher: async () => [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }],
    sleep: async (ms) => {
      delays.push(ms);
    },
    logger: { error() {}, warn() {} },
  });

  const report = await cache.refreshAll();
  assert.equal(report.news.ok, true);
  assert.equal(report.news.items, 2);
  assert.equal(newsCalls, 2, 'the second try succeeds');
  assert.deepEqual(delays, [1000], 'one 1 second gap between tries');
});

test('warm news refresh marks not ok only after all tries fail and keeps the last good items', async () => {
  let now = 30_000_000;
  let newsCalls = 0;
  let failNews = false;
  const delays = [];
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: async () => {
      newsCalls += 1;
      if (failNews) {
        throw new Error('mock news outage');
      }
      return [{ title: 'Last good headline', source: '', published: '' }];
    },
    sportsFetcher: async () => [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }],
    sleep: async (ms) => {
      delays.push(ms);
    },
    logger: { error() {}, warn() {} },
  });

  const first = await cache.refreshAll();
  assert.equal(first.news.ok, true);
  newsCalls = 0;
  failNews = true;
  now += 30 * 60 * 1000;

  const report = await cache.refreshAll();
  assert.equal(newsCalls, 3, 'three total tries before failing');
  assert.deepEqual(delays, [1000, 1000], 'two 1 second gaps between the three tries');
  assert.equal(report.news.ok, false);
  assert.equal(report.news.keptLastGood, true);
  assert.match(report.news.error, /mock news outage/);
  assert.equal(report.news.updatedAt, new Date(30_000_000).toISOString());
  const status = cache.status();
  assert.equal(status.news.items, 1, 'last good items stay cached');
  assert.equal(status.news.lastUpdated, new Date(30_000_000).toISOString());

  // A phone news question still tries live and keeps the last good items if
  // the live fetch also fails.
  const items = await cache.getNews('current news', { timeoutMs: 1500 });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Last good headline');
});

test('warm failures keep the last good cache and readSports goes stale after 2 hours', async () => {
  let now = 20_000_000;
  let failSports = false;
  const sportsFetcher = async () => {
    if (failSports) {
      throw new Error('mock ESPN outage');
    }
    return [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }];
  };
  const logger = { error() {} };
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: async () => [{ title: 'Headline', source: '', published: '' }],
    sportsFetcher,
    logger,
  });

  await cache.refreshAll();
  assert.equal(cache.readSports().fresh, true);
  assert.equal(cache.readSports().items[0].key, 'vikings');

  now += 30 * 60 * 1000;
  failSports = true;
  const report = await cache.refreshAll();
  assert.equal(report.sports.ok, false);
  assert.equal(report.sports.keptLastGood, true);
  assert.match(report.sports.error, /mock ESPN outage/);
  assert.equal(cache.status().sports.ageSeconds, 1800);
  assert.equal(cache.readSports().fresh, true, 'last good copy stays usable');

  now += SPORTS_MAX_AGE_MS;
  const stale = cache.readSports();
  assert.equal(stale.fresh, false);
  assert.deepEqual(stale.items, []);
  assert.equal(SPORTS_STALE_REPLY, 'I do not have a fresh score right now. Please try again in a few minutes.');
  assert.ok(SPORTS_CACHE_TTL_MS < SPORTS_MAX_AGE_MS);
});

const GOOGLE_NEWS_RSS = `<?xml version="1.0"?><rss><channel>
<item><title>Google headline one</title><pubDate>Sat, 26 Dec 2026 14:00:00 GMT</pubDate></item>
</channel></rss>`;
const NPR_RSS = `<?xml version="1.0"?><rss><channel>
<item><title>NPR headline one</title><pubDate>Sat, 26 Dec 2026 15:00:00 GMT</pubDate></item>
<item><title>NPR headline two</title></item>
</channel></rss>`;
const BBC_RSS = `<?xml version="1.0"?><rss><channel>
<item><title>BBC headline one</title><pubDate>Sat, 26 Dec 2026 16:00:00 GMT</pubDate></item>
</channel></rss>`;

function createNewsWarmCache(fetchImpl, { now = () => 40_000_000 } = {}) {
  return createPreloadCache({
    now,
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: (query, options) =>
      searchNewsItems(query, { ...options, fetchImpl }),
    sportsFetcher: async () => [
      { key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' },
    ],
    sleep: async () => {},
    logger: { error() {}, warn() {} },
  });
}

test('warm news refresh uses NPR when Google News fails', async () => {
  const hosts = [];
  const cache = createNewsWarmCache(async (url) => {
    const host = new URL(url).hostname;
    hosts.push(host);
    if (host === 'news.google.com') {
      return new Response('Sorry...', { status: 429 });
    }
    if (host === 'feeds.npr.org') {
      return new Response(NPR_RSS, { status: 200 });
    }
    return new Response('should not be called', { status: 500 });
  });

  const report = await cache.refreshAll();
  assert.equal(report.news.ok, true);
  assert.equal(report.news.items, 2);
  assert.equal(report.news.keptLastGood, undefined);
  assert.deepEqual(hosts, ['news.google.com', 'feeds.npr.org']);
  assert.equal(cache.status().news.items, 2);
});

test('warm news refresh uses BBC when Google News and NPR fail', async () => {
  const hosts = [];
  const cache = createNewsWarmCache(async (url) => {
    const host = new URL(url).hostname;
    hosts.push(host);
    if (host === 'news.google.com') {
      return new Response('Sorry...', { status: 429 });
    }
    if (host === 'feeds.npr.org') {
      return new Response('down', { status: 503 });
    }
    if (host === 'feeds.bbci.co.uk') {
      return new Response(BBC_RSS, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });

  const report = await cache.refreshAll();
  assert.equal(report.news.ok, true);
  assert.equal(report.news.items, 1);
  assert.deepEqual(hosts, [
    'news.google.com',
    'feeds.npr.org',
    'feeds.bbci.co.uk',
  ]);
  assert.equal(cache.status().news.items, 1);
});

test('warm news refresh keeps last good items when all sources fail on every try', async () => {
  let now = 45_000_000;
  let failNews = false;
  const hosts = [];
  const cache = createPreloadCache({
    now: () => now,
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: (query, options) =>
      searchNewsItems(query, {
        ...options,
        fetchImpl: async (url) => {
          const host = new URL(url).hostname;
          hosts.push(host);
          if (failNews) {
            return new Response('down', {
              status: host === 'news.google.com' ? 429 : 503,
            });
          }
          if (host === 'news.google.com') {
            return new Response(GOOGLE_NEWS_RSS, { status: 200 });
          }
          return new Response('unexpected', { status: 500 });
        },
      }),
    sportsFetcher: async () => [
      { key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' },
    ],
    sleep: async () => {},
    logger: { error() {}, warn() {} },
  });

  const first = await cache.refreshAll();
  assert.equal(first.news.ok, true);
  assert.deepEqual(hosts, ['news.google.com']);
  hosts.length = 0;
  failNews = true;
  now += 30 * 60 * 1000;

  const report = await cache.refreshAll();
  assert.equal(report.news.ok, false);
  assert.equal(report.news.keptLastGood, true);
  assert.match(report.news.error, /Google News: HTTP 429/);
  assert.match(report.news.error, /NPR: HTTP 503/);
  assert.match(report.news.error, /BBC: HTTP 503/);
  assert.equal(
    report.news.updatedAt,
    new Date(45_000_000).toISOString(),
  );
  assert.equal(
    hosts.length,
    9,
    'three tries, each with Google News, NPR, and BBC',
  );
  const status = cache.status();
  assert.equal(status.news.items, 1, 'last good items stay cached');
  assert.equal(status.news.lastUpdated, new Date(45_000_000).toISOString());
});
