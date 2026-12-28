import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildIheartSearchUrl,
  createStationListStore,
  DEFAULT_STATION_QUERY,
  extractStations,
  filterLocalStations,
  formatSelectedStation,
  formatStationResults,
  IHEART_HOME_URL,
  isDefaultStationQuery,
  lookupIheartStations,
  normalizeStationQuery,
  parseStationSelection,
  RadioError,
  STATION_EMPTY_QUERY_REPLY,
  STATION_NOT_FOUND_REPLY,
  STATION_PICK_NO_LIST_REPLY,
  STATION_SEARCH_FAILED_REPLY,
} from '../src/radio.js';
import { createToolbox } from '../src/tools.js';
import { createWebBrowser } from '../src/web.js';

const silentLogger = { error() {}, warn() {}, log() {} };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('normalizeStationQuery strips the play and iheart words', () => {
  assert.equal(normalizeStationQuery('play z100 chicago'), 'z100 chicago');
  assert.equal(normalizeStationQuery('iheart z100'), 'z100');
  assert.equal(normalizeStationQuery('iheartradio 103.5 chicago'), '103.5 chicago');
  assert.equal(normalizeStationQuery('play z100 chicago on iheart'), 'z100 chicago');
  assert.equal(normalizeStationQuery('WHTZ'), 'WHTZ');
  assert.equal(normalizeStationQuery('   '), '');
});

test('parseStationSelection reads one, numbers, ordinals, that one, and open link', () => {
  const accepted = [
    ['Play one', 1, false],
    ['play 1', 1, false],
    ['play number 1', 1, false],
    ['the first one', 1, false],
    ['play that one', 1, false],
    ['play 2', 2, false],
    ['Play number 2', 2, false],
    ['the second one', 2, false],
    ['play three', 3, false],
    ['open link 1', 1, true],
    ['Open link 3', 3, true],
  ];
  for (const [text, index, open] of accepted) {
    assert.deepEqual(parseStationSelection(text), { index, open }, text);
  }
  for (const text of [
    'play 106.7',
    'play z100',
    'play music',
    'play rock',
    'open example.com',
    'make a list of one',
    'play 90s',
    '',
  ]) {
    assert.equal(parseStationSelection(text), null, text);
  }
});

test('isDefaultStationQuery finds no-name asks and filterLocalStations keeps Minnesota', () => {
  for (const text of ['', 'play', 'Play music', 'play some music', 'play songs', 'music', 'iheart', 'play anything']) {
    assert.equal(isDefaultStationQuery(normalizeStationQuery(text)), true, text);
  }
  for (const text of ['z100 chicago', '106.7', '90s', 'rock', 'minneapolis']) {
    assert.equal(isDefaultStationQuery(normalizeStationQuery(text)), false, text);
  }
  const filtered = filterLocalStations([
    { name: '106.7 Lite FM', detail: 'New York, NY · 106.7 FM' },
    { name: 'KCMP', detail: 'Minneapolis, MN · 89.3 FM' },
    { name: 'KDWB', detail: 'St. Paul, MN · 101.3 FM' },
  ]);
  assert.deepEqual(filtered.map((item) => item.name), ['KCMP', 'KDWB']);
});

test('formatSelectedStation uses a Slack link on Slack and words on a call', () => {
  const station = {
    name: 'Magic 106.7',
    url: 'https://www.iheart.com/live/magic-1/',
    detail: 'Boston, MA · 106.7 FM',
  };
  assert.equal(
    formatSelectedStation(station, { slackLinks: true }),
    'Playing: <https://www.iheart.com/live/magic-1/|Magic 106.7> — Boston, MA · 106.7 FM',
  );
  assert.equal(
    formatSelectedStation(station),
    'Playing Magic 106.7, Boston, MA, 106.7 FM.',
  );
});

