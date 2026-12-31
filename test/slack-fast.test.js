import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createPreloadCache } from '../src/cache.js';
import { createGeminiService } from '../src/gemini.js';
import { createMessagingService } from '../src/messaging.js';
import { createToolbox } from '../src/tools.js';
import { createStateStore } from '../src/state-store.js';
import { NEWS_STALE_REPLY } from '../src/phone.js';
import {
  SPORTS_SERVICE_FAILED_REPLY,
  SPORTS_STALE_REPLY,
} from '../src/sports.js';
import { PHONE_WEATHER_FAILED_REPLY } from '../src/weather.js';
import { SMART_FALLBACK_REPLY } from '../src/brain.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const silentLogger = { error() {}, warn() {}, log() {} };

async function startSlackServer({
  ai,
  backupAi,
  webhookOptions = {},
  dialogflowResult,
  google,
  messaging,
  linkSummaries,
} = {}) {
  const calls = {
    detectIntentDetailed: [],
    ai: [],
    backupAi: [],
    youtube: [],
    postMessage: [],
  };
  const events = [];
  const dialogflow = {
    async detectIntent() {
      return AGENT_REPLY;
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      if (typeof dialogflowResult === 'function') {
        return dialogflowResult(input);
      }
      return (
        dialogflowResult ?? {
          reply: 'Fallback.',
          isFallback: true,
          intentName: 'Default Fallback Intent',
          confidence: 0.5,
        }
      );
    },
  };
  const aiService = {
    async generateReply(input) {
      calls.ai.push(input);
      return ai ? ai(input) : 'AI answer.';
    },
  };
  if (webhookOptions.youtubeLatest) {
    aiService.lookupYouTubeLatest = async (input) => {
      calls.youtube.push(input);
      return webhookOptions.youtubeLatest(input);
    };
  }
  let backupService;
  if (backupAi) {
    backupService = {
      async generateReply(input) {
        calls.backupAi.push(input);
        return backupAi(input);
      },
    };
  }
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    ai: aiService,
    backupAi: backupService,
    ...(google ? { google } : {}),
    ...(messaging ? { messaging } : {}),
    ...(linkSummaries ? { linkSummaries } : {}),
    webhookOptions,
    eventLogger: { logEvent: (event) => events.push(event) },
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { app, calls, events, baseUrl, close };
}

