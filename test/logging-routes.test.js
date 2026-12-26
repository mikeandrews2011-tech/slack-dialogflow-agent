import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createConversationMemory, processSlackEvent } from '../src/bot.js';
import { createToolbox } from '../src/tools.js';

const SIGNING_SECRET = 'test-signing-secret';
const VOICE_TOKEN = 'test-voice-token';
const WEBHOOK_TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };

async function startTestServer({ ai, backupAi, dialogflowExtra } = {}) {
  const events = [];
  const eventLogger = {
    logEvent(event) {
      events.push(event);
    },
  };
  const calls = { ai: [], backupAi: [], postMessage: [] };
  const dialogflow = {
    async detectIntent() {
      return 'Agent reply.';
    },
    async detectIntentDetailed() {
      return { reply: 'Agent reply.', isFallback: false, intentName: 'Greeting' };
    },
    ...(dialogflowExtra ?? {}),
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
    eventLogger,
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

async function sendSlack(baseUrl, text, eventId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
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

test('Slack chat logs a chat row with kind, source, user, intent, and meta', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hello', 'Ev-log-chat-1');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.events.length, 1);
  const row = ctx.events[0];
  assert.equal(row.kind, 'chat');
  assert.equal(row.source, 'slack');
  assert.equal(row.userId, 'U1');
  assert.equal(row.question, 'hello');
  assert.equal(row.answer, 'Agent reply.');
  assert.equal(row.intent, 'Greeting');
  assert.equal(row.ok, true);
  assert.equal(typeof row.durationMs, 'number');
  assert.equal(row.meta.channel, 'D1');
  assert.equal(row.meta.path, 'dialogflow');
});

test('Slack AI first logs path ai, and an AI failure logs the Dialogflow fallback path', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Smart reply.',
  });
  t.after(ctx.close);
  await sendSlack(ctx.baseUrl, 'hello', 'Ev-log-chat-1b');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.events[0].kind, 'chat');
  assert.equal(ctx.events[0].answer, 'Smart reply.');
  assert.equal(ctx.events[0].meta.path, 'ai');
  assert.equal(ctx.events[0].ok, true);

  const failing = await startTestServer({
    ai: async () => {
      throw new Error('mock model down');
    },
  });
  t.after(failing.close);
  await sendSlack(failing.baseUrl, 'hello', 'Ev-log-chat-2');
  await failing.app.locals.waitForIdle();
  assert.equal(failing.events[0].kind, 'chat');
  assert.equal(failing.events[0].ok, true);
  assert.equal(failing.events[0].answer, 'Agent reply.');
  assert.equal(failing.events[0].meta.path, 'dialogflow');
});

test('phone webhook logs a call row and the speak echo logs a webhook row', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const session = 'projects/slack-bot-518722/agent/sessions/log-call-1';
  const call = await fetch(`${ctx.baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify({
      session,
      queryResult: {
        queryText: 'phone: what is the capital of France?',
        fulfillmentText: 'Fallback.',
        intent: { displayName: 'Default Fallback Intent' },
        intentDetectionConfidence: 1,
      },
      originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
    }),
  });
  assert.equal(call.status, 200);
  assert.equal(ctx.events.length, 1);
  const row = ctx.events[0];
  assert.equal(row.kind, 'call');
  assert.equal(row.source, 'phone');
  assert.equal(row.sessionId, session);
  assert.equal(row.question, 'what is the capital of France?');
  assert.equal(row.answer, 'Fallback.');
  assert.equal(row.intent, 'Default Fallback Intent');
  assert.equal(row.ok, true);
  assert.equal(typeof row.durationMs, 'number');
  assert.equal(row.meta.path, 'dialogflow');

  const echo = await fetch(`${ctx.baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify({
      session,
      queryResult: {
        queryText: 'speak this text: Hello there.',
        intent: { displayName: 'Speak Text For Voice' },
        intentDetectionConfidence: 1,
      },
    }),
  });
  assert.equal(echo.status, 200);
  assert.equal(ctx.events.length, 2);
  assert.equal(ctx.events[1].kind, 'webhook');
  assert.equal(ctx.events[1].source, 'dialogflow');
  assert.equal(ctx.events[1].answer, 'Hello there.');
  assert.equal(ctx.events[1].meta.path, 'speak_echo');
});

test('voice page answer logs a voice_web row', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'Voice answer.' });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/voice/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    'x-voice-token': VOICE_TOKEN,
  });
  assert.equal(response.status, 200);
  assert.equal(ctx.events.length, 1);
  const row = ctx.events[0];
  assert.equal(row.kind, 'voice_web');
  assert.equal(row.source, 'web');
  assert.equal(row.sessionId, 'log-session-1');
  assert.equal(row.userId, 'voice-web:log-session-1');
  assert.equal(row.question, 'what can you do');
  assert.equal(row.answer, 'Voice answer.');
  assert.equal(row.ok, true);
  assert.equal(typeof row.durationMs, 'number');
  assert.equal(row.meta.path, 'ai');

  const fast = await fetch(`${ctx.baseUrl}/voice/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json',
    'x-voice-token': VOICE_TOKEN,
  });
  assert.equal(fast.status, 200);
  assert.equal(ctx.events.length, 2);
  assert.equal(ctx.events[1].kind, 'voice_web');
  assert.equal(ctx.events[1].meta.path, 'fast_path');
});