test('station list store keeps one list per chat and drops old lists', () => {
  let now = 1000;
  const store = createStationListStore({ ttlMs: 5000, now: () => now });
  const stations = [
    { name: 'One', url: 'https://www.iheart.com/live/one-1/', detail: 'Minneapolis, MN' },
    { name: 'Two', url: 'https://www.iheart.com/live/two-2/', detail: 'Boston, MA' },
  ];
  store.save('D1', stations);
  assert.deepEqual(store.get('D1').map((item) => item.name), ['One', 'Two']);
  assert.deepEqual(store.get('D2'), []);
  now += 6000;
  assert.deepEqual(store.get('D1'), []);
  assert.equal(STATION_PICK_NO_LIST_REPLY.includes('station list'), true);
  assert.equal(DEFAULT_STATION_QUERY, 'minneapolis');
});

test('iheart_station saves the shown list for that conversation', async () => {
  const store = createStationListStore();
  const toolbox = createToolbox({
    stationListStore: store,
    iheartSearch: async () => [
      { name: 'KCMP', url: 'https://www.iheart.com/live/kcmp-1/', detail: 'Minneapolis, MN · 89.3 FM' },
      { name: 'Kool 108', url: 'https://www.iheart.com/live/kool-1/', detail: 'Minneapolis, MN · 107.9 FM' },
    ],
    logger: silentLogger,
  });
  await toolbox.run('iheart_station', { query: 'minneapolis' }, { userId: 'U1', conversationKey: 'D1' });
  assert.deepEqual(store.get('D1').map((item) => item.name), ['KCMP', 'Kool 108']);
  assert.deepEqual(store.get('D2'), []);
});

test('lookupIheartStations turns play music into local Minneapolis stations only', async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    const parsed = new URL(url);
    if (parsed.hostname === 'api.iheart.com') {
      return jsonResponse({
        stations: [
          { id: 1, name: 'KCMP 89.3', frequency: '89.3', callLetters: 'KCMP-FM' },
          { id: 2, name: '106.7 Lite FM', frequency: '106.7', callLetters: 'WLTW-FM' },
        ],
      });
    }
    if (parsed.pathname === '/api/v2/content/liveStations/1') {
      return jsonResponse({
        hits: [
          {
            id: 1,
            name: 'KCMP 89.3',
            freq: '89.3',
            band: 'FM',
            callLetters: 'KCMP-FM',
            markets: [{ city: 'Minneapolis', stateAbbreviation: 'MN', primary: true }],
          },
        ],
      });
    }
    if (parsed.pathname === '/api/v2/content/liveStations/2') {
      return jsonResponse({
        hits: [
          {
            id: 2,
            name: '106.7 Lite FM',
            freq: '106.7',
            band: 'FM',
            callLetters: 'WLTW-FM',
            markets: [{ city: 'New York', stateAbbreviation: 'NY', primary: true }],
          },
        ],
      });
    }
    if (parsed.hostname === 'www.iheart.com' && parsed.pathname === '/live/1/') {
      return new Response(null, { status: 301, headers: { location: '/live/kcmp-1/' } });
    }
    if (parsed.hostname === 'www.iheart.com' && parsed.pathname === '/live/2/') {
      return new Response(null, { status: 301, headers: { location: '/live/lite-1/' } });
    }
    return new Response('not found', { status: 404 });
  };

  const stations = await lookupIheartStations('play music', { fetchImpl });
  assert.deepEqual(stations.map((item) => item.name), ['KCMP 89.3']);
  const search = new URL(requests.find((url) => new URL(url).hostname === 'api.iheart.com'));
  assert.equal(search.searchParams.get('keywords'), 'minneapolis');
});

