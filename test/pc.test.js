import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import {
  createPcService,
  isPcActionRequest,
  parsePcRequest,
  PC_DENIED_REPLY,
} from '../src/pc.js';
import { TELEPHONY_SOURCE } from '../src/webhook.js';

const SIGNING_SECRET = 'test-signing-secret';
const OWNER = 'UCPJ17CKW';
const OWNER_CHANNEL = 'D0B2JMUH43B';
const TOKEN = 'test-bridge-token';
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);
const silentLogger = { error() {}, warn() {}, log() {} };

function signSlack(rawBody) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': String(timestamp),
    'x-slack-signature': signature,
  };
}

function makePc({ fetchImpl } = {}) {
  const calls = [];
  const pc = createPcService({
    bridgeUrl: 'https://bridge.example',
    bridgeToken: TOKEN,
    ownerSlackUserId: OWNER,
    ownerSlackChannelId: OWNER_CHANNEL,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (fetchImpl) {
        return fetchImpl(url, init);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  return { pc, calls };
}

async function startApp({ pc, posted, uploads, dialogflowCalls = [], aiCalls = [] }) {
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: {
      async detectIntent() {
        dialogflowCalls.push('detectIntent');
        return 'Dialogflow answer.';
      },
      async detectIntentDetailed() {
        dialogflowCalls.push('detectIntentDetailed');
        return { reply: 'Dialogflow answer.', isFallback: false };
      },
    },
    ai: {
      async generateReply() {
        aiCalls.push('generateReply');
        return 'AI answer.';
      },
    },
    pc,
    dialogflowWebhookToken: 'webhook-token',
    postMessage: async (message) => posted.push(message),
    uploadFile: async (file) => uploads.push(file),
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function sendSlackDm(ctx, { text, eventId, user = OWNER, channel = OWNER_CHANNEL }) {
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'message',
      channel_type: 'im',
      channel,
      user,
      text,
      ts: '1700000000.000700',
    },
  });
  const response = await fetch(`${ctx.baseUrl}/slack/events`, {
    method: 'POST',
    headers: signSlack(rawBody),
    body: rawBody,
  });
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();
}

test('PC parser accepts clear folder, app, command, and screenshot requests', () => {
  assert.deepEqual(parsePcRequest('open downloads folder on my pc').request, {
    action: 'open-folder',
    folder: 'downloads',
  });
  assert.deepEqual(parsePcRequest('open the pictures folder on my pc').request, {
    action: 'open-folder',
    folder: 'pictures',
  });
  assert.deepEqual(parsePcRequest('open notepad on my pc').request, {
    action: 'open-app',
    app: 'notepad',
  });
  assert.deepEqual(parsePcRequest('launch calculator on my pc').request, {
    action: 'open-app',
    app: 'calculator',
  });
  assert.deepEqual(parsePcRequest('run ipconfig on my pc').request, {
    action: 'run',
    command: 'ipconfig',
  });
  assert.deepEqual(parsePcRequest('take a screenshot of my pc').request, {
    action: 'screenshot',
  });
  assert.deepEqual(parsePcRequest('could you take a screenshot').request, {
    action: 'screenshot',
  });
  for (const text of [
    'open the website',
    'take a screenshot of a whale',
    'run to the store',
    'open a folder of photos',
  ]) {
    assert.equal(isPcActionRequest(text), false, text);
  }
});

test('owner DM PC actions go straight to the bridge with no yes step', async () => {
  const { pc, calls } = makePc();
  const opened = await pc.handle('open downloads folder on my pc', {
    source: 'slack',
    isDm: true,
    userId: OWNER,
    channel: OWNER_CHANNEL,
  });
  assert.equal(opened.handled, true);
  assert.equal(opened.reply, 'Opened Downloads on your PC.');
  assert.doesNotMatch(opened.reply, /reply yes/i);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://bridge.example/pc');
  assert.equal(calls[0].init.headers['x-bridge-token'], TOKEN);
  assert.deepEqual(calls[0].body, {
    action: 'open-folder',
    folder: 'downloads',
    userId: OWNER,
  });

  const app = await pc.handle('open notepad on my pc', {
    source: 'slack',
    isDm: true,
    userId: OWNER,
    channel: OWNER_CHANNEL,
  });
  assert.equal(app.reply, 'Opened Notepad on your PC.');

  const ran = await pc.handle('run hostname on my pc', {
    source: 'slack',
    isDm: true,
    userId: OWNER,
    channel: OWNER_CHANNEL,
  });
  assert.match(ran.reply, /^Ran hostname on your PC\. It returned no output\.$/);
});

test('owner DM screenshot returns the picture bytes for Slack upload', async () => {
  const { pc } = makePc({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          action: 'screenshot',
          image: {
            base64: PNG_BYTES.toString('base64'),
            filename: 'screenshot-20270101T163000.png',
            contentType: 'image/png',
          },
        }),
        { status: 200 },
      ),
  });
  const result = await pc.handle('take a screenshot of my pc', {
    source: 'slack',
    isDm: true,
    userId: OWNER,
    channel: OWNER_CHANNEL,
  });
  assert.equal(result.handled, true);
  assert.equal(result.reply, 'Here is a screenshot of your PC.');
  assert.equal(result.image.filename, 'screenshot-20270101T163000.png');
  assert.equal(result.image.contentType, 'image/png');
  assert.equal(result.image.bytes.equals(PNG_BYTES), true);
});

