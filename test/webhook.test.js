import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import {
  createConversationMemory,
  DIALOGFLOW_ERROR_REPLY,
} from '../src/bot.js';
import {
  cleanSpokenText,
  TELEPHONY_SOURCE,
  tokenMatches,
  WEBHOOK_UNAVAILABLE_REPLY,
} from '../src/webhook.js';

const SIGNING_SECRET = 'test-signing-secret';
const TOKEN = 'test-webhook-token';
const SESSION = 'projects/slack-bot-518722/agent/sessions/call-1';

async function startTestServer({
  webhookToken = TOKEN,
  detectIntentDetailed,
  ai,
  logger,
} = {}) {
  const calls = { detectIntentDetailed: [], ai: [], postMessage: [] };
  const dialogflow = {
    async detectIntent() {
      throw new Error('detectIntent should not be used when detailed exists');
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return detectIntentDetailed
        ? detectIntentDetailed(input)
        : { reply: 'Default reply.', isFallback: false };
    },
  };

  let aiService;
  if (ai) {
    aiService = {
      async generateReply(input) {
        calls.ai.push(input);
        return ai(input, calls.ai.length);
      },
    };
  }

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    ai: aiService,
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    dialogflowWebhookToken: webhookToken,
    logger: logger ?? { error() {}, warn() {} },
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

  return { calls, baseUrl, close };
}

function webhookBody({
  session = SESSION,
  text = 'hello',
  source,
  intent = 'Default Fallback Intent',
} = {}) {
  const body = {
    session,
    queryResult: {
      queryText: text,
      parameters: {},
      intent: { displayName: intent },
    },
  };
  if (source) {
    body.originalDetectIntentRequest = { source };
  }
  return body;
}