test('formatStationResults uses Slack links with a name and one line detail', () => {
  const reply = formatStationResults([
    {
      name: 'Z100',
      url: 'https://www.iheart.com/live/z100-1469/',
      detail: 'New York, NY · 100.3 FM · WHTZ-FM',
    },
    {
      name: '103.5 Kiss FM',
      url: 'https://www.iheart.com/live/1035-kiss-fm-849/',
      detail: 'Chicago, IL · 103.5 FM · WKSC-FM',
    },
  ]);

  assert.equal(
    reply,
    [
      'iHeartRadio matches:',
      '1. <https://www.iheart.com/live/z100-1469/|Z100> — New York, NY · 100.3 FM · WHTZ-FM',
      '2. <https://www.iheart.com/live/1035-kiss-fm-849/|103.5 Kiss FM> — Chicago, IL · 103.5 FM · WKSC-FM',
    ].join('\n'),
  );

  // No bare URLs: every address is wrapped as a Slack link.
  const withoutSlackLinks = reply.replace(
    /<https:\/\/www\.iheart\.com\/live\/[^|>]+\|[^>]+>/g,
    '',
  );
  assert.doesNotMatch(withoutSlackLinks, /https?:\/\//);

  assert.equal(formatStationResults([]), STATION_NOT_FOUND_REPLY);
  assert.match(STATION_NOT_FOUND_REPLY, /city or call sign/i);
});

test('lookupIheartStations reads iHeart search, detail, and canonical links', async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    const parsed = new URL(url);
    if (parsed.hostname === 'api.iheart.com') {
      return jsonResponse({
        stations: [
          { id: 1469, name: 'Z100', frequency: '100.3', callLetters: 'WHTZ-FM', description: "New York's #1 Hit Music Station" },
          { id: 849, name: '103.5 Kiss FM', frequency: '103.5', callLetters: 'WKSC-FM', description: "Chicago's #1 Hit Music Station" },
        ],
      });
    }
    if (parsed.pathname === '/api/v2/content/liveStations/1469') {
      return jsonResponse({
        hits: [
          {
            id: 1469,
            name: 'Z100',
            freq: '100.3',
            band: 'FM',
            callLetters: 'WHTZ-FM',
            markets: [{ city: 'New York', stateAbbreviation: 'NY', primary: true }],
          },
        ],
      });
    }
    if (parsed.pathname === '/api/v2/content/liveStations/849') {
      return jsonResponse({
        hits: [
          {
            id: 849,
            name: '103.5 Kiss FM',
            freq: '103.5',
            band: 'FM',
            callLetters: 'WKSC-FM',
            markets: [{ city: 'Chicago', stateAbbreviation: 'IL', primary: true }],
          },
        ],
      });
    }
    if (parsed.hostname === 'www.iheart.com' && parsed.pathname === '/live/1469/') {
      return new Response(null, {
        status: 301,
        headers: { location: '/live/z100-1469/' },
      });
    }
    if (parsed.hostname === 'www.iheart.com' && parsed.pathname === '/live/849/') {
      return new Response(null, {
        status: 301,
        headers: { location: 'https://www.iheart.com/live/1035-kiss-fm-849/' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const stations = await lookupIheartStations('play z100 chicago', { fetchImpl });

  assert.equal(stations.length, 2);
  assert.deepEqual(stations[0], {
    name: 'Z100',
    url: 'https://www.iheart.com/live/z100-1469/',
    detail: 'New York, NY · 100.3 FM · WHTZ-FM',
  });
  assert.deepEqual(stations[1], {
    name: '103.5 Kiss FM',
    url: 'https://www.iheart.com/live/1035-kiss-fm-849/',
    detail: 'Chicago, IL · 103.5 FM · WKSC-FM',
  });

  const search = requests.find((req) => new URL(req.url).hostname === 'api.iheart.com');
  const searchUrl = new URL(search.url);
  assert.equal(searchUrl.pathname, '/api/v1/catalog/searchAll');
  assert.equal(searchUrl.searchParams.get('keywords'), 'z100 chicago');
  assert.equal(searchUrl.searchParams.get('queryStation'), 'True');
  assert.equal(searchUrl.searchParams.get('maxRows'), '10');
  assert.equal(search.init.method, 'GET');
  assert.match(search.init.headers['User-Agent'], /Mozilla\/5\.0/);

  const searchUrlBuilt = new URL(buildIheartSearchUrl('z100 chicago'));
  assert.equal(searchUrlBuilt.searchParams.get('keywords'), 'z100 chicago');

  const reply = formatStationResults(stations);
  assert.match(reply, /1\. <https:\/\/www\.iheart\.com\/live\/z100-1469\/\|Z100>/);
  assert.match(reply, /2\. <https:\/\/www\.iheart\.com\/live\/1035-kiss-fm-849\/\|103\.5 Kiss FM>/);
});

test('lookupIheartStations falls back to the iHeart live id page when a redirect is missing', async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'api.iheart.com') {
      return jsonResponse({ stations: [{ id: 999, name: 'Test FM', frequency: '99.9' }] });
    }
    if (parsed.hostname === 'us.api.iheart.com') {
      return jsonResponse({
        hits: [
          {
            id: 999,
            name: 'Test FM',
            freq: '99.9',
            band: 'FM',
            callLetters: 'KTST-FM',
            markets: [{ city: 'Austin', stateAbbreviation: 'TX', primary: true }],
          },
        ],
      });
    }
    return new Response('missing', { status: 404 });
  };

  const stations = await lookupIheartStations('iheart test fm', { fetchImpl });
  assert.deepEqual(stations, [
    {
      name: 'Test FM',
      url: 'https://www.iheart.com/live/999/',
      detail: 'Austin, TX · 99.9 FM · KTST-FM',
    },
  ]);
});

test('lookupIheartStations returns nothing for no matches and rejects on errors', async () => {
  const empty = async () => jsonResponse({ stations: [] });
  assert.deepEqual(await lookupIheartStations('zzzz no station', { fetchImpl: empty }), []);
  assert.deepEqual(await lookupIheartStations('', { fetchImpl: empty }), []);

  const broken = async () => new Response('down', { status: 503 });
  await assert.rejects(
    lookupIheartStations('z100', { fetchImpl: broken }),
    (error) => error instanceof RadioError && /HTTP 503/.test(error.message),
  );

  const badJson = async () => new Response('not json', { status: 200 });
  await assert.rejects(lookupIheartStations('z100', { fetchImpl: badJson }), RadioError);
});

test('extractStations drops rows without an id or name and removes duplicates', () => {
  const stations = extractStations(
    {
      stations: [
        { id: 1, name: 'One FM', frequency: '101.1', callLetters: 'WONE' },
        { id: 1, name: 'One FM again' },
        { id: 'bad', name: 'Bad' },
        { id: 2, name: '  ' },
        { id: 3, name: 'Three FM' },
      ],
    },
    5,
  );
  assert.deepEqual(stations, [
    { id: 1, name: 'One FM', frequency: '101.1', callLetters: 'WONE', description: '' },
    { id: 3, name: 'Three FM', frequency: '', callLetters: '', description: '' },
  ]);
});

test('iheart_station tool returns Slack links directly, and handles empty or failed lookup', async () => {
  const toolbox = createToolbox({
    iheartSearch: async (query) => {
      assert.equal(query, 'z100 chicago');
      return [
        {
          name: 'Z100',
          url: 'https://www.iheart.com/live/z100-1469/',
          detail: 'New York, NY · 100.3 FM · WHTZ-FM',
        },
      ];
    },
    logger: silentLogger,
  });

  assert.equal(
    toolbox.declarations.some((item) => item.name === 'iheart_station'),
    true,
  );

  const found = await toolbox.run('iheart_station', { query: 'z100 chicago' }, { userId: 'U1' });
  assert.equal(found.direct, true);
  assert.match(found.result, /^iHeartRadio matches:\n1\. <https:\/\/www\.iheart\.com\/live\/z100-1469\/\|Z100> — New York, NY · 100\.3 FM · WHTZ-FM$/);

  const emptyQuery = await toolbox.run('iheart_station', {}, { userId: 'U1' });
  assert.equal(emptyQuery.direct, true);
  assert.equal(emptyQuery.result, STATION_EMPTY_QUERY_REPLY);

  const failing = createToolbox({
    iheartSearch: async () => {
      throw new Error('network down');
    },
    logger: silentLogger,
  });
  const failed = await failing.run('iheart_station', { query: 'z100' }, { userId: 'U1' });
  assert.equal(failed.direct, true);
  assert.equal(failed.result, STATION_SEARCH_FAILED_REPLY);

  const none = createToolbox({
    iheartSearch: async () => [],
    logger: silentLogger,
  });
  const notFound = await none.run('iheart_station', { query: 'zzzz' }, { userId: 'U1' });
  assert.equal(notFound.direct, true);
  assert.equal(notFound.result, STATION_NOT_FOUND_REPLY);
});

test('iheart_station keeps song links first and iHeartRadio stations after them', async () => {
  const toolbox = createToolbox({
    iheartSearch: async () => [
      {
        name: 'Delilah',
        url: 'https://www.iheart.com/live/delilah-1/',
        detail: 'New York, NY · iHeartRadio',
      },
    ],
    songSearch: async () => [
      {
        title: 'Happy',
        artist: 'Pharrell Williams',
        url: 'https://www.deezer.com/track/123',
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/abc.mp3',
      },
    ],
    logger: silentLogger,
  });

  const found = await toolbox.run(
    'iheart_station',
    { query: 'link to a song' },
    { userId: 'U1' },
  );
  assert.equal(found.direct, true);
  assert.equal(
    found.result,
    [
      'Song matches:',
      '1. <https://www.deezer.com/track/123|Happy> — Pharrell Williams · <https://cdnt-preview.dzcdn.net/api/1/abc.mp3|free 30-second preview>',
      '',
      'iHeartRadio matches:',
      '1. <https://www.iheart.com/live/delilah-1/|Delilah> — New York, NY · iHeartRadio',
    ].join('\n'),
  );
});

test('song_search returns song links, and uses the Free Music Archive link when no song is found', async () => {
  const toolbox = createToolbox({
    songSearch: async (query) => {
      assert.equal(query, 'Queen');
      return [
        {
          title: 'Bohemian Rhapsody',
          artist: 'Queen',
          url: 'https://www.deezer.com/track/999',
          previewUrl: '',
        },
      ];
    },
    logger: silentLogger,
  });

  assert.equal(
    toolbox.declarations.some((item) => item.name === 'song_search'),
    true,
  );
  const found = await toolbox.run('song_search', { query: 'Queen' }, { userId: 'U1' });
  assert.equal(found.direct, true);
  assert.match(
    found.result,
    /^Song matches:\n1\. <https:\/\/www\.deezer\.com\/track\/999\|Bohemian Rhapsody> — Queen$/,
  );

  const none = createToolbox({
    songSearch: async () => [],
    logger: silentLogger,
  });
  const fallback = await none.run('song_search', { query: 'Queen' }, { userId: 'U1' });
  assert.equal(fallback.direct, true);
  assert.match(
    fallback.result,
    /Free music archive: <https:\/\/freemusicarchive\.org\/search\?quicksearch=Queen\|Free Music Archive: Queen>/,
  );

  const failing = createToolbox({
    songSearch: async () => {
      throw new Error('network down');
    },
    logger: silentLogger,
  });
  const failed = await failing.run('song_search', { query: 'Queen' }, { userId: 'U1' });
  assert.equal(failed.direct, true);
  assert.match(failed.result, /Free music archive/);
});

test('web_open with no address opens iheart.com as the default page', async () => {
  assert.equal(IHEART_HOME_URL, 'https://www.iheart.com');
  const requests = [];
  const browser = createWebBrowser({
    fetchImpl: async (url) => {
      requests.push(url);
      return new Response(
        '<html><head><title>iHeartRadio</title></head><body><main><p>Listen to free radio stations.</p></main></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const toolbox = createToolbox({ browser, logger: silentLogger });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const opened = await toolbox.run('web_open', {}, context);

  assert.equal(opened.direct, true);
  assert.match(opened.result, /^Title: iHeartRadio/);
  assert.equal(requests[0], 'https://www.iheart.com/');
  assert.equal(browser.history('U1:D1').at(-1).url, 'https://www.iheart.com/');

  // A page is open, so a later request with no address still opens the default
  // site again, and back returns to the page before it.
  const again = await toolbox.run('web_open', {}, context);
  assert.match(again.result, /^Title: iHeartRadio/);
});
