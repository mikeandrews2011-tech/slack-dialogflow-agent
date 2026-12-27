import assert from 'node:assert/strict';
import test from 'node:test';

import { createGeminiService } from '../src/gemini.js';
import { createToolbox } from '../src/tools.js';
import {
  BROWSER_USER_AGENT,
  createWebBrowser,
  extractPage,
  formatPage,
  isBlockedIp,
  normalizeUrl,
  WEB_BAD_URL_REPLY,
  WEB_BLOCKED_REPLY,
  WEB_LOAD_FAILED_REPLY,
  WEB_NOT_PAGE_REPLY,
} from '../src/web.js';

const silentLogger = { error() {}, warn() {} };

function htmlResponse(html, { status = 200, headers = {} } = {}) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function cookieResponse(status, location) {
  return new Response(null, {
    status,
    headers: { location },
  });
}

function makeBrowser({ handler, lookupImpl } = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({
      url,
      method: init.method,
      headers: init.headers ?? {},
      signal: init.signal,
      redirect: init.redirect,
    });
    if (!handler) {
      throw new Error('unexpected fetch');
    }
    return handler(url, init);
  };
  const browser = createWebBrowser({
    fetchImpl,
    lookupImpl:
      lookupImpl ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
  });
  return { browser, requests };
}

const NEWS_PAGE = `<!doctype html>
<html>
  <head>
    <title>Example News</title>
    <style>.x { color: red; }</style>
    <script>var secret = "script words must not show";</script>
  </head>
  <body>
    <header><a href="/header-home">Header home</a></header>
    <nav><a href="/menu">Menu</a><a href="/menu-two">Menu two</a></nav>
    <main>
      <h1>Top story</h1>
      <p>First   paragraph about <b>the</b> weather in Chicago today.</p>
      <a href="/story-one">Story one</a>
      <a href="https://example.com/story-two">Story two</a>
      <a href="/story-three">Story three</a>
      <a href="/story-four">Story four</a>
      <a href="/story-five">Story five</a>
      <a href="/story-six">Story six</a>
      <a href="/story-seven">Story seven</a>
      <a href="/story-eight">Story eight</a>
      <a href="/story-nine">Story nine</a>
      <a href="/story-ten">Story ten</a>
      <a href="/privacy">Privacy</a>
      <a href="/login">Sign in</a>
      <a href="/story-one">Story one again</a>
      <a href="mailto:news@example.com">Email us</a>
      <a href="#top">Back to top</a>
    </main>
    <footer><a href="/footer-privacy">Footer privacy</a></footer>
  </body>
</html>`;

test('URL guard blocks private, loopback, and metadata targets', async () => {
  for (const ip of [
    '127.0.0.1',
    '127.4.5.6',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '::1',
    '::ffff:127.0.0.1',
    'fd00:ec2::254',
  ]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1']) {
    assert.equal(isBlockedIp(ip), false, ip);
  }

  const allowed = normalizeUrl('example.com');
  assert.equal(allowed.toString(), 'https://example.com/');
  assert.equal(normalizeUrl('ftp://example.com/'), null);
  assert.equal(normalizeUrl('file:///etc/passwd'), null);

  const { browser, requests } = makeBrowser({
    lookupImpl: async (host) =>
      host === 'internal.example'
        ? [{ address: '10.1.2.3', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }],
  });

  const blockedUrls = [
    'http://localhost:3000/',
    'http://127.0.0.1/',
    'http://127.9.9.9/',
    'http://10.0.0.5/',
    'http://192.168.1.10/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://100.100.100.200/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://0.0.0.0/',
    'http://internal.example/',
  ];
  for (const url of blockedUrls) {
    assert.equal(
      await browser.open({ key: 'U1:D1', url }),
      WEB_BLOCKED_REPLY,
      url,
    );
  }

  for (const url of ['ftp://example.com/', 'file:///etc/passwd', 'not a url']) {
    const reply = await browser.open({ key: 'U1:D1', url });
    assert.equal(reply, WEB_BAD_URL_REPLY, url);
  }

  // A redirect to a private address is also refused before it is fetched.
  assert.equal(await browser.back({ key: 'U1:D1' }), 'There is no earlier page in this chat.');
  assert.equal(requests.length, 0);
});

test('web_open returns the title, summary, and up to 10 clean links', async () => {
  const { browser, requests } = makeBrowser({
    handler: () => htmlResponse(NEWS_PAGE),
  });

  const reply = await browser.open({ key: 'U1:D1', url: 'example.com' });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://example.com/');
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].headers['User-Agent'], BROWSER_USER_AGENT);
  assert.match(requests[0].headers['User-Agent'], /Mozilla\/5\.0/);
  assert.ok(requests[0].signal instanceof AbortSignal);

  const lines = reply.split('\n');
  assert.equal(lines[0], 'Title: Example News');
  assert.equal(lines[1], 'URL: https://example.com/');
  assert.equal(
    lines[2],
    'Summary: First paragraph about the weather in Chicago today.',
  );
  assert.doesNotMatch(reply, /script words/);
  assert.doesNotMatch(reply, /header-home|Menu|Privacy|Sign in|mailto:|#top/i);

  const numbered = lines.filter((line) => /^\d+\. /.test(line));
  assert.equal(numbered.length, 10);
  assert.equal(
    numbered[0],
    '1. Story one — https://example.com/story-one',
  );
  assert.equal(
    numbered[1],
    '2. Story two — https://example.com/story-two',
  );
  assert.equal(
    numbered[9],
    '10. Story ten — https://example.com/story-ten',
  );
});