async function postWebhook(baseUrl, body, { token = TOKEN } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) {
    headers['x-webhook-token'] = token;
  }
  return fetch(`${baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('GOOGLE_TELEPHONY gets a TELEPHONY message with short clean speech', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Fallback.',
      isFallback: true,
    }),
    ai: async () =>
      '1. <https://www.iheart.com/live/z100-1469/|Z100> — New York, 100.3 FM, WHTZ. Listen here: https://www.iheart.com/live/z100-1469/ Extra sentence one. Extra sentence two.',
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'play z100 chicago',
      source: TELEPHONY_SOURCE,
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.fulfillmentMessages.length, 1);
  assert.equal(data.fulfillmentMessages[0].platform, 'TELEPHONY');
  const spoken = data.fulfillmentMessages[0].telephonySynthesizeSpeech.text;
  assert.equal(data.fulfillmentText, spoken);
  assert.match(spoken, /Z100/);
  assert.match(spoken, /New York/);
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.doesNotMatch(spoken, /iheart\.com/);
  assert.doesNotMatch(spoken, /Extra sentence two/);
  assert.ok(spoken.length <= 400);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'play z100 chicago');
});

test('other webhook callers get plain fulfillmentText from the shared brain', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async ({ text }) => {
      assert.equal(text, 'what time is it');
      return { reply: 'It is 2:05 PM in Chicago.', isFallback: false };
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(ctx.baseUrl, webhookBody({ text: 'what time is it' }));

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { fulfillmentText: 'It is 2:05 PM in Chicago.' });
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].sessionId, SESSION);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'what time is it');
});

test('the webhook rejects a missing or wrong token and stays closed with no token', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const missing = await postWebhook(ctx.baseUrl, webhookBody(), { token: null });
  assert.equal(missing.status, 401);

  const wrong = await postWebhook(ctx.baseUrl, webhookBody(), { token: 'wrong' });
  assert.equal(wrong.status, 401);

  const ok = await postWebhook(ctx.baseUrl, webhookBody());
  assert.equal(ok.status, 200);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);

  const closed = await startTestServer({ webhookToken: '' });
  t.after(closed.close);
  const noConfig = await postWebhook(closed.baseUrl, webhookBody());
  assert.equal(noConfig.status, 401);
  assert.equal(closed.calls.detectIntentDetailed.length, 0);
});

test('session history is kept per call and passed to the model', async (t) => {
  const sessionA = 'projects/slack-bot-518722/agent/sessions/call-A';
  const sessionB = 'projects/slack-bot-518722/agent/sessions/call-B';
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async (input, count) =>
      count === 1 ? 'Paris is the capital of France.' : 'It is in Europe.',
  });
  t.after(ctx.close);

  await postWebhook(
    ctx.baseUrl,
    webhookBody({ session: sessionA, text: 'what is the capital of France' }),
  );
  await postWebhook(
    ctx.baseUrl,
    webhookBody({ session: sessionA, text: 'tell me more' }),
  );
  await postWebhook(
    ctx.baseUrl,
    webhookBody({ session: sessionB, text: 'hello there' }),
  );

  assert.equal(ctx.calls.ai.length, 3);
  assert.equal(ctx.calls.ai[0].userId, sessionA);
  assert.equal(ctx.calls.ai[0].conversationKey, sessionA);
  assert.deepEqual(ctx.calls.ai[0].history, []);
  assert.deepEqual(ctx.calls.ai[1].history, [
    { role: 'user', text: 'what is the capital of France' },
    { role: 'model', text: 'Paris is the capital of France.' },
  ]);
  assert.deepEqual(ctx.calls.ai[2].history, []);
});

test('caller text is not logged and bad requests are rejected', async (t) => {
  const messages = [];
  const logger = {
    error(...args) {
      messages.push(args.join(' '));
    },
    warn(...args) {
      messages.push(args.join(' '));
    },
    log(...args) {
      messages.push(args.join(' '));
    },
  };
  const secretPhrase = 'my private question about bananas';
  const ctx = await startTestServer({
    logger,
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => {
      throw new Error('mock model outage');
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: secretPhrase }),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).fulfillmentText, 'Fallback.');
  for (const line of messages) {
    assert.doesNotMatch(line, /bananas/);
  }

  const bad = await postWebhook(ctx.baseUrl, { queryResult: {} });
  assert.equal(bad.status, 400);

  const telephonyDown = await startTestServer({
    detectIntentDetailed: async () => {
      throw new Error('mock Dialogflow outage');
    },
  });
  t.after(telephonyDown.close);
  const fallback = await postWebhook(
    telephonyDown.baseUrl,
    webhookBody({ source: TELEPHONY_SOURCE }),
  );
  assert.equal(fallback.status, 200);
  const data = await fallback.json();
  assert.equal(data.fulfillmentText, DIALOGFLOW_ERROR_REPLY);
  assert.equal(data.fulfillmentMessages[0].platform, 'TELEPHONY');
  assert.ok(data.fulfillmentText.length < 200);
  assert.ok(WEBHOOK_UNAVAILABLE_REPLY.length > 0);
});

test('conversation memory drops sessions that go quiet', () => {
  let now = 1000;
  const memory = createConversationMemory({
    maxMessages: 2,
    maxConversations: 2,
    ttlMs: 5000,
    now: () => now,
  });

  memory.add('a', 'user', 'one');
  memory.add('a', 'model', 'two');
  memory.add('a', 'user', 'three');
  assert.deepEqual(memory.get('a'), [
    { role: 'model', text: 'two' },
    { role: 'user', text: 'three' },
  ]);

  memory.add('b', 'user', 'other');
  memory.add('c', 'user', 'third');
  assert.deepEqual(memory.get('a'), []);
  assert.deepEqual(memory.get('b'), [{ role: 'user', text: 'other' }]);

  now += 6000;
  assert.deepEqual(memory.get('c'), []);
});

test('cleanSpokenText removes links and keeps short sentences', () => {
  assert.equal(
    cleanSpokenText('See <https://example.com/page|Example> now. https://example.com/other'),
    'See Example now.',
  );
  assert.equal(cleanSpokenText('One. Two. Three. Four.'), 'One. Two. Three.');
  assert.equal(cleanSpokenText('https://example.com'), '');
  assert.equal(tokenMatches('abc', 'abc'), true);
  assert.equal(tokenMatches('abc', 'abd'), false);
  assert.equal(tokenMatches('', ''), false);
});