async function sendSlack(baseUrl, text, { user = 'U1' } = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-${Math.random().toString(36).slice(2)}`,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user,
      text,
      ts: '1700000000.000200',
    },
  });
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature,
    },
    body: rawBody,
  });
}

async function timedSlack(ctx, text, { user } = {}) {
  const started = Date.now();
  await sendSlack(ctx.baseUrl, text, user ? { user } : {});
  await ctx.app.locals.waitForIdle();
  return { elapsed: Date.now() - started, reply: ctx.calls.postMessage.at(-1)?.text };
}

function makeCache({ now, weatherLookup, newsSearch, sportsFetcher }) {
  return createPreloadCache({
    now: () => now.value,
    weatherLookup:
      weatherLookup ??
      (async (city) => ({ temperature: 34, phrase: 'cloudy', place: city })),
    newsSearch:
      newsSearch ??
      (async () => [{ title: 'Storm hits Minneapolis', source: '', published: '' }]),
    sportsFetcher:
      sportsFetcher ??
      (async () => [
        {
          key: 'vikings',
          team: 'Vikings',
          summary: 'The Vikings last played the Bears and won 24 to 17.',
        },
      ]),
    logger: silentLogger,
  });
}

test('Slack fresh cache answers weather, news, and sports under 1 second with no AI', async (t) => {
  const now = { value: Date.parse('2026-12-29T15:00:00Z') };
  let weatherCalls = 0;
  let newsCalls = 0;
  let sportsCalls = 0;
  const cache = makeCache({
    now,
    weatherLookup: async (city) => {
      weatherCalls += 1;
      return { temperature: 34, phrase: 'cloudy', place: city };
    },
    newsSearch: async () => {
      newsCalls += 1;
      return [{ title: 'Storm hits Minneapolis', source: '', published: '' }];
    },
    sportsFetcher: async () => {
      sportsCalls += 1;
      return [
        {
          key: 'vikings',
          team: 'Vikings',
          summary: 'The Vikings last played the Bears and won 24 to 17.',
        },
      ];
    },
  });
  const ctx = await startSlackServer({
    // Dialogflow is slow here: the quick cap must keep cache answers under 1 s.
    dialogflowResult: () => new Promise(() => {}),
    webhookOptions: { cache, now: () => new Date(now.value) },
  });
  t.after(ctx.close);
  await ctx.app.locals.preloadCache.refreshAll();

  const weather = await timedSlack(ctx, 'what is the weather in Minneapolis?');
  assert.match(weather.reply, /It is 34 degrees and cloudy in Minneapolis right now\./);
  assert.ok(weather.elapsed < 1000, `weather took ${weather.elapsed} ms`);

  const news = await timedSlack(ctx, "what's the news?");
  assert.match(news.reply, /Headlines: Storm hits Minneapolis\./);
  assert.ok(news.elapsed < 1000, `news took ${news.elapsed} ms`);

  const sports = await timedSlack(ctx, 'minnesota sports');
  assert.match(sports.reply, /The Vikings last played the Bears/);
  assert.ok(sports.elapsed < 1000, `sports took ${sports.elapsed} ms`);

  assert.equal(weatherCalls, 1);
  assert.equal(newsCalls, 1);
  assert.equal(sportsCalls, 1);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 3);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
});

test('Slack stale weather, news, and sports say so plainly without a slow lookup', async (t) => {
  const now = { value: Date.parse('2026-12-29T15:00:00Z') };
  let weatherCalls = 0;
  let newsCalls = 0;
  let sportsCalls = 0;
  const cache = makeCache({
    now,
    weatherLookup: async (city) => {
      weatherCalls += 1;
      return { temperature: 34, phrase: 'cloudy', place: city };
    },
    newsSearch: async () => {
      newsCalls += 1;
      return [{ title: 'Storm hits Minneapolis', source: '', published: '' }];
    },
    sportsFetcher: async () => {
      sportsCalls += 1;
      return [
        {
          key: 'vikings',
          team: 'Vikings',
          summary: 'The Vikings last played the Bears and won 24 to 17.',
        },
      ];
    },
  });
  const ctx = await startSlackServer({
    webhookOptions: { cache, now: () => new Date(now.value) },
  });
  t.after(ctx.close);
  await ctx.app.locals.preloadCache.refreshAll();

  // Weather is stale after 30 minutes, still inside the 2 hour stale limit.
  now.value += 31 * 60 * 1000;
  const weather = await timedSlack(ctx, 'what is the weather in Minneapolis?');
  assert.match(weather.reply, /^As of my last check, it is 34 degrees and cloudy in Minneapolis\./);
  assert.ok(weather.elapsed < 1000, `weather took ${weather.elapsed} ms`);

  // News is stale after 60 minutes.
  now.value += 30 * 60 * 1000;
  const news = await timedSlack(ctx, "what's the news?");
  assert.equal(news.reply, NEWS_STALE_REPLY);
  assert.ok(news.elapsed < 1000, `news took ${news.elapsed} ms`);

  // Sports goes stale after 2 hours.
  now.value += 60 * 60 * 1000;
  const sports = await timedSlack(ctx, 'minnesota sports');
  assert.equal(sports.reply, SPORTS_STALE_REPLY);
  assert.ok(sports.elapsed < 1000, `sports took ${sports.elapsed} ms`);

  assert.equal(weatherCalls, 1);
  assert.equal(newsCalls, 1);
  assert.equal(sportsCalls, 1);
  assert.equal(ctx.calls.ai.length, 0);
});

test('Slack empty caches refresh once with a short limit and never fall through to AI', async (t) => {
  const now = { value: Date.parse('2026-12-29T15:00:00Z') };
  let weatherCalls = 0;
  let newsCalls = 0;
  let sportsCalls = 0;
  const cache = makeCache({
    now,
    weatherLookup: async () => {
      weatherCalls += 1;
      return new Promise(() => {});
    },
    newsSearch: async () => {
      newsCalls += 1;
      return new Promise(() => {});
    },
    sportsFetcher: async () => {
      sportsCalls += 1;
      return new Promise(() => {});
    },
  });
  const ctx = await startSlackServer({
    webhookOptions: { cache, now: () => new Date(now.value) },
  });
  t.after(ctx.close);

  const weather = await timedSlack(ctx, 'what is the weather in Minneapolis?');
  assert.equal(weather.reply, PHONE_WEATHER_FAILED_REPLY);
  assert.ok(weather.elapsed < 2000, `weather took ${weather.elapsed} ms`);
  assert.equal(weatherCalls, 1);

  const news = await timedSlack(ctx, "what's the news?");
  assert.equal(news.reply, NEWS_STALE_REPLY);
  assert.ok(news.elapsed < 2000, `news took ${news.elapsed} ms`);
  assert.equal(newsCalls, 1);

  const sports = await timedSlack(ctx, 'minnesota sports');
  assert.equal(sports.reply, SPORTS_SERVICE_FAILED_REPLY);
  assert.ok(sports.elapsed < 2000, `sports took ${sports.elapsed} ms`);
  assert.equal(sportsCalls, 1);

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.every((event) => event.meta.path === 'fast_path'), true);
});

test('Slack arithmetic and YouTube latest answer in the fast path before any AI call', async (t) => {
  const ctx = await startSlackServer({
    ai: async () => 'AI answer should not be used.',
    webhookOptions: {
      youtubeLatest: async () =>
        'The latest video on Cleetus McFarland is "Chainsaw!" https://www.youtube.com/watch?v=abc123',
    },
  });
  t.after(ctx.close);

  const math = await timedSlack(ctx, 'what is 12 times 7?');
  assert.equal(math.reply, 'The answer is 84.');
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');

  const youtube = await timedSlack(
    ctx,
    'can you tell me the latest cleetus mcfarland video is on youtube',
  );
  assert.match(youtube.reply, /Cleetus McFarland/);
  assert.match(youtube.reply, /https:\/\/www\.youtube\.com\/watch\?v=abc123/);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
  assert.equal(ctx.calls.ai.length, 0);
  // Dialogflow is asked first for both quick questions.
  assert.equal(ctx.calls.detectIntentDetailed.length, 2);
});

test('Slack calendar today and next answers in the fast path with Google Calendar', async (t) => {
  const now = new Date('2026-12-26T20:05:00Z');
  const calendarCalls = [];
  const google = {
    configured: true,
    async listCalendarEvents(range) {
      calendarCalls.push(range);
      return {
        items: [
          {
            summary: 'Dentist',
            start: { dateTime: '2026-12-26T21:00:00Z' },
            end: { dateTime: '2026-12-26T22:00:00Z' },
          },
        ],
      };
    },
  };
  const ctx = await startSlackServer({
    ai: async () => 'AI answer should not be used.',
    google,
    webhookOptions: { now: () => now },
  });
  t.after(ctx.close);

  const today = await timedSlack(ctx, "what's on my calendar today?");
  assert.match(today.reply, /^Today in Minneapolis:/);
  assert.match(today.reply, /Dentist/);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
  assert.ok(today.elapsed < 1000, `calendar took ${today.elapsed} ms`);

  const upcoming = await timedSlack(ctx, 'what is my next event?');
  assert.match(upcoming.reply, /^Next 7 days in Minneapolis:/);
  assert.match(upcoming.reply, /Dentist/);
  assert.equal(calendarCalls.length, 2);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 2);
});

test('Slack contact questions answer from Google Contacts without the AI', async (t) => {
  const google = {
    configured: true,
    async listContactDirectory() {
      return [
        {
          names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
          phoneNumbers: [{ value: '+16306963304' }],
        },
      ];
    },
  };
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer contact questions.');
    },
    google,
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  const result = await timedSlack(ctx, 'whats jeff andrews phone number');
  assert.match(result.reply, /\+16306963304/);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
});

test('Slack google contacts answers a numbered name list fast without the AI', async (t) => {
  const google = {
    configured: true,
    async listContactDirectory() {
      return [
        { names: [{ displayName: 'Jeff Andrews', givenName: 'Jeff', familyName: 'Andrews' }] },
        { names: [{ displayName: 'Hailey Andrews', givenName: 'Hailey', familyName: 'Andrews' }] },
      ];
    },
  };
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer contact list requests.');
    },
    google,
    webhookOptions: { now: () => new Date('2026-12-31T10:00:00Z') },
  });
  t.after(ctx.close);

  for (const text of ['google contacts', 'list my contacts']) {
    const result = await timedSlack(ctx, text);
    assert.match(result.reply, /1\. Jeff Andrews/);
    assert.match(result.reply, /2\. Hailey Andrews/);
    assert.doesNotMatch(result.reply, /Sorry, I could not answer/);
    assert.equal(ctx.calls.ai.length, 0);
    assert.equal(ctx.calls.detectIntentDetailed.length, 0);
    assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
  }
});

test('Slack send jeff a facebook message asks the body and sends as Messenger', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const contactGoogle = {
    configured: true,
    async listContactDirectory() {
      return [
        {
          resourceName: 'people/jeff1',
          names: [{ displayName: 'Jeff Andrews', givenName: 'Jeff', familyName: 'Andrews', metadata: { primary: true } }],
          phoneNumbers: [{ value: '+16306963304' }],
        },
      ];
    },
  };
  const messaging = createMessagingService({
    google: contactGoogle,
    contactAliases: async () => [
      { value: 'Jeff Andrews', synonyms: ['Jeff Andrews', 'Jeff'] },
    ],
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
  });
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer Facebook send requests.');
    },
    google: contactGoogle,
    messaging,
  });
  t.after(ctx.close);
  const mike = { user: 'UCPJ17CKW' };

  const asked = await timedSlack(ctx, 'send jeff a facebook message', mike);
  assert.match(asked.reply, /What should I say to Jeff Andrews\?/);
  assert.doesNotMatch(asked.reply, /not able to send a Facebook/i);
  assert.equal(bridgeCalls.length, 0);

  const need = await timedSlack(ctx, 'hello there', mike);
  assert.match(need.reply, /do not have a Messenger chat link saved/);

  const sent = await timedSlack(
    ctx,
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
    mike,
  );
  assert.match(sent.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].channel, 'messenger');
  assert.equal(bridgeCalls[0].body, 'hello there');
  assert.equal(
    bridgeCalls[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
  assert.equal(ctx.calls.ai.length, 0);
});

test('Slack text and Messenger sends confirm first and call the PC bridge once without the AI', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const messaging = createMessagingService({
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            resourceName: 'people/c123456',
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    contactAliases: async () => [
      { value: 'Jeff Andrews', synonyms: ['Jeff Andrews', 'Jeff', 'brother'] },
    ],
    store: createStateStore(),
    bridge,
    logger: silentLogger,
  });
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer send requests.');
    },
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    messaging,
  });
  t.after(ctx.close);

  const asked = await timedSlack(
    ctx,
    'text Jeff Andrews saying I am running late',
  );
  assert.match(asked.reply, /Send this text to Jeff Andrews at \+16306963304\?/);
  assert.equal(bridgeCalls.length, 0);

  const sent = await timedSlack(ctx, 'yes');
  assert.match(sent.reply, /Sent to Jeff Andrews on TextNow\./);
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].body, 'I am running late');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
});

test('Slack send waits past the short reply deadline and posts a working note first', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const messaging = createMessagingService({
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            resourceName: 'people/c123456',
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    contactAliases: async () => [
      { value: 'Jeff Andrews', synonyms: ['Jeff Andrews', 'Jeff', 'brother'] },
    ],
    store: createStateStore(),
    bridge,
    logger: silentLogger,
  });
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer send requests.');
    },
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    messaging,
    webhookOptions: { slackReplyDeadlineMs: 800 },
  });
  t.after(ctx.close);

  const asked = await timedSlack(
    ctx,
    'text Jeff Andrews saying I am running late',
  );
  assert.match(asked.reply, /Send this text to Jeff Andrews at \+16306963304\?/);
  assert.equal(bridgeCalls.length, 0);

  const sent = await timedSlack(ctx, 'yes');
  assert.equal(sent.reply, 'Sent to Jeff Andrews on TextNow.');
  assert.ok(sent.elapsed >= 1100, `send took ${sent.elapsed} ms`);
  assert.equal(bridgeCalls.length, 1);
  assert.match(
    ctx.calls.postMessage.find((item) =>
      /Sending the text to Jeff Andrews on TextNow through the PC bridge/.test(
        item.text,
      ),
    )?.text ?? '',
    /about 90 seconds/,
  );
  assert.equal(ctx.calls.postMessage.at(-1).text, sent.reply);
});

test('Slack Messenger link paste is saved for Jeff and sent through the bridge, not summarized', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const messaging = createMessagingService({
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            resourceName: 'people/c123456',
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    contactAliases: async () => [
      { value: 'Jeff Andrews', synonyms: ['Jeff Andrews', 'Jeff', 'brother'] },
    ],
    store: createStateStore(),
    bridge,
    logger: silentLogger,
  });
  let linkSummaryCalls = 0;
  const linkSummaries = {
    async summarize() {
      linkSummaryCalls += 1;
      return { ok: false, reply: 'Link summary should not run for a Messenger link.' };
    },
    contextText() {
      return '';
    },
  };
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer Messenger link replies.');
    },
    messaging,
    linkSummaries,
  });
  t.after(ctx.close);

  const asked = await timedSlack(
    ctx,
    'message Jeff Andrews on Messenger saying happy birthday',
  );
  assert.match(asked.reply, /I do not have a Messenger chat link saved for Jeff Andrews/);
  assert.equal(bridgeCalls.length, 0);

  const saved = await timedSlack(
    ctx,
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
  );
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews/);
  assert.match(saved.reply, /Send this Messenger message to Jeff Andrews on Messenger/);
  assert.equal(linkSummaryCalls, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(bridgeCalls.length, 0);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');

  const sent = await timedSlack(ctx, 'yes');
  assert.equal(sent.reply, 'Sent to Jeff Andrews on Messenger.');
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].channel, 'messenger');
  assert.equal(
    bridgeCalls[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
  assert.equal(bridgeCalls[0].body, 'happy birthday');
  assert.equal(linkSummaryCalls, 0);
  assert.equal(ctx.calls.ai.length, 0);

  const again = await timedSlack(
    ctx,
    'message Jeff on Messenger saying hello again',
  );
  assert.match(again.reply, /Send this Messenger message to Jeff Andrews on Messenger/);
  assert.equal(bridgeCalls.length, 1);
  await timedSlack(ctx, 'no');
});

test('Mike in his Slack DM sends a text straight away with no yes step', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const messaging = createMessagingService({
    google: {
      configured: true,
      async listContactDirectory() {
        return [
          {
            resourceName: 'people/c123456',
            names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
            phoneNumbers: [{ value: '+16306963304' }],
          },
        ];
      },
    },
    contactAliases: async () => [
      { value: 'Jeff Andrews', synonyms: ['Jeff Andrews', 'Jeff', 'brother'] },
    ],
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
  });
  const ctx = await startSlackServer({
    ai: async () => {
      throw new Error('AI should not answer send requests.');
    },
    messaging,
  });
  t.after(ctx.close);

  const sent = await timedSlack(
    ctx,
    'text Jeff Andrews saying I am running late',
    { user: 'UCPJ17CKW' },
  );
  assert.equal(sent.reply, 'Sent to Jeff Andrews on TextNow.');
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].body, 'I am running late');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');
});

test('Mike follows the full Messenger flow on the AI path and a delayed link paste sends at once', async (t) => {
  const bridgeCalls = [];
  const bridge = {
    configured: true,
    async send(payload) {
      bridgeCalls.push(payload);
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const google = {
    configured: true,
    async listContactDirectory() {
      return [
        {
          resourceName: 'people/maryrita',
          names: [{ displayName: 'Mary Rita', givenName: 'Mary' }],
          phoneNumbers: [{ value: '+17632094960' }],
        },
        {
          resourceName: 'people/marytomasko',
          names: [
            { displayName: 'Mary Tomasko', givenName: 'Mary', familyName: 'Tomasko' },
          ],
          phoneNumbers: [{ value: '+15550101010' }],
        },
      ];
    },
  };
  const contactAliases = async () => [];
  const messaging = createMessagingService({
    google,
    contactAliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
  });
  const toolbox = createToolbox({
    google,
    contactAliases,
    messaging,
    logger: silentLogger,
  });
  const geminiRequests = [];
  const gemini = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      geminiRequests.push(body);
      const lastPart = body.contents.at(-1).parts.at(-1);
      if (
        typeof lastPart?.text === 'string' &&
        /message mary rita im doing well/i.test(lastPart.text)
      ) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'message_send',
                        args: {
                          contact: 'Mary Rita',
                          channel: 'messenger',
                          body: 'im doing well',
                        },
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
          candidates: [
            {
              content: {
                parts: [{ text: 'The message to Mary Rita was already sent.' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const ctx = await startSlackServer({
    ai: (input) => gemini.generateReply(input),
    messaging,
  });
  t.after(ctx.close);
  const mike = { user: 'UCPJ17CKW' };

  // 1. A Facebook message request asks for the text and names the typed contact.
  const first = await timedSlack(ctx, 'send facebook message to mary tomasko', mike);
  assert.equal(first.reply, 'What should I say to Mary Tomasko?');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');

  // 2. The AI path asks once for the Messenger link for Mary Rita.
  const second = await timedSlack(ctx, 'message mary rita im doing well', mike);
  assert.match(second.reply, /I do not have a Messenger chat link saved for Mary Rita/);
  assert.match(second.reply, /I will save it and send the message/);
  assert.doesNotMatch(second.reply, /confirm|reply yes/i);
  assert.equal(ctx.events.at(-1).meta.path, 'ai');
  assert.equal(bridgeCalls.length, 0);
  assert.ok(
    geminiRequests[0].tools[0].functionDeclarations.some(
      (item) => item.name === 'message_send',
    ),
  );
  const promptText = geminiRequests[0].systemInstruction.parts[0].text;
  assert.match(promptText, /never ask the user to confirm a text, Messenger message, or picture/i);
  assert.doesNotMatch(promptText, /reply yes to send/i);

  // 3. The delayed link paste is unwrapped, saved for Mary Rita, and sent at once.
  const third = await timedSlack(
    ctx,
    '<https://www.messenger.com/e2ee/t/7562315603814193|messenger.com/e2ee/t/7562315603814193>',
    mike,
  );
  assert.equal(
    third.reply,
    'Saved the Messenger link for Mary Rita. Sent to Mary Rita on Messenger.',
  );
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].channel, 'messenger');
  assert.equal(
    bridgeCalls[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7562315603814193',
  );
  assert.equal(bridgeCalls[0].body, 'im doing well');
  assert.equal(ctx.events.at(-1).meta.path, 'fast_path');

  // 4. A later line never asks for confirmation and never sends again.
  const fourth = await timedSlack(ctx, 'im sending it to you', mike);
  assert.doesNotMatch(fourth.reply, /confirm|reply yes/i);
  assert.equal(bridgeCalls.length, 1);
});

test('Slack strong Dialogflow answer still comes before the fast paths', async (t) => {
  const ctx = await startSlackServer({
    dialogflowResult: {
      reply: AGENT_REPLY,
      isFallback: false,
      intentName: 'Greeting',
      confidence: 1,
    },
    ai: async () => 'AI answer should not be used.',
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  const time = await timedSlack(ctx, 'what time is it?');
  assert.equal(time.reply, AGENT_REPLY);
  assert.equal(ctx.events.at(-1).meta.path, 'dialogflow');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
});

test('Slack plain chat AI stays under 5 seconds and falls back when both AI steps time out', async (t) => {
  // The real AI services stop at the timeoutMs they are given.
  const slowAi = ({ timeoutMs }) =>
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('mock timeout')), timeoutMs);
    });
  const ctx = await startSlackServer({ ai: slowAi, backupAi: slowAi });
  t.after(ctx.close);

  const started = Date.now();
  const result = await timedSlack(ctx, 'what is the capital of France?');
  const elapsed = Date.now() - started;
  assert.equal(result.reply, SMART_FALLBACK_REPLY);
  assert.ok(elapsed < 5200, `plain chat took ${elapsed} ms`);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 1);
});
