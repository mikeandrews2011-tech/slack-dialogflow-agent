import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { DIALOGFLOW_ERROR_REPLY } from '../src/bot.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const silentLogger = { error() {} };

function signRequest(
  rawBody,
  { secret = SIGNING_SECRET, timestamp = Math.floor(Date.now() / 1000) } = {},
) {
  const signature =
    'v0=' +
    createHmac('sha256', secret)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');

  return { timestamp: String(timestamp), signature };
}

async function startTestServer({ detectIntent, postMessage } = {}) {
  const calls = { detectIntent: [], postMessage: [] };

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: {
      async detectIntent(input) {
        calls.detectIntent.push(input);
        return detectIntent ? detectIntent(input) : AGENT_REPLY;
      },
    },
    postMessage: async (message) => {
      calls.postMessage.push(message);
      if (postMessage) {
        return postMessage(message);
      }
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

async function sendSlackRequest(
  baseUrl,
  payload,
  { secret = SIGNING_SECRET, timestamp } = {},
) {
  const rawBody = JSON.stringify(payload);
  const signed = signRequest(rawBody, { secret, timestamp });

  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': signed.timestamp,
      'x-slack-signature': signed.signature,
    },
    body: rawBody,
  });
}

function dmPayload({ eventId = 'Ev-dm-1', text = 'hello' } = {}) {
  return {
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
  };
}

function mentionPayload({
  eventId = 'Ev-mention-1',
  text = '<@U0BOT> help',
} = {}) {
  return {
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'app_mention',
      channel: 'C1',
      user: 'U1',
      text,
      ts: '1700000000.000200',
    },
  };
}

test('returns the challenge for a signed URL verification request', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, {
    type: 'url_verification',
    challenge: 'challenge-123',
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(await response.text(), 'challenge-123');

  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('DM goes to Dialogflow and the reply is posted back to the DM', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ text: '  hello  ' }),
  );

  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 1);
  assert.equal(ctx.calls.detectIntent[0].text, 'hello');
  assert.match(ctx.calls.detectIntent[0].sessionId, /^[a-f0-9]{32}$/);

  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: AGENT_REPLY,
      threadTs: undefined,
    },
  ]);
});

test('channel mention strips the bot mention and replies in a thread', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, mentionPayload());
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 1);
  assert.equal(ctx.calls.detectIntent[0].text, 'help');
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'C1',
      text: AGENT_REPLY,
      threadTs: '1700000000.000200',
    },
  ]);
});

test('rejects a request with an invalid Slack signature', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload(), {
    secret: 'wrong-secret',
  });

  assert.equal(response.status, 401);
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('rejects a correctly signed request with a stale timestamp', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload(), {
    timestamp: Math.floor(Date.now() / 1000) - 600,
  });

  assert.equal(response.status, 401);
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('ignores bot messages so the bot does not reply to itself', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const payload = dmPayload({ text: 'my own message' });
  payload.event.bot_id = 'B1';
  payload.event.subtype = 'bot_message';

  const response = await sendSlackRequest(ctx.baseUrl, payload);
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('does not answer the same Slack event ID twice', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  await sendSlackRequest(ctx.baseUrl, mentionPayload());
  await sendSlackRequest(ctx.baseUrl, mentionPayload());
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 1);
  assert.equal(ctx.calls.postMessage.length, 1);
});

test('posts a short error reply when Dialogflow fails', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => {
      throw new Error('mock Dialogflow outage');
    },
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload());
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: DIALOGFLOW_ERROR_REPLY,
      threadTs: undefined,
    },
  ]);
});
