import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createPreloadCache } from '../src/cache.js';

const SIGNING_SECRET = 'test-signing-secret';
const TOKEN = 'test-webhook-token';
const SESSION = 'projects/slack-bot-518722/agent/sessions/call-1';

async function startTestServer({
  webhookToken = TOKEN,
  cache,
  now,
  weatherLookup,
  newsSearch,
  sportsFetch,
  warmOnStart = false,
} = {}) {
  const calls = { detectIntentDetailed: [], ai: [], backupAi: [] };
  const dialogflow = {
    async detectIntent() {
      return 'Default reply.';
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return { reply: 'Fallback.', isFallback: true };
    },
  };

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    postMessage: async () => {},
    dialogflowWebhookToken: webhookToken,
    webhookOptions: {
      cache,
      now,
      weatherLookup,
      newsSearch,
      sportsFetch,
      warmOnStart,
    },
    logger: { error() {}, warn() {} },
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

  return { calls, baseUrl, close, app };
}

function phoneBody(text) {
  return {
    session: SESSION,
    queryResult: {
      queryText: text,
      parameters: {},
      fulfillmentText: 'Fallback.',
      intent: { displayName: 'Default Fallback Intent' },
      intentDetectionConfidence: 1,
    },
    originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
  };
}

async function postPhone(baseUrl, text) {
  const response = await fetch(`${baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': TOKEN,
    },
    body: JSON.stringify(phoneBody(text)),
  });
  return response.json();
}

test('/warm and /warm/status require the webhook token', async (t) => {
  const cache = createPreloadCache({
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: async () => [{ title: 'Headline', source: '', published: '' }],
    sportsFetcher: async () => [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }],
    logger: { error() {} },
  });
  const ctx = await startTestServer({ cache });
  t.after(ctx.close);

  const noToken = await fetch(`${ctx.baseUrl}/warm`, { method: 'POST' });
  assert.equal(noToken.status, 401);

  const wrong = await fetch(`${ctx.baseUrl}/warm`, {
    method: 'POST',
    headers: { 'x-webhook-token': 'wrong' },
  });
  assert.equal(wrong.status, 401);

  const statusNoToken = await fetch(`${ctx.baseUrl}/warm/status`);
  assert.equal(statusNoToken.status, 401);

  const getWarm = await fetch(`${ctx.baseUrl}/warm`, {
    method: 'GET',
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(getWarm.status, 200);

  const closed = await startTestServer({
    webhookToken: '',
    cache: createPreloadCache({
      weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
      newsSearch: async () => [{ title: 'Headline', source: '', published: '' }],
      sportsFetcher: async () => [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }],
      logger: { error() {} },
    }),
  });
  t.after(closed.close);
  const closedWarm = await fetch(`${closed.baseUrl}/warm`, {
    method: 'POST',
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(closedWarm.status, 401);
});

test('/warm refreshes caches and /warm/status reports last refresh and age', async (t) => {
  let current = 50_000_000;
  const cache = createPreloadCache({
    now: () => current,
    weatherLookup: async (city) => ({ temperature: 34, phrase: 'cloudy', place: city }),
    newsSearch: async () => [{ title: 'Storm hits Minneapolis', source: '', published: '' }],
    sportsFetcher: async () => [
      { key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Packers and won 24 to 17.' },
      { key: 'twins', team: 'Twins', summary: 'The Twins last played the Tigers and lost 2 to 5.' },
    ],
    logger: { error() {} },
  });
  const ctx = await startTestServer({ cache });
  t.after(ctx.close);

  const warm = await fetch(`${ctx.baseUrl}/warm`, {
    method: 'POST',
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(warm.status, 200);
  const report = await warm.json();
  assert.equal(report.refreshedAt, new Date(current).toISOString());
  assert.equal(report.weather.minneapolis.ok, true);
  assert.equal(report.news.ok, true);
  assert.equal(report.sports.ok, true);
  assert.equal(report.sports.teams, 2);

  current += 90_000;
  const statusResponse = await fetch(`${ctx.baseUrl}/warm/status`, {
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.weather.ageSeconds, 90);
  assert.equal(status.weather.fresh, true);
  assert.equal(status.news.ageSeconds, 90);
  assert.equal(status.sports.ageSeconds, 90);
  assert.equal(
    status.sports.lastUpdated,
    new Date(50_000_000).toISOString(),
  );
});

test('service startup prewarms the weather cache for phone calls', async (t) => {
  let weatherCalls = 0;
  let newsCalls = 0;
  let sportsCalls = 0;
  const ctx = await startTestServer({
    warmOnStart: true,
    weatherLookup: async (city) => {
      weatherCalls += 1;
      return { temperature: 31, phrase: 'clear', place: city };
    },
    newsSearch: async () => {
      newsCalls += 1;
      return [{ title: 'Headline', source: '', published: '' }];
    },
    sportsFetch: async () => {
      sportsCalls += 1;
      return [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }];
    },
  });
  t.after(ctx.close);

  let status = null;
  for (let i = 0; i < 40; i += 1) {
    const response = await fetch(`${ctx.baseUrl}/warm/status`, {
      headers: { 'x-webhook-token': TOKEN },
    });
    status = await response.json();
    if (status.weather?.fresh) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(status.weather.fresh, true);
  assert.equal(weatherCalls, 1);
  assert.equal(newsCalls, 1);
  assert.equal(sportsCalls, 1);

  const phone = await postPhone(ctx.baseUrl, 'what is the weather in minneapolis');
  assert.equal(
    phone.fulfillmentText,
    'It is 31 degrees and clear in Minneapolis right now.',
  );
  assert.equal(weatherCalls, 1, 'the phone call uses the startup-warmed copy');
});

test('phone sports answers use the warm cache and refetch from ESPN when empty or stale', async (t) => {
  let current = 60_000_000;
  let sportsCalls = 0;
  const cache = createPreloadCache({
    now: () => current,
    weatherLookup: async () => ({ temperature: 34, phrase: 'cloudy', place: 'Minneapolis' }),
    newsSearch: async () => [{ title: 'Headline', source: '', published: '' }],
    sportsFetcher: async () => {
      sportsCalls += 1;
      return [
        { key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Green Bay Packers and won 24 to 17.' },
        { key: 'twins', team: 'Twins', summary: 'The Twins next play the Tigers on Sunday, December 27 at 1:00 PM.' },
      ];
    },
    logger: { error() {} },
  });
  const ctx = await startTestServer({ cache });
  t.after(ctx.close);

  // An empty cache uses ESPN as the fallback instead of the stale line.
  const cold = await postPhone(ctx.baseUrl, 'minnesota sports');
  assert.match(cold.fulfillmentText, /The Vikings last played/);
  assert.equal(sportsCalls, 1);

  // A Chicago sports phrase is no longer a fast path and falls through.
  const chicago = await postPhone(ctx.baseUrl, 'chicago sports');
  assert.equal(chicago.fulfillmentText, 'Fallback.');
  assert.equal(ctx.calls.ai.length, 0);

  const warm = await fetch(`${ctx.baseUrl}/warm`, {
    method: 'POST',
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(warm.status, 200);
  assert.equal(sportsCalls, 2);

  const vikings = await postPhone(ctx.baseUrl, 'how are the vikings doing');
  assert.equal(
    vikings.fulfillmentText,
    'The Vikings last played the Green Bay Packers and won 24 to 17.',
  );

  const twins = await postPhone(ctx.baseUrl, 'how are the twins doing');
  assert.match(twins.fulfillmentText, /^The Twins next play the Tigers/);

  const all = await postPhone(ctx.baseUrl, 'minnesota sports');
  assert.match(all.fulfillmentText, /The Vikings last played/);
  assert.match(all.fulfillmentText, /The Twins next play/);

  const score = await postPhone(ctx.baseUrl, 'vikings score');
  assert.match(score.fulfillmentText, /won 24 to 17/);
  assert.equal(sportsCalls, 2, 'fresh cached scores do not call ESPN again');

  current += 2 * 60 * 60 * 1000 + 1;
  const stale = await postPhone(ctx.baseUrl, 'vikings score');
  assert.match(stale.fulfillmentText, /won 24 to 17/);
  assert.equal(sportsCalls, 3, 'a stale cache refetches from ESPN');
});

test('phone weather and news questions reuse fresh cached copies', async (t) => {
  let current = 70_000_000;
  let weatherCalls = 0;
  let newsCalls = 0;
  const cache = createPreloadCache({
    now: () => current,
    weatherLookup: async () => {
      weatherCalls += 1;
      return { temperature: 34, phrase: 'cloudy', place: 'Minneapolis' };
    },
    newsSearch: async () => {
      newsCalls += 1;
      return [{ title: 'Storm hits Minneapolis', source: '', published: '' }];
    },
    sportsFetcher: async () => [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings won.' }],
    logger: { error() {} },
  });
  const ctx = await startTestServer({ cache });
  t.after(ctx.close);

  const weatherOne = await postPhone(ctx.baseUrl, "What's the weather?");
  const weatherTwo = await postPhone(ctx.baseUrl, 'weather in Minneapolis');
  assert.equal(
    weatherOne.fulfillmentText,
    'It is 34 degrees and cloudy in Minneapolis right now.',
  );
  assert.equal(weatherTwo.fulfillmentText, weatherOne.fulfillmentText);
  assert.equal(weatherCalls, 1);

  const newsOne = await postPhone(ctx.baseUrl, "What's the news?");
  const newsTwo = await postPhone(ctx.baseUrl, 'headlines');
  assert.match(newsOne.fulfillmentText, /Storm hits Minneapolis/);
  assert.match(newsTwo.fulfillmentText, /Storm hits Minneapolis/);
  assert.equal(newsCalls, 1);

  current += 60 * 60 * 1000 + 1;
  await postPhone(ctx.baseUrl, 'headlines');
  assert.equal(newsCalls, 2, 'after 60 minutes news fetches again');
  assert.equal(ctx.calls.ai.length, 0);
});
