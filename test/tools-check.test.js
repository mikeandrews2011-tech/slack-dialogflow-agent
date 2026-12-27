import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { runToolsCheck } from '../src/tools-check.js';

const SIGNING_SECRET = 'test-signing-secret';
const TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };
const freshCache = {
  status: () => ({
    weather: { fresh: true },
    news: { fresh: true },
    sports: { fresh: true },
  }),
};

function fakeGoogle(overrides = {}) {
  const calls = { profile: 0, calendar: [], tasks: [], contacts: [], youtube: 0 };
  const google = {
    configured: true,
    async getProfile() {
      calls.profile += 1;
      return { emailAddress: 'mike@example.com' };
    },
    async listCalendarEvents(input) {
      calls.calendar.push(input);
      return { items: [] };
    },
    async listTasks(input) {
      calls.tasks.push(input);
      return { items: [] };
    },
    async listContacts(input) {
      calls.contacts.push(input);
      return { connections: [] };
    },
    async getMyYouTubeChannel() {
      calls.youtube += 1;
      return null;
    },
    ...overrides,
  };
  return { google, calls };
}

async function startServer({ google, slackAuth, countEvents, cache = freshCache } = {}) {
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflowWebhookToken: TOKEN,
    dialogflow: {
      async detectIntent() {
        return 'ok';
      },
      async detectIntentDetailed() {
        return { reply: 'ok', isFallback: false, confidence: 1 };
      },
    },
    postMessage: async () => {},
    toolsCheckDeps: {
      google,
      slackToken: 'xoxb-test-token',
      countEvents: countEvents ?? (async () => [{ n: '7' }]),
      ...(slackAuth ? { slackAuth } : {}),
    },
    webhookOptions: { cache },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { baseUrl, close };
}

test('GET /tools-check needs the webhook token', async (t) => {
  const ctx = await startServer();
  t.after(ctx.close);

  assert.equal((await fetch(`${ctx.baseUrl}/tools-check`)).status, 401);
  assert.equal(
    (await fetch(`${ctx.baseUrl}/tools-check`, { headers: { 'x-webhook-token': 'nope' } }))
      .status,
    401,
  );
});

test('GET /tools-check runs each cheap read-only tool check', async (t) => {
  const { google, calls } = fakeGoogle();
  const ctx = await startServer({
    google,
    slackAuth: async ({ token }) => {
      assert.equal(token, 'xoxb-test-token');
      return { ok: true };
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/tools-check`, {
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  for (const name of [
    'gmail',
    'calendar',
    'tasks',
    'contacts',
    'youtube',
    'weather',
    'news',
    'sports',
    'slack',
    'bigquery',
  ]) {
    assert.equal(body[name]?.ok, true, name);
    assert.equal(typeof body[name]?.ms, 'number', name);
  }
  assert.equal(calls.profile, 1);
  assert.equal(calls.calendar[0].maxResults, 1);
  assert.equal(calls.tasks[0].maxResults, 1);
  assert.equal(calls.contacts[0].pageSize, 1);
  assert.equal(calls.youtube, 1);
});

test('GET /tools-check reports missing scopes and stale caches', async (t) => {
  const scopeError = new Error('Google API returned HTTP 403.');
  scopeError.userMessage =
    'Google returned an error (HTTP 403): the Google sign-in token is missing the needed scope. I could not do that right now.';
  const { google } = fakeGoogle({
    async getProfile() {
      return { emailAddress: 'mike@example.com' };
    },
    async listTasks() {
      throw scopeError;
    },
    async listContacts() {
      throw scopeError;
    },
    async getMyYouTubeChannel() {
      throw scopeError;
    },
  });
  const ctx = await startServer({
    google,
    cache: {
      status: () => ({
        weather: { fresh: false },
        news: { fresh: true },
        sports: { fresh: true },
      }),
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/tools-check`, {
    headers: { 'x-webhook-token': TOKEN },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.gmail.ok, true);
  assert.equal(body.tasks.ok, false);
  assert.equal(body.tasks.needsScope, true);
  assert.match(body.tasks.error, /scope/i);
  assert.equal(body.contacts.needsScope, true);
  assert.equal(body.youtube.needsScope, true);
  assert.equal(body.weather.ok, false);
  assert.match(body.weather.error, /stale/i);
  assert.equal(body.news.ok, true);
});

test('tools check stays fast when one tool hangs', async () => {
  const { google } = fakeGoogle({
    getProfile: () => new Promise(() => {}),
  });
  const report = await runToolsCheck({
    google,
    slackToken: 'xoxb-test-token',
    slackAuth: async () => ({ ok: true }),
    countEvents: async () => [{ n: '1' }],
    cache: freshCache,
    timeoutMs: 30,
  });
  assert.equal(report.gmail.ok, false);
  assert.match(report.gmail.error, /timed out/i);
  assert.equal(report.news.ok, true);
  assert.equal(report.slack.ok, true);
  assert.equal(report.bigquery.ok, true);
});
