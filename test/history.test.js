import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createConversationMemory, processSlackEvent } from '../src/bot.js';
import { createGeminiService } from '../src/gemini.js';
import { createGroqService } from '../src/groq.js';
import {
  buildHistoryContext,
  createSlackHistory,
  isRecallQuestion,
  NO_HISTORY_REPLY,
} from '../src/history.js';

const SIGNING_SECRET = 'test-signing-secret';
const VOICE_TOKEN = 'test-voice-token';
const WEBHOOK_TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  client_email: 'slack-bot@slack-bot-518722.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.googleapis.com/token',
};

function makeBigQueryFetch(queryRows, { fail = false, delayMs = 0 } = {}) {
  const calls = { query: [] };
  const fetchImpl = async (url, init = {}) => {
    if (url === credentials.token_uri) {
      return new Response(
        JSON.stringify({ access_token: 'tok-h', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    calls.query.push({ url, init });
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (fail) {
      return new Response('nope', { status: 500 });
    }
    return new Response(
      JSON.stringify({
        schema: {
          fields: [
            { name: 'question' },
            { name: 'answer' },
            { name: 'kind' },
            { name: 'ts' },
            { name: 'meta' },
          ],
        },
        rows: queryRows.map((row) => ({
          f: [
            { v: row.question ?? null },
            { v: row.answer ?? null },
            { v: row.kind ?? 'chat' },
            { v: row.ts ?? null },
            { v: row.meta ? JSON.stringify(row.meta) : null },
          ],
        })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { calls, fetchImpl };
}

test('Slack history loads recent rows oldest first and builds the context block', async () => {
  const { calls, fetchImpl } = makeBigQueryFetch([
    { question: 'what is my favorite color?', answer: 'Blue.' },
    { question: 'my favorite color is blue', answer: 'Noted.' },
  ]);
  const history = createSlackHistory({ credentials, fetchImpl, logger: silentLogger });
  const result = await history.load('U1');

  assert.equal(result.ok, true);
  assert.equal(result.rows.length, 2);
  assert.equal(calls.query.length, 1);
  const body = JSON.parse(calls.query[0].init.body);
  assert.equal(body.useLegacySql, false);
  assert.match(body.query, /FROM `slack-bot-518722\.slack_bot_logs\.bot_events`/);
  assert.match(body.query, /user_id = 'U1'/);
  assert.match(
    body.query,
    /kind IN \('chat', 'voice_web', 'project_request', 'bot_posted_file'\)/,
  );
  assert.match(body.query, /SELECT question, answer, kind, ts, meta FROM/);
  assert.match(body.query, /INTERVAL 7 DAY/);
  assert.match(body.query, /ORDER BY ts DESC LIMIT 80/);
  assert.match(
    calls.query[0].url,
    /projects\/slack-bot-518722\/queries$/,
  );

  assert.match(result.context, /^Recent conversation with this user, oldest first:/);
  assert.ok(
    result.context.indexOf('User: my favorite color is blue') <
      result.context.indexOf('User: what is my favorite color?'),
  );
  assert.match(result.context, /Bot: Blue\./);
  assert.match(result.context, /say plainly that you do not see it/);
});

test('Slack history keeps bot_posted_file name and id and puts them in the context', async () => {
  const { fetchImpl } = makeBigQueryFetch([
    {
      kind: 'bot_posted_file',
      question: 'beebop_manly.png',
      answer: 'F0D1E6M9MS6',
      ts: '2027-01-01T00:00:00Z',
      meta: {
        channel: 'D0B2JMUH43B',
        fileName: 'beebop_manly.png',
        fileId: 'F0D1E6M9MS6',
      },
    },
    {
      kind: 'chat',
      question: 'Send the bee bop picture to jeff',
      answer: 'Sent the picture to Jeff Andrews on Messenger.',
      ts: '2027-01-01T00:01:00Z',
    },
  ]);
  const history = createSlackHistory({ credentials, fetchImpl, logger: silentLogger });
  const result = await history.load('U1');
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, 1);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].fileName, 'beebop_manly.png');
  assert.equal(result.files[0].fileId, 'F0D1E6M9MS6');
  assert.match(
    result.context,
    /Bot posted file: beebop_manly\.png \(file id F0D1E6M9MS6\)/,
  );
  assert.match(result.context, /Never say you do not have a picture that the bot posted earlier/);
});

test('Slack history is cached per user for about 60 seconds', async () => {
  let now = 1000;
  const { calls, fetchImpl } = makeBigQueryFetch([
    { question: 'hello', answer: 'Hi.' },
  ]);
  const history = createSlackHistory({
    credentials,
    fetchImpl,
    logger: silentLogger,
    now: () => now,
  });
  await history.load('U1');
  await history.load('U1');
  assert.equal(calls.query.length, 1);

  now += 30000;
  await history.load('U1');
  assert.equal(calls.query.length, 1);

  await history.load('U2');
  assert.equal(calls.query.length, 2);

  now += 61000;
  await history.load('U1');
  assert.equal(calls.query.length, 3);
  await history.load('U2');
  assert.equal(calls.query.length, 4);

  // A new voice turn invalidates only that user's cached history.
  history.invalidate('U1');
  await history.load('U1');
  assert.equal(calls.query.length, 5);
  await history.load('U2');
  assert.equal(calls.query.length, 5);
});

test('Slack history returns an honest empty context when the query has no rows', async () => {
  const { fetchImpl } = makeBigQueryFetch([]);
  const history = createSlackHistory({ credentials, fetchImpl, logger: silentLogger });
  const result = await history.load('U1');
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, 0);
  assert.match(result.context, /none saved yet/);
  assert.match(result.context, /no saved history yet/);
});

test('Slack history falls back without memory on timeout or failure', async () => {
  const slow = makeBigQueryFetch([{ question: 'q', answer: 'a' }], { delayMs: 200 });
  const timed = createSlackHistory({
    credentials,
    fetchImpl: slow.fetchImpl,
    logger: silentLogger,
    timeoutMs: 20,
  });
  const started = Date.now();
  const timedResult = await timed.load('U1');
  assert.ok(Date.now() - started < 180);
  assert.equal(timedResult.ok, false);
  assert.deepEqual(timedResult.rows, []);
  assert.equal(timedResult.context, '');

  const broken = makeBigQueryFetch([], { fail: true });
  const failed = createSlackHistory({
    credentials,
    fetchImpl: broken.fetchImpl,
    logger: silentLogger,
  });
  const failedResult = await failed.load('U1');
  assert.equal(failedResult.ok, false);
  assert.deepEqual(failedResult.rows, []);
  // A failure is not cached, so the next message tries again.
  await failed.load('U1');
  assert.equal(broken.calls.query.length, 2);

  const badId = createSlackHistory({
    credentials,
    fetchImpl: broken.fetchImpl,
    logger: silentLogger,
  });
  const badResult = await badId.load("U1'; DROP TABLE x; --");
  assert.equal(badResult.ok, false);
});

test('isRecallQuestion matches questions about earlier messages', () => {
  for (const text of [
    'what did I say yesterday?',
    'what did we talk about?',
    'do you remember my favorite color?',
    'what was my favorite color',
  ]) {
    assert.equal(isRecallQuestion(text), true, text);
  }
  for (const text of ['hello', 'what is the capital of France?', 'my favorite color is blue']) {
    assert.equal(isRecallQuestion(text), false, text);
  }
  assert.match(buildHistoryContext([{ question: 'q', answer: 'a' }]), /User: q\nBot: a/);
});

test('Groq and Gemini put the history context in the system prompt', async () => {
  const context = buildHistoryContext([
    { question: 'my favorite color is blue', answer: 'Noted.' },
  ]);

  const groqBodies = [];
  const groq = createGroqService({
    apiKey: 'groq-key',
    fetchImpl: async (url, init) => {
      groqBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Blue.' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(await groq.generateReply({ text: 'what is my favorite color?', context }), 'Blue.');
  const groqSystem = groqBodies[0].messages[0];
  assert.equal(groqSystem.role, 'system');
  assert.match(groqSystem.content, /You are a helpful assistant/);
  assert.match(groqSystem.content, /Recent conversation with this user, oldest first:/);
  assert.match(groqSystem.content, /User: my favorite color is blue/);

  const geminiBodies = [];
  const gemini = createGeminiService({
    apiKey: 'gemini-key',
    fetchImpl: async (url, init) => {
      geminiBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Blue.' }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(
    await gemini.generateReply({ text: 'what is my favorite color?', context }),
    'Blue.',
  );
  const geminiSystem = geminiBodies[0].systemInstruction.parts[0].text;
  assert.match(geminiSystem, /You are a helpful assistant/);
  assert.match(geminiSystem, /User: my favorite color is blue/);
});

async function startTestServer({
  ai,
  backupAi,
  slackHistory,
  webhookOptions,
  dialogflowResult,
} = {}) {
  const events = [];
  const calls = { ai: [], backupAi: [], postMessage: [], history: [] };
  const dialogflow = {
    async detectIntent() {
      return 'Agent reply.';
    },
    async detectIntentDetailed() {
      return (
        dialogflowResult ??
        { reply: 'Fallback.', isFallback: true, intentName: 'Default Fallback Intent', confidence: 0.5 }
      );
    },
  };
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    dialogflowWebhookToken: WEBHOOK_TOKEN,
    voiceToken: VOICE_TOKEN,
    ai: ai
      ? {
          async generateReply(input) {
            calls.ai.push(input);
            return ai(input);
          },
        }
      : undefined,
    backupAi: backupAi
      ? {
          async generateReply(input) {
            calls.backupAi.push(input);
            return backupAi(input);
          },
        }
      : undefined,
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    slackHistory: slackHistory
      ? {
          async load(userId) {
            calls.history.push(userId);
            return slackHistory(userId);
          },
        }
      : undefined,
    webhookOptions,
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { app, events, calls, baseUrl, close };
}

async function sendSlack(baseUrl, text) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-h-${Math.random().toString(36).slice(2)}`,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'U1',
      text,
      ts: '1700000000.000100',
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

test('Slack DM loads history, gives it to the AI, and logs memoryUsed with the row count', async (t) => {
  const context = buildHistoryContext([
    { question: 'my favorite color is blue', answer: 'Noted.' },
  ]);
  const ctx = await startTestServer({
    ai: async () => 'Your favorite color is blue.',
    slackHistory: async () => ({
      ok: true,
      rows: [{ question: 'my favorite color is blue', answer: 'Noted.' }],
      context,
    }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what is my favorite color?');
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.history, ['U1']);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].context, context);
  assert.equal(ctx.calls.ai[0].text, 'what is my favorite color?');
  assert.equal(
    ctx.calls.postMessage[0].text,
    'Your favorite color is blue.',
  );
  const row = ctx.events[0];
  assert.equal(row.kind, 'chat');
  assert.equal(row.meta.path, 'ai');
  assert.equal(row.meta.memoryUsed, true);
  assert.equal(row.meta.memoryRows, 1);
  // The history text is not logged again; the row holds only this message.
  assert.equal(row.question, 'what is my favorite color?');
  assert.equal(
    row.answer,
    'Your favorite color is blue.',
  );
  assert.equal(JSON.stringify(row).includes('User: my favorite color is blue'), false);
  assert.equal(JSON.stringify(row).includes('Noted.'), false);
});

test('Slack recall question with no saved history gets an honest reply without the AI', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    slackHistory: async () => ({
      ok: true,
      rows: [],
      context: buildHistoryContext([]),
    }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what did I say yesterday?');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.history.length, 1);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${NO_HISTORY_REPLY}`,
  );
  assert.equal(ctx.events[0].meta.path, 'memory');
  assert.equal(ctx.events[0].meta.memoryUsed, false);
  assert.equal(ctx.events[0].meta.memoryRows, 0);
});

test('Slack history failure still answers through the AI without memory', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Plain answer.',
    slackHistory: async () => ({ ok: false, rows: [], context: '' }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what did I say yesterday?');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].context, undefined);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'Plain answer.',
  );
  assert.equal(ctx.events[0].meta.path, 'ai');
  assert.equal(ctx.events[0].meta.memoryUsed, false);
  assert.equal(ctx.events[0].meta.memoryRows, 0);
});

test('Fast paths, help, and tool requests skip the history query', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Tool answer.',
    slackHistory: async () => {
      throw new Error('History should not be loaded.');
    },
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what time is it?');
  await ctx.app.locals.waitForIdle();
  assert.match(ctx.calls.postMessage[0].text, /2:05 PM/);
  assert.equal(ctx.calls.history.length, 0);

  await sendSlack(ctx.baseUrl, 'help');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.history.length, 0);

  await sendSlack(ctx.baseUrl, 'delete all emails from cash app');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.history.length, 0);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.events.at(-1).meta.memoryUsed, false);
  assert.equal(ctx.events.at(-1).meta.memoryRows, 0);
});

test('Phone webhook and voice page never call Slack history', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Voice answer.',
    dialogflowResult: {
      reply: 'Fallback.',
      isFallback: true,
      intentName: 'Default Fallback Intent',
    },
    slackHistory: async () => {
      throw new Error('History should not be loaded.');
    },
  });
  t.after(ctx.close);

  const call = await fetch(`${ctx.baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify({
      session: 'projects/slack-bot-518722/agent/sessions/mem-1',
      queryResult: {
        queryText: 'phone: what did I say yesterday?',
        parameters: {},
        fulfillmentText: 'Fallback.',
        intent: { displayName: 'Default Fallback Intent' },
        intentDetectionConfidence: 1,
      },
      originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
    }),
  });
  assert.equal(call.status, 200);

  const voice = await fetch(`${ctx.baseUrl}/voice/answer`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-voice-token': VOICE_TOKEN,
    },
    body: JSON.stringify({ sessionId: 'mem-voice', text: 'what did I say yesterday?' }),
  });
  assert.equal(voice.status, 200);
  assert.equal(ctx.calls.history.length, 0);
  assert.equal(ctx.calls.ai[0].context, undefined);
});

test('Channel mentions and project requests skip Slack history', async () => {
  const seen = [];
  const shared = {
    dialogflow: { async detectIntent() { return 'Agent.'; } },
    ai: { async generateReply() { return 'AI.'; } },
    memory: createConversationMemory(),
    postMessage: async () => {},
    history: { async load(userId) { seen.push(userId); return { rows: [], context: '', ok: true }; } },
    eventLogger: { logEvent() {} },
    logger: silentLogger,
  };
  const mention = {
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev-m-1',
    event: {
      type: 'app_mention',
      channel: 'C1',
      user: 'U1',
      text: '<@B1> hello',
      ts: '1700000000.000100',
    },
  };
  await processSlackEvent(mention, shared);
  assert.equal(seen.length, 0);

  const project = {
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev-m-2',
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'U1',
      text: 'start a project build a page',
      ts: '1700000000.000200',
    },
  };
  await processSlackEvent(project, shared);
  assert.equal(seen.length, 0);
});