test('web_open caps the page size it reads', async () => {
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > 50) {
        controller.close();
        return;
      }
      const chunk = new TextEncoder().encode(
        `<p>${'a'.repeat(100)}</p>`,
      );
      controller.enqueue(chunk);
    },
  });

  const browser = createWebBrowser({
    fetchImpl: async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    maxBytes: 250,
  });

  const reply = await browser.open({ key: 'U1:D1', url: 'https://big.example/' });
  assert.match(reply, /^Title: big\.example/);
  assert.ok(pulls <= 4, `reads ${pulls} chunks`);
});

test('web_open reports failures plainly and checks redirect targets', async () => {
  const fail = makeBrowser({
    handler: () => new Response('server error', { status: 500 }),
  });
  assert.equal(
    await fail.browser.open({ key: 'U1:D1', url: 'https://example.com/' }),
    WEB_LOAD_FAILED_REPLY,
  );

  const crash = makeBrowser({
    handler: () => {
      throw new Error('socket hang up');
    },
  });
  assert.equal(
    await crash.browser.open({ key: 'U1:D1', url: 'https://example.com/' }),
    WEB_LOAD_FAILED_REPLY,
  );

  const pdf = makeBrowser({
    handler: () =>
      htmlResponse('%PDF-1.4', {
        headers: { 'content-type': 'application/pdf' },
      }),
  });
  assert.equal(
    await pdf.browser.open({ key: 'U1:D1', url: 'https://example.com/file.pdf' }),
    WEB_NOT_PAGE_REPLY,
  );

  const sneaky = makeBrowser({
    handler: () => cookieResponse(302, 'http://127.0.0.1/secret'),
  });
  assert.equal(
    await sneaky.browser.open({ key: 'U1:D1', url: 'https://example.com/' }),
    WEB_BLOCKED_REPLY,
  );
  assert.equal(sneaky.requests.length, 1);

  const moved = makeBrowser({
    handler: (url) => {
      if (url === 'https://example.com/old') {
        return cookieResponse(301, '/new');
      }
      return htmlResponse('<title>New place</title><main>Fresh page.</main>');
    },
  });
  const reply = await moved.browser.open({
    key: 'U1:D1',
    url: 'https://example.com/old',
  });
  assert.match(reply, /^Title: New place/);
  assert.equal(moved.requests.length, 2);
  assert.equal(moved.requests[1].url, 'https://example.com/new');
});

const LINK_PAGES = {
  'https://example.com/': `<!doctype html><html><head><title>Start page</title></head>
    <body><main><p>Start text here.</p>
      <a href="/page-b">Page B</a>
      <a href="/page-c">Page C</a>
    </main></body></html>`,
  'https://example.com/page-b': `<!doctype html><html><head><title>Page B</title></head>
    <body><main><p>Bee text.</p><a href="/page-c">Page C again</a></main></body></html>`,
  'https://example.com/page-c': `<!doctype html><html><head><title>Page C</title></head>
    <body><main><p>Sea text.</p></main></body></html>`,
};

test('open link N and back work in one conversation only', async () => {
  const { browser, requests } = makeBrowser({
    handler: (url) => htmlResponse(LINK_PAGES[url] ?? '<title>Missing</title>'),
  });
  const key = 'U1:D1';

  assert.match(
    await browser.open({ key, url: 'https://example.com/' }),
    /^Title: Start page/,
  );
  assert.match(
    await browser.open({ key, link: 2 }),
    /^Title: Page C/,
  );
  assert.equal(requests.at(-1).url, 'https://example.com/page-c');

  assert.match(await browser.back({ key }), /^Title: Start page/);

  assert.match(await browser.open({ key, link: 1 }), /^Title: Page B/);
  assert.match(await browser.back({ key }), /^Title: Start page/);
  assert.equal(
    await browser.back({ key }),
    'There is no earlier page in this chat.',
  );

  assert.match(
    await browser.open({ key, link: 99 }),
    /I do not have a link 99 on this page\./,
  );

  // A different user or channel has its own history.
  assert.equal(
    await browser.open({ key: 'U2:D1', link: 1 }),
    'Open a web page first, then say which link number.',
  );
  assert.equal(
    await browser.back({ key: 'U1:C9' }),
    'There is no earlier page in this chat.',
  );
});

