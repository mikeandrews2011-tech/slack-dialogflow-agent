import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { needsSmartAnswer, SMART_FALLBACK_REPLY } from '../src/brain.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const silentLogger = { error() {}, warn() {} };

async function startTestServer({ ai, backupAi, webhookOptions, dialogflowResult } = {}) {
  const calls = { detectIntentDetailed: [], ai: [], backupAi: [], postMessage: [] };
  const events = [];
  const dialogflow = {
    async detectIntent() {
      return AGENT_REPLY;
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return dialogflowResult ?? {
        reply: 'Fallback.',
        isFallback: true,
        intentName: 'Default Fallback Intent',
        confidence: 0.5,
      };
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

test('Slack asks Dialogflow first, then the smart model when Dialogflow falls back', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) => `Smart answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hello');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'hello');
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Smart answer to: hello',
      threadTs: undefined,
    },
  ]);
  assert.equal(ctx.events[0].meta.path, 'ai');
});

test('try harder reruns the earlier question with a fresh search instead of an empty answer', async (t) => {
  let aiCalls = 0;
  const ctx = await startTestServer({
    ai: async ({ text }) => {
      aiCalls += 1;
      return aiCalls === 1 ? '' : `Fresh answer to: ${text}`;
    },
  });
  t.after(ctx.close);

  // The first search fails with an empty answer, so the bot gives the fallback.
  await sendSlack(ctx.baseUrl, 'search the web for the best pizza in Minneapolis');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.postMessage.at(-1).text, SMART_FALLBACK_REPLY);

  // "try harder" runs the earlier question again, with no stale failed turn.
  const before = ctx.calls.ai.length;
  await sendSlack(ctx.baseUrl, 'try harder');
  await ctx.app.locals.waitForIdle();
  assert.equal(
    ctx.calls.postMessage.at(-1).text,
    'Fresh answer to: search the web for the best pizza in Minneapolis',
  );
  const retryInput = ctx.calls.ai.at(-1);
  assert.equal(ctx.calls.ai.length, before + 1);
  assert.equal(retryInput.text, 'search the web for the best pizza in Minneapolis');
  assert.deepEqual(retryInput.history, []);
  assert.match(retryInput.context, /try harder/i);
});

test('try harder after a short no reruns the earlier real question', async (t) => {
  let questionCalls = 0;
  const ctx = await startTestServer({
    ai: async ({ text, isRetry }) => {
      if (text === 'search the web for the best pizza in Minneapolis') {
        questionCalls += 1;
        return questionCalls === 1
          ? ''
          : `Fresh answer${isRetry ? ' retry' : ''} to: ${text}`;
      }
      return `Answer to: ${text}`;
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'search the web for the best pizza in Minneapolis');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.postMessage.at(-1).text, SMART_FALLBACK_REPLY);

  await sendSlack(ctx.baseUrl, 'no');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.postMessage.at(-1).text, 'Answer to: no');

  await sendSlack(ctx.baseUrl, 'yes try harder');
  await ctx.app.locals.waitForIdle();
  assert.equal(
    ctx.calls.postMessage.at(-1).text,
    'Fresh answer retry to: search the web for the best pizza in Minneapolis',
  );
  const retryInput = ctx.calls.ai.at(-1);
  assert.equal(retryInput.text, 'search the web for the best pizza in Minneapolis');
  assert.equal(retryInput.isRetry, true);
  assert.deepEqual(retryInput.history, []);
});

test('a model failure after a tool result answers from the tool data without Groq', async (t) => {
  const ctx = await startTestServer({
    ai: async (input) => {
      input.onToolResult('The BBC says rain is likely today.');
      return '   ';
    },
    backupAi: async () => 'Groq should not answer this.',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'search the web for Minneapolis rain');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.postMessage.at(-1).text, 'The BBC says rain is likely today.');
});

test('a slow Slack answer is cut off with a fallback before 15 seconds', async (t) => {
  const ctx = await startTestServer({
    ai: () => new Promise(() => {}),
    webhookOptions: { slackReplyDeadlineMs: 80 },
  });
  t.after(ctx.close);

  const started = Date.now();
  await sendSlack(ctx.baseUrl, 'what is the capital of France?');
  await ctx.app.locals.waitForIdle();

  assert.ok(Date.now() - started < 1500);
  assert.equal(ctx.calls.postMessage.at(-1).text, SMART_FALLBACK_REPLY);
  assert.equal(ctx.events.at(-1).meta.path, 'timeout');
});

test('Slack uses Gemini before Groq, and a plain fallback when both AI steps fail', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) => `Gemini answer to: ${text}`,
    backupAi: async () => 'Groq should not answer this.',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what is the capital of France?');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'Gemini answer to: what is the capital of France?',
  );
  assert.equal(ctx.events[0].meta.path, 'ai');

  // Gemini fails: Groq answers as the backup.
  const groqBackup = await startTestServer({
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
    backupAi: async ({ text }) => `Groq answer to: ${text}`,
  });
  t.after(groqBackup.close);

  await sendSlack(groqBackup.baseUrl, 'what is the capital of France?');
  await groqBackup.app.locals.waitForIdle();

  assert.equal(groqBackup.calls.ai.length, 1);
  assert.equal(groqBackup.calls.backupAi.length, 1);
  assert.equal(groqBackup.calls.detectIntentDetailed.length, 1);
  assert.equal(
    groqBackup.calls.postMessage[0].text,
    'Groq answer to: what is the capital of France?',
  );
  assert.equal(groqBackup.events[0].meta.path, 'ai');

  // An empty Gemini reply moves to Groq too.
  const emptyGemini = await startTestServer({
    ai: async () => '   ',
    backupAi: async () => 'Groq answer after empty Gemini.',
  });
  t.after(emptyGemini.close);

  await sendSlack(emptyGemini.baseUrl, 'tell me a joke');
  await emptyGemini.app.locals.waitForIdle();

  assert.equal(emptyGemini.calls.ai.length, 1);
  assert.equal(emptyGemini.calls.backupAi.length, 1);
  assert.equal(
    emptyGemini.calls.postMessage[0].text,
    'Groq answer after empty Gemini.',
  );
  assert.equal(emptyGemini.events[0].meta.path, 'ai');

  // Both AI steps fail: the weak Dialogflow fallback text is not posted.
  const failing = await startTestServer({
    ai: async () => {
      throw new Error('mock AI outage');
    },
    backupAi: async () => {
      throw new Error('mock Groq outage');
    },
  });
  t.after(failing.close);

  await sendSlack(failing.baseUrl, 'how do I reset my password?');
  await failing.app.locals.waitForIdle();

  assert.equal(failing.calls.ai.length, 2);
  assert.equal(failing.calls.backupAi.length, 2);
  assert.equal(failing.calls.detectIntentDetailed.length, 1);
  assert.equal(failing.calls.detectIntentDetailed[0].text, 'how do I reset my password?');
  assert.deepEqual(failing.calls.postMessage, [
    {
      channel: 'D1',
      text: `${SMART_FALLBACK_REPLY}`,
      threadTs: undefined,
    },
  ]);
  assert.equal(failing.events[0].meta.path, 'fallback');
  assert.equal(failing.events[0].answer, SMART_FALLBACK_REPLY);
});

test('a strong Dialogflow answer wins on Slack before the AI', async (t) => {
  const ctx = await startTestServer({
    dialogflowResult: {
      reply: AGENT_REPLY,
      isFallback: false,
      intentName: 'Greeting',
      confidence: 1,
    },
    ai: async () => 'AI should not answer.',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'tell me something');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${AGENT_REPLY}`,
      threadTs: undefined,
    },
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

test('Slack fast paths still win over the AI after Dialogflow falls back', async (t) => {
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
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.match(ctx.calls.postMessage[0].text, /2:05 PM/);
  assert.match(ctx.calls.postMessage[0].text, /Minneapolis/);
  assert.equal(ctx.events[0].meta.path, 'fast_path');
});
