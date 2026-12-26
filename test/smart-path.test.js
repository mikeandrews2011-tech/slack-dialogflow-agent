import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { needsSmartAnswer } from '../src/brain.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const silentLogger = { error() {}, warn() {} };

async function startTestServer({ ai } = {}) {
  const calls = { detectIntentDetailed: [], ai: [], postMessage: [] };
  const dialogflow = {
    async detectIntent() {
      return AGENT_REPLY;
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return { reply: AGENT_REPLY, isFallback: false };
    },
  };
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    ai: ai
      ? {
          async generateReply(input) {
            calls.ai.push(input);
            return ai(input);
          },
        }
      : undefined,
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
  return { app, calls, baseUrl, close };
}

async function sendSlack(baseUrl, text) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-${Math.random().toString(36).slice(2)}`,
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

test('needsSmartAnswer matches tool requests and lets small talk through', () => {
  const smart = [
    'delete all emails from cash app',
    'check my email',
    'any unread mail',
    'search the web for news',
    "what's on my calendar?",
    'add milk to my list',
    'open example.com',
    'remind me to call mom',
    'find my budget spreadsheet',
  ];
  for (const text of smart) {
    assert.equal(needsSmartAnswer(text), true, text);
  }
  const chat = ['hello', 'how are you?', 'what is the capital of France?', 'tell me a joke'];
  for (const text of chat) {
    assert.equal(needsSmartAnswer(text), false, text);
  }
});

test('Slack email requests skip Dialogflow set answers and reach the smart brain', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) => `Smart answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'delete all emails from cash app');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'delete all emails from cash app');
  assert.equal(ctx.calls.ai[0].userId, 'U1');
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Smart answer to: delete all emails from cash app',
      threadTs: undefined,
    },
  ]);
});

test('Slack normal small talk still uses Dialogflow', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Smart answer should not be used.',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hello');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'hello');
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: AGENT_REPLY, threadTs: undefined },
  ]);
});
