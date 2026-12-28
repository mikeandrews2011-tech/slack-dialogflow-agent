import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BBC_NEWS_RSS_URL,
  buildDuckDuckGoUrl,
  buildGoogleNewsRssUrl,
  buildNewsFeeds,
  NPR_NEWS_RSS_URL,
  parseDuckDuckGo,
  parseNewsRss,
  searchDuckDuckGo,
  searchNews,
  searchNewsItems,
  searchWeb,
} from '../src/search.js';

const RSS = `<?xml version="1.0"?>
<rss><channel>
<item>
  <title>Storm hits Chicago &amp; suburbs - WGN News</title>
  <link>https://news.google.com/rss/articles/one</link>
  <pubDate>Sat, 26 Dec 2026 14:00:00 GMT</pubDate>
  <source url="https://wgntv.com">WGN News</source>
</item>
<item>
  <title><![CDATA[City council votes on budget]]></title>
  <link>https://news.google.com/rss/articles/two</link>
  <pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate>
</item>
<item>
  <title>Third headline</title>
  <link>https://news.google.com/rss/articles/three</link>
</item>
</channel></rss>`;

test('Google News RSS URL includes the query and US settings', () => {
  const url = new URL(buildGoogleNewsRssUrl('current news Chicago'));
  assert.equal(url.hostname, 'news.google.com');
  assert.equal(url.pathname, '/rss/search');
  assert.equal(url.searchParams.get('q'), 'current news Chicago');
  assert.equal(url.searchParams.get('hl'), 'en-US');
  assert.equal(url.searchParams.get('gl'), 'US');
  assert.equal(url.searchParams.get('ceid'), 'US:en');
});

test('parseNewsRss reads titles, sources, and dates, and strips the source suffix', () => {
  const items = parseNewsRss(RSS);
  assert.equal(items.length, 3);
  assert.equal(items[0].title, 'Storm hits Chicago & suburbs');
  assert.equal(items[0].source, 'WGN News');
  assert.match(items[0].published, /Dec 26/);
  assert.equal(items[1].title, 'City council votes on budget');
  assert.equal(items[1].source, '');
  assert.equal(items[2].title, 'Third headline');
  assert.equal(parseNewsRss(RSS, 2).length, 2);
});

