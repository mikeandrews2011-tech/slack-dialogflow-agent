import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { needsSmartAnswer } from '../src/brain.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const silentLogger = { error() {}, warn() {} };

async function startTestServer({ ai, backupAi, webhookOptions } = {}) {
  const calls = { detectIntentDetailed: [], ai: [], backupAi: [], postMessage: [] };
  const events = [];
  const dialogflow = {
    async detectIntent() {
      return AGENT_REPLY;
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return { reply: AGENT_REPLY, isFallback: false, confidence: 1 };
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
    backupAi: backupAi
      ? {
          async generateReply(input) {
            calls.backupAi.push(input);
            return backupAi(input);
          },
        }
      : undefined,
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

test('Slack normal messages go to the smart model first', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) => `Smart answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hello');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'hello');
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: 'Smart answer to: hello', threadTs: undefined },
  ]);
  assert.equal(ctx.events[0].meta.path, 'ai');
});

test('Slack uses Groq before Gemini, and Dialogflow is the fallback when the AI fails', async (t) => {
  const ctx = await startTestServer({
    backupAi: async ({ text }) => `Groq answer to: ${text}`,
    ai: async () => 'Gemini should not answer this.',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what is the capital of France?');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.backupAi.length, 1);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'Groq answer to: what is the capital of France?',
  );
  assert.equal(ctx.events[0].meta.path, 'ai');

  const failing = await startTestServer({
    ai: async () => {
      throw new Error('mock AI outage');
    },
  });
  t.after(failing.close);

  await sendSlack(failing.baseUrl, 'how do I reset my password?');
  await failing.app.locals.waitForIdle();

  assert.equal(failing.calls.ai.length, 1);
  assert.equal(failing.calls.detectIntentDetailed.length, 1);
  assert.equal(failing.calls.detectIntentDetailed[0].text, 'how do I reset my password?');
  assert.deepEqual(failing.calls.postMessage, [
    { channel: 'D1', text: AGENT_REPLY, threadTs: undefined },
  ]);
  assert.equal(failing.events[0].meta.path, 'dialogflow');
  assert.equal(failing.events[0].answer, AGENT_REPLY);
});

test('an empty AI reply falls back to Dialogflow', async (t) => {
  const ctx = await startTestServer({
    ai: async () => '   ',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'tell me something');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: AGENT_REPLY, threadTs: undefined },
  ]);
  assert.equal(ctx.events[0].meta.path, 'dialogflow');
});

test('Slack song requests return clickable song links before iHeartRadio stations', async (t) => {
  const songCalls = [];
  const radioCalls = [];
  const ctx = await startTestServer({
    ai: async () => 'AI answer should not be used.',
    webhookOptions: {
      songLookup: async (query) => {
        songCalls.push(query);
        return [
          {
            title: 'Happy',
            artist: 'Pharrell Williams',
            url: 'https://www.deezer.com/track/123',
            previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/abc.mp3',
          },
        ];
      },
      radioLookup: async (query) => {
        radioCalls.push(query);
        return [
          {
            name: 'Delilah',
            url: 'https://www.iheart.com/live/delilah-1/',
            detail: 'New York, NY · iHeartRadio',
          },
        ];
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'i need a link to a song');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.deepEqual(songCalls, ['i need a link to a song']);
  assert.deepEqual(radioCalls, ['i need a link to a song']);
  const text = ctx.calls.postMessage[0].text;
  const songAt = text.indexOf('1. <https://www.deezer.com/track/123|Happy>');
  const stationAt = text.indexOf('iHeartRadio matches:');
  assert.ok(songAt >= 0, text);
  assert.ok(stationAt > songAt, text);
  assert.match(text, /free 30-second preview/);
  assert.match(text, /iheart\.com\/live\/delilah-1/);
  assert.equal(ctx.events[0].meta.path, 'fast_path');
});

test('Slack fast paths still win over the AI and Dialogflow', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI answer should not be used.',
    backupAi: async () => 'Groq answer should not be used.',
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what time is it?');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.match(ctx.calls.postMessage[0].text, /2:05 PM/);
  assert.match(ctx.calls.postMessage[0].text, /Minneapolis/);
  assert.equal(ctx.events[0].meta.path, 'fast_path');
});