test('other users, other channels, and the phone line cannot trigger PC actions', async () => {
  const { pc, calls } = makePc();
  const cases = [
    { source: 'slack', isDm: true, userId: 'UOTHER', channel: OWNER_CHANNEL },
    { source: 'slack', isDm: false, userId: OWNER, channel: 'C123' },
    { source: 'slack', isDm: true, userId: OWNER, channel: 'DOTHER' },
    { source: 'phone', isDm: false, userId: OWNER, channel: '' },
    { source: 'slack', isDm: true, userId: '', channel: OWNER_CHANNEL },
  ];
  for (const context of cases) {
    const result = await pc.handle('take a screenshot of my pc', context);
    assert.equal(result.handled, true);
    assert.equal(result.reply, PC_DENIED_REPLY);
  }
  assert.equal(calls.length, 0);
});

test('Slack owner DM opens a folder through the bridge with no yes prompt or AI', async (t) => {
  const opened = { label: 'Downloads' };
  const { pc, calls } = makePc({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true, ...opened }), { status: 200 }),
  });
  const posted = [];
  const uploads = [];
  const dialogflowCalls = [];
  const aiCalls = [];
  const ctx = await startApp({
    pc,
    posted,
    uploads,
    dialogflowCalls,
    aiCalls,
  });
  t.after(ctx.close);

  await sendSlackDm(ctx, {
    text: 'open downloads folder on my pc',
    eventId: 'Ev-pc-open-1',
  });
  assert.equal(calls.length, 1);
  assert.equal(dialogflowCalls.length, 0);
  assert.equal(aiCalls.length, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].channel, OWNER_CHANNEL);
  assert.equal(posted[0].text, 'Opened Downloads on your PC.');
  assert.doesNotMatch(posted[0].text, /reply yes/i);
});

test('Slack owner DM screenshot uploads the image into the DM with no yes prompt', async (t) => {
  const { pc } = makePc({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          action: 'screenshot',
          image: {
            base64: PNG_BYTES.toString('base64'),
            filename: 'screenshot-20270101T163000.png',
            contentType: 'image/png',
          },
        }),
        { status: 200 },
      ),
  });
  const posted = [];
  const uploads = [];
  const dialogflowCalls = [];
  const aiCalls = [];
  const ctx = await startApp({
    pc,
    posted,
    uploads,
    dialogflowCalls,
    aiCalls,
  });
  t.after(ctx.close);

  await sendSlackDm(ctx, {
    text: 'take a screenshot of my pc',
    eventId: 'Ev-pc-shot-1',
  });
  assert.equal(dialogflowCalls.length, 0);
  assert.equal(aiCalls.length, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].channel, OWNER_CHANNEL);
  assert.equal(uploads[0].filename, 'screenshot-20270101T163000.png');
  assert.equal(uploads[0].contentType, 'image/png');
  assert.equal(Buffer.from(uploads[0].content).equals(PNG_BYTES), true);
  assert.equal(uploads[0].initialComment, 'Here is a screenshot of your PC.');
  assert.doesNotMatch(uploads[0].initialComment, /reply yes/i);
});

test('Slack non-owner PC request is refused and never reaches the bridge', async (t) => {
  const { pc, calls } = makePc();
  const posted = [];
  const uploads = [];
  const ctx = await startApp({ pc, posted, uploads });
  t.after(ctx.close);

  await sendSlackDm(ctx, {
    text: 'open downloads folder on my pc',
    eventId: 'Ev-pc-denied-1',
    user: 'UOTHER',
  });
  assert.equal(calls.length, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, PC_DENIED_REPLY);
});

test('phone webhook PC request is refused and never reaches the bridge', async (t) => {
  const { pc, calls } = makePc();
  const posted = [];
  const uploads = [];
  const ctx = await startApp({ pc, posted, uploads });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': 'webhook-token',
    },
    body: JSON.stringify({
      session: 'projects/slack-bot-518722/agent/sessions/call-pc',
      originalDetectIntentRequest: { source: TELEPHONY_SOURCE },
      queryResult: { queryText: 'take a screenshot of my pc' },
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.fulfillmentText, PC_DENIED_REPLY);
  assert.equal(calls.length, 0);
});