test('searchNews fetches the free news feed and returns plain headlines', async () => {
  const requests = [];
  const result = await searchNews('current news', {
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(RSS, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
      });
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(
    new URL(requests[0].url).searchParams.get('q'),
    'current news',
  );
  assert.match(requests[0].init.headers['User-Agent'], /Mozilla\/5\.0/);
  assert.match(result, /^News results for "current news":/);
  assert.match(result, /1\. Storm hits Chicago & suburbs \(WGN News/);
  assert.match(result, /2\. City council votes on budget/);
  assert.doesNotMatch(result, /https?:\/\//);
});

test('searchNews rejects HTTP errors and empty feeds', async () => {
  await assert.rejects(
    searchNews('news', {
      fetchImpl: async () => new Response('denied', { status: 503 }),
    }),
    /HTTP 503/,
  );
  await assert.rejects(
    searchNews('news', {
      fetchImpl: async () => new Response('<rss><channel></channel></rss>'),
    }),
    /returned no items/,
  );
  await assert.rejects(searchNews('  '), /must not be empty/);
});

test('DuckDuckGo instant answer is parsed into plain text', async () => {
  const url = new URL(buildDuckDuckGoUrl('what is Docker'));
  assert.equal(url.hostname, 'api.duckduckgo.com');
  assert.equal(url.searchParams.get('q'), 'what is Docker');
  assert.equal(url.searchParams.get('format'), 'json');
  assert.equal(url.searchParams.get('no_html'), '1');

  const data = {
    Heading: 'Docker',
    AbstractText: 'Docker is a tool for containers.',
    AbstractSource: 'Wikipedia',
    Answer: '',
    RelatedTopics: [
      { Text: 'Docker Compose is a tool for multi-container apps.' },
      { Name: 'Group', Topics: [{ Text: 'Ignored nested topic' }] },
    ],
  };
  const lines = parseDuckDuckGo(data);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Docker: Docker is a tool for containers\. \(Wikipedia\)$/);
  assert.equal(lines[1], 'Docker Compose is a tool for multi-container apps.');

  const result = await searchDuckDuckGo('what is Docker', {
    fetchImpl: async () =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.match(result, /Docker is a tool for containers/);

  await assert.rejects(
    searchDuckDuckGo('something', {
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
    }),
    /returned no answer/,
  );
});

test('searchWeb uses news first for current news and falls back to DuckDuckGo', async () => {
  const urls = [];
  const result = await searchWeb('current news', {
    fetchImpl: async (url) => {
      urls.push(new URL(url).hostname);
      if (new URL(url).hostname === 'news.google.com') {
        return new Response(RSS, { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    },
  });
  assert.deepEqual(urls, ['news.google.com']);
  assert.match(result, /Storm hits Chicago/);

  const fallbackUrls = [];
  const fallback = await searchWeb('current news', {
    fetchImpl: async (url) => {
      fallbackUrls.push(new URL(url).hostname);
      if (new URL(url).hostname === 'news.google.com') {
        return new Response('denied', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          Heading: 'News',
          AbstractText: 'Today is quiet.',
        }),
        { status: 200 },
      );
    },
  });
  assert.deepEqual(fallbackUrls, [
    'news.google.com',
    'feeds.npr.org',
    'feeds.bbci.co.uk',
    'api.duckduckgo.com',
  ]);
  assert.match(fallback, /Today is quiet/);
});

test('searchWeb uses DuckDuckGo first for a factual question', async () => {
  const urls = [];
  const result = await searchWeb('what is Docker', {
    fetchImpl: async (url) => {
      urls.push(new URL(url).hostname);
      if (new URL(url).hostname === 'api.duckduckgo.com') {
        return new Response(
          JSON.stringify({
            Heading: 'Docker',
            AbstractText: 'Docker is a tool for containers.',
          }),
          { status: 200 },
        );
      }
      return new Response(RSS, { status: 200 });
    },
  });
  assert.deepEqual(urls, ['api.duckduckgo.com']);
  assert.match(result, /Docker is a tool for containers/);
});

const NPR_RSS = `<?xml version="1.0"?>
<rss><channel>
<item>
  <title>NPR headline one</title>
  <pubDate>Sat, 26 Dec 2026 15:00:00 GMT</pubDate>
</item>
<item>
  <title>NPR headline two</title>
</item>
</channel></rss>`;

const BBC_RSS = `<?xml version="1.0"?>
<rss><channel>
<item>
  <title>BBC headline one</title>
  <pubDate>Sat, 26 Dec 2026 16:00:00 GMT</pubDate>
</item>
</channel></rss>`;

test('buildNewsFeeds puts Google News first, then NPR, then BBC', () => {
  const feeds = buildNewsFeeds('current news');
  assert.deepEqual(
    feeds.map((feed) => feed.name),
    ['Google News', 'NPR', 'BBC'],
  );
  assert.equal(feeds[0].url, buildGoogleNewsRssUrl('current news'));
  assert.equal(feeds[1].url, NPR_NEWS_RSS_URL);
  assert.equal(feeds[2].url, BBC_NEWS_RSS_URL);
  assert.equal(NPR_NEWS_RSS_URL, 'https://feeds.npr.org/1001/rss.xml');
  assert.equal(BBC_NEWS_RSS_URL, 'https://feeds.bbci.co.uk/news/rss.xml');
});

test('news search uses NPR when Google News fails or returns no items', async () => {
  const requested = [];
  const items = await searchNewsItems('current news', {
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      requested.push(host);
      if (host === 'news.google.com') {
        return new Response('Sorry...', { status: 429 });
      }
      if (host === 'feeds.npr.org') {
        return new Response(NPR_RSS, { status: 200 });
      }
      return new Response(BBC_RSS, { status: 200 });
    },
  });
  assert.deepEqual(requested, ['news.google.com', 'feeds.npr.org']);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'NPR headline one');

  // An empty Google News feed also falls through to NPR.
  requested.length = 0;
  const emptyGoogle = await searchNewsItems('current news', {
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      requested.push(host);
      if (host === 'news.google.com') {
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      }
      return new Response(NPR_RSS, { status: 200 });
    },
  });
  assert.deepEqual(requested, ['news.google.com', 'feeds.npr.org']);
  assert.equal(emptyGoogle[0].title, 'NPR headline one');
});

test('news search uses BBC when Google News and NPR fail', async () => {
  const requested = [];
  const items = await searchNewsItems('current news', {
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      requested.push(host);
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
    },
  });
  assert.deepEqual(requested, [
    'news.google.com',
    'feeds.npr.org',
    'feeds.bbci.co.uk',
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'BBC headline one');
});

test('news search fails only when all three sources fail', async () => {
  const requested = [];
  await assert.rejects(
    searchNewsItems('current news', {
      fetchImpl: async (url) => {
        requested.push(new URL(url).hostname);
        return new Response('down', { status: 503 });
      },
    }),
    /Google News: HTTP 503; NPR: HTTP 503; BBC: HTTP 503/,
  );
  assert.deepEqual(requested, [
    'news.google.com',
    'feeds.npr.org',
    'feeds.bbci.co.uk',
  ]);
});
