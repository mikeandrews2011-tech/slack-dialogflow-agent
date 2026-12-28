import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractHttpUrls,
  NO_REAL_SOURCE_REPLY,
  verifyReplyLinks,
} from '../src/reply-links.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];

test('extractHttpUrls finds bare, Slack, Markdown, and image URLs', () => {
  const text = [
    'Bare: https://example.com/a.',
    'Slack: <https://example.com/b|Page B>',
    'Markdown: [Page C](https://example.com/c)',
    'Image: ![Photo](https://example.com/photo.jpg)',
    'Auto: <https://example.com/d>',
  ].join('\n');

  assert.deepEqual(extractHttpUrls(text), [
    'https://example.com/a',
    'https://example.com/b',
    'https://example.com/c',
    'https://example.com/photo.jpg',
    'https://example.com/d',
  ]);
});

test('a reply with no URLs is unchanged', async () => {
  const result = await verifyReplyLinks('No links here.');
  assert.equal(result.ok, true);
  assert.equal(result.reply, 'No links here.');
  assert.deepEqual(result.urls, []);
});

test('a failed link replaces the whole reply with the honest line', async () => {
  let fetchCalls = 0;
  const result = await verifyReplyLinks(
    'See https://example.com/made-up and ![photo](https://example.com/fake.jpg)',
    {
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('not found', { status: 404 });
      },
      lookupImpl: publicLookup,
    },
  );

  assert.equal(fetchCalls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.reply, NO_REAL_SOURCE_REPLY);
  assert.doesNotMatch(result.reply, /https?:\/\//);
  assert.equal(result.failedUrls.length, 2);
});

test('a real URL that fetches OK passes and redirects are checked safely', async () => {
  const requests = [];
  const result = await verifyReplyLinks(
    'Open https://example.com/start',
    {
      fetchImpl: async (url) => {
        requests.push(url);
        if (url === 'https://example.com/start') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://example.com/final' },
          });
        }
        return new Response('ok', { status: 200 });
      },
      lookupImpl: publicLookup,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.reply, 'Open https://example.com/start');
  assert.deepEqual(requests, [
    'https://example.com/start',
    'https://example.com/final',
  ]);
});

test('a URL from a real tool result passes without a network fetch', async () => {
  let fetchCalls = 0;
  const result = await verifyReplyLinks(
    'Song: <https://www.deezer.com/track/123|Happy>',
    {
      sourceUrls: ['https://www.deezer.com/track/123'],
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('ok', { status: 200 });
      },
      lookupImpl: publicLookup,
    },
  );

  assert.equal(fetchCalls, 0);
  assert.equal(result.ok, true);
  assert.match(result.reply, /deezer\.com\/track\/123/);
});

test('private and local addresses do not pass the link check', async () => {
  let fetchCalls = 0;
  const result = await verifyReplyLinks('See http://127.0.0.1/secret', {
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    },
    lookupImpl: publicLookup,
  });

  assert.equal(fetchCalls, 0);
  assert.equal(result.ok, false);
  assert.equal(result.reply, NO_REAL_SOURCE_REPLY);
});