test('web history keeps only the last 10 pages per conversation', async () => {
  const { browser } = makeBrowser({
    handler: (url) => {
      const name = new URL(url).pathname.replace('/', '') || 'home';
      return htmlResponse(
        `<html><head><title>Page ${name}</title></head><body><main>Text ${name}.</main></body></html>`,
      );
    },
  });
  const key = 'U1:D1';

  for (let i = 1; i <= 12; i += 1) {
    const reply = await browser.open({
      key,
      url: `https://example.com/p${i}`,
    });
    assert.match(reply, new RegExp(`^Title: Page p${i}`));
  }

  assert.equal(browser.history(key).length, 10);
  assert.equal(browser.history(key)[0].url, 'https://example.com/p3');

  for (let i = 0; i < 8; i += 1) {
    await browser.back({ key });
  }
  assert.equal(browser.history(key).length, 2);
  assert.equal(
    await browser.back({ key }),
    'Title: Page p3\nURL: https://example.com/p3\nSummary: Text p3.\n\nLinks: none.',
  );
  assert.equal(
    await browser.back({ key }),
    'There is no earlier page in this chat.',
  );
});

test('the web tools use the conversation history and format pages', async () => {
  const { browser } = makeBrowser({
    handler: (url) =>
      htmlResponse(
        url === 'https://www.iheart.com/'
          ? '<html><head><title>iHeartRadio</title></head><body><main><p>Listen to free radio stations.</p></main></body></html>'
          : LINK_PAGES[url] ?? '<title>Missing</title>',
      ),
  });
  const toolbox = createToolbox({ browser, logger: silentLogger });

  assert.deepEqual(
    toolbox.declarations.slice(0, 9).map((item) => item.name),
    [
      'web_lookup',
      'add_todo',
      'list_todos',
      'complete_todo',
      'get_current_time',
      'web_open',
      'web_back',
      'song_search',
      'iheart_station',
    ],
  );

  const context = { userId: 'U1', conversationKey: 'D1' };
  const opened = await toolbox.run(
    'web_open',
    { url: 'example.com' },
    context,
  );
  assert.equal(opened.direct, true);
  assert.match(opened.result, /^Title: Start page/);

  const link = await toolbox.run('web_open', { link_number: 1 }, context);
  assert.equal(link.direct, true);
  assert.match(link.result, /^Title: Page B/);

  const back = await toolbox.run('web_back', {}, context);
  assert.equal(back.direct, true);
  assert.match(back.result, /^Title: Start page/);

  // No address: open iHeartRadio as the default page.
  const defaultValue = await toolbox.run('web_open', {}, context);
  assert.equal(defaultValue.direct, true);
  assert.match(defaultValue.result, /^Title: iHeartRadio/);
  assert.equal(
    browser.history('U1:D1').at(-1).url,
    'https://www.iheart.com/',
  );

  const otherUser = await toolbox.run(
    'web_back',
    {},
    { userId: 'U2', conversationKey: 'D1' },
  );
  assert.equal(otherUser.result, 'There is no earlier page in this chat.');
});

test('web_open is offered to Gemini and returns direct page text', async () => {
  const { browser } = makeBrowser({
    handler: () => htmlResponse(NEWS_PAGE),
  });
  const toolbox = createToolbox({ browser, logger: silentLogger });
  const geminiRequests = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      geminiRequests.push(JSON.parse(init.body));
      if (geminiRequests.length === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'web_open',
                        args: { url: 'example.com' },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Opened.' }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const reply = await service.generateReply({
    text: 'open example.com',
    userId: 'U1',
    conversationKey: 'D1',
  });

  assert.match(reply, /^Title: Example News/);
  assert.equal(geminiRequests.length, 1);
  assert.ok(
    geminiRequests[0].tools[0].functionDeclarations.some(
      (item) => item.name === 'web_open',
    ),
  );
});

test('extractPage still reads a page cut off by the size limit', () => {
  const truncated =
    '<html><head><title>Big Site</title></head><body><header><a href="/login">Log in</a></header><main><p>Main text of the big page is here.</p><a href="/live/show-1/">Show one</a><div>cut off mid page';
  const page = extractPage(truncated, 'https://www.iheart.com/');
  assert.equal(page.title, 'Big Site');
  assert.equal(page.summary, 'Main text of the big page is here.');
  assert.deepEqual(page.links, [
    { text: 'Show one', url: 'https://www.iheart.com/live/show-1/' },
  ]);
});

test('extractPage and formatPage handle a page with no links or text', () => {
  const page = extractPage(
    '<html><head><title>Bare</title></head><body></body></html>',
    'https://bare.example/',
  );
  assert.deepEqual(page, {
    title: 'Bare',
    summary: '',
    links: [],
  });
  assert.equal(
    formatPage({ url: 'https://bare.example/', ...page }),
    'Title: Bare\nURL: https://bare.example/\nSummary: There is no main text on this page.\n\nLinks: none.',
  );
});
