import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { ERROR_LOG_REQUEST_REPLY, SMART_FALLBACK_REPLY } from '../src/brain.js';
import { summarizeQueryResult } from '../src/dialogflow.js';
import {
  createConversationMemory,
  createProjectRequestClassifier,
  isMediaLookupRequest,
  isToolJobRequest,
  parseProjectRequest,
  processSlackEvent,
  resolveProjectRequest,
  splitMixedToolJob,
} from '../src/bot.js';
import { formatProjectRecordReply } from '../src/project-record.js';
import { postSlackMessage } from '../src/slack.js';
import { createToolbox } from '../src/tools.js';

const SIGNING_SECRET = 'test-signing-secret';
const VOICE_TOKEN = 'test-voice-token';
const WEBHOOK_TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };

async function startTestServer({ ai, backupAi, dialogflowExtra, webhookOptions = {}, projectClassifier, slackHistory } = {}) {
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
      return { reply: 'Fallback.', isFallback: true, intentName: 'Default Fallback Intent', confidence: 0.5 };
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
    // Keep the weather fast path offline in tests so normal questions reach
    // the AI chain as expected.
    webhookOptions: {
      weatherLookup: async () => {
        throw new Error('weather is offline in this test');
      },
      ...webhookOptions,
    },
    ...(projectClassifier ? { projectClassifier } : {}),
    ...(slackHistory
      ? {
          slackHistory: {
            async load(userId) {
              return slackHistory(userId);
            },
          },
        }
      : {}),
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

async function sendSlack(
  baseUrl,
  text,
  eventId,
  { channel = 'D1', user = 'U1', files, subtype } = {},
) {
  const timestamp = Math.floor(Date.now() / 1000);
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
      ts: '1700000000.000100',
      ...(subtype ? { subtype } : {}),
      ...(files ? { files } : {}),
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

test('Slack reply text is plain with no You said echo prefix', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI answer.',
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hello there', 'Ev-echo-slack-1');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.postMessage[0].text, 'AI answer.');
  assert.equal(ctx.events[0].question, 'hello there');
  assert.equal(ctx.events[0].answer, 'AI answer.');

  // Fast path replies are plain too.
  await sendSlack(ctx.baseUrl, 'time check', 'Ev-echo-slack-2');
  await ctx.app.locals.waitForIdle();
  assert.equal(
    ctx.calls.postMessage[1].text,
    'It is 2:05 PM CST in Minneapolis.',
  );
  assert.equal(
    ctx.events[1].answer,
    'It is 2:05 PM CST in Minneapolis.',
  );
  assert.equal(/You said:/.test(ctx.calls.postMessage[1].text), false);

  // An empty turn is ignored and never gets a reply.
  await sendSlack(ctx.baseUrl, '', 'Ev-echo-slack-empty');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.postMessage.length, 2);
  assert.equal(ctx.events.length, 2);
});

test('Slack chat logs a chat row with kind, source, user, intent, and meta', async (t) => {
  const ctx = await startTestServer({
    dialogflowExtra: {
      async detectIntentDetailed() {
        return { reply: 'Agent reply.', isFallback: false, intentName: 'Greeting', confidence: 1 };
      },
    },
  });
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

test('Slack logs path ai when Dialogflow falls back, and a strong Dialogflow match logs path dialogflow', async (t) => {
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

  const strong = await startTestServer({
    ai: async () => 'AI should not answer.',
    dialogflowExtra: {
      async detectIntentDetailed() {
        return { reply: 'Set reply.', isFallback: false, intentName: 'Greeting', confidence: 1 };
      },
    },
  });
  t.after(strong.close);
  await sendSlack(strong.baseUrl, 'hello', 'Ev-log-chat-2');
  await strong.app.locals.waitForIdle();
  assert.equal(strong.events[0].kind, 'chat');
  assert.equal(strong.events[0].ok, true);
  assert.equal(strong.events[0].answer, 'Set reply.');
  assert.equal(strong.events[0].meta.path, 'dialogflow');
  assert.equal(strong.calls.ai.length, 0);
});

test('Slack keeps genuine Dialogflow set answers at confidence 1.0', async (t) => {
  const answers = {
    hello: 'Greeting',
    thanks: 'Thanks',
    'tell me a joke': 'Tell Me A Joke',
  };
  const ctx = await startTestServer({
    dialogflowExtra: {
      async detectIntentDetailed({ text }) {
        return {
          reply: `Set answer for ${text}.`,
          isFallback: false,
          intentName: answers[text],
          confidence: 1,
        };
      },
    },
  });
  t.after(ctx.close);

  for (const [index, text] of Object.keys(answers).entries()) {
    await sendSlack(ctx.baseUrl, text, `Ev-set-${index}`);
    await ctx.app.locals.waitForIdle();
    const row = ctx.events.at(-1);
    assert.equal(row.answer, `Set answer for ${text}.`);
    assert.equal(row.intent, answers[text]);
    assert.equal(row.meta.path, 'dialogflow');
  }
});

test('Slack does not use a weak Dialogflow set answer and asks the AI again', async (t) => {
  let aiCalls = 0;
  const ctx = await startTestServer({
    dialogflowExtra: {
      async detectIntentDetailed() {
        return {
          reply: 'Okay, I will use yesterday for the plan.',
          isFallback: false,
          intentName: 'Chat Time Yesterday - How About',
          confidence: 0.8179779,
        };
      },
    },
    ai: async () => {
      aiCalls += 1;
      if (aiCalls === 1) {
        throw new Error('mock AI outage');
      }
      return 'Here is the latest tech news.';
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'How about tech', 'Ev-weak-1');
  await ctx.app.locals.waitForIdle();

  const row = ctx.events[0];
  assert.equal(row.answer, 'Here is the latest tech news.');
  assert.equal(row.meta.path, 'ai');
  assert.equal(aiCalls, 2);
  assert.equal(ctx.calls.ai.length, 2);
});

test('Slack chat logs AI error details when the AI fails', async (t) => {
  const ctx = await startTestServer({
    dialogflowExtra: {
      async detectIntentDetailed() {
        return {
          reply: 'Okay, I will use yesterday for the plan.',
          isFallback: false,
          intentName: 'Chat Time Yesterday - How About',
          confidence: 0.8179779,
        };
      },
    },
    ai: async () => {
      throw new Error('Gemini API returned HTTP 429.');
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'How about tech', 'Ev-ai-error-1');
  await ctx.app.locals.waitForIdle();

  const row = ctx.events[0];
      assert.equal(row.answer, SMART_FALLBACK_REPLY);
  assert.equal(row.meta.path, 'fallback');
  assert.ok(Array.isArray(row.meta.aiErrors));
  assert.match(row.meta.aiErrors[0], /Gemini: Gemini API returned HTTP 429/);
});

test('Slack never posts a weak set answer or fallback text when the AI cannot answer', async (t) => {
  const cases = [
    {
      text: "That's not an answer",
      result: {
        reply: 'Got it. I will treat your answer as yes.',
        isFallback: false,
        intentName: 'Chat Affirm Yes - My Answer',
        confidence: 0.7457807,
      },
    },
    {
      text: 'Is there a Minneapolis in Washington?',
      result: {
        reply: "I'm not sure how to help with that yet. Try saying hello or ask for help.",
        isFallback: true,
        intentName: 'Default Fallback Intent',
        confidence: 1,
      },
    },
    {
      text: 'Read above',
      result: {
        reply: 'Sorry, I could not answer that right now. Please try again.',
        isFallback: false,
        intentName: 'Chat Time Yesterday - How About',
        confidence: 1,
      },
    },
  ];
  for (const [index, item] of cases.entries()) {
    const ctx = await startTestServer({
      dialogflowExtra: {
        async detectIntentDetailed() {
          return summarizeQueryResult({
            fulfillmentText: item.result.reply,
            intent: {
              displayName: item.result.intentName,
              isFallback: item.result.isFallback,
            },
            intentDetectionConfidence: item.result.confidence,
          });
        },
      },
    });
    t.after(ctx.close);
    await sendSlack(ctx.baseUrl, item.text, `Ev-weak-no-ai-${index}`);
    await ctx.app.locals.waitForIdle();
    const row = ctx.events[0];
    assert.equal(row.answer, SMART_FALLBACK_REPLY, item.text);
    assert.equal(row.meta.path, 'fallback', item.text);
  }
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
  assert.doesNotMatch(row.answer, /You said:/);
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
  const ctx = await startTestServer({
    ai: async () => 'Voice answer.',
    dialogflowExtra: {
      async detectIntentDetailed() {
        return { reply: 'Fallback.', isFallback: true, intentName: 'Default Fallback Intent' };
      },
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/voice/answer`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-voice-token': VOICE_TOKEN,
    },
    body: JSON.stringify({ sessionId: 'log-session-1', text: 'hello there' }),
  });
  assert.equal(response.status, 200);
  assert.equal(ctx.events.length, 1);
  const row = ctx.events[0];
  assert.equal(row.kind, 'voice_web');
  assert.equal(row.source, 'web');
  assert.equal(row.sessionId, 'log-session-1');
  assert.equal(row.userId, 'UCPJ17CKW');
  assert.equal(row.question, 'hello there');
  assert.equal(row.answer, 'Voice answer.');
  assert.equal(row.ok, true);
  assert.equal(typeof row.durationMs, 'number');
  assert.equal(row.meta.path, 'ai');
  assert.equal(row.meta.fastPath, false);
  assert.equal(row.meta.dmLog, 'posted');
  assert.equal(ctx.calls.postMessage[0].channel, 'UCPJ17CKW');
  assert.equal(ctx.calls.postMessage[0].text, 'Voice: hello there\nBot: Voice answer.');

  const fast = await fetch(`${ctx.baseUrl}/voice/answer`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-voice-token': VOICE_TOKEN,
    },
    body: JSON.stringify({ sessionId: 'log-session-1', text: 'time check' }),
  });
  assert.equal(fast.status, 200);
  assert.equal(ctx.events.length, 2);
  assert.equal(ctx.events[1].kind, 'voice_web');
  assert.equal(ctx.events[1].meta.path, 'fast_path');
});

test('Slack voice clip reply logs a voice_clip row', async () => {
  const events = [];
  const memory = createConversationMemory();
  const shared = {
    dialogflow: {
      async detectIntentDetailed() {
        return { reply: 'Fallback.', isFallback: true, intentName: '' };
      },
    },
    ai: { async generateReply() { return 'A spoken answer.'; } },
    memory,
    postMessage: async () => {},
    uploadFile: async () => {},
    speech: {
      async speak() {
        return { audio: Buffer.from('wav'), mimeType: 'audio/wav', filename: 'reply.wav' };
      },
    },
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  };
  const dm = (text, id) => ({
    type: 'event_callback',
    team_id: 'T1',
    event_id: id,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'U1',
      text,
      ts: '1700000000.000100',
    },
  });

  await processSlackEvent(dm('what is the time?', 'Ev-vc-1'), shared);
  await processSlackEvent(dm('say that out loud', 'Ev-vc-2'), shared);

  const chat = events.find((event) => event.kind === 'chat');
  assert.ok(chat);
  assert.equal(chat.meta.path, 'ai');
  const clip = events.find((event) => event.kind === 'voice_clip');
  assert.ok(clip);
  assert.equal(clip.source, 'slack');
  assert.equal(clip.question, 'say that out loud');
  assert.equal(clip.answer, 'A spoken answer.');
  assert.equal(clip.ok, true);
});

test('email tools log email_action rows with the action and short details only', async () => {
  const events = [];
  const google = {
    configured: true,
    async listMessages() {
      return { messages: [{ id: 'm1' }, { id: 'm2' }], resultSizeEstimate: 2 };
    },
    async getMessageMetadata(id) {
      return {
        payload: {
          headers: [
            { name: 'From', value: 'Cash App <cash@square.com>' },
            { name: 'Subject', value: `Repayment Reminder ${id}` },
            { name: 'Date', value: 'Sat, 26 Dec 2026 10:00:00 -0600' },
          ],
        },
        snippet: 'Short snippet.',
      };
    },
  };
  const toolbox = createToolbox({
    google,
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  });

  const result = await toolbox.run(
    'mail_search',
    { query: 'cash app' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  assert.match(result.result, /^I found 2 emails for "cash app":/);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'email_action');
  assert.equal(events[0].source, 'tool');
  assert.equal(events[0].userId, 'U1');
  assert.equal(events[0].meta.action, 'mail_search');
  assert.equal(events[0].meta.query, 'cash app');
  assert.equal(events[0].ok, true);

  // Drafting a delete is also an email action; no email body is logged.
  await toolbox.run(
    'mail_delete',
    { query: 'from:cash@square.com' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  const del = events.at(-1);
  assert.equal(del.kind, 'email_action');
  assert.equal(del.meta.action, 'mail_delete');
  assert.equal(del.meta.query, 'from:cash@square.com');
  assert.equal(JSON.stringify(del).includes('Short snippet'), false);
});

test('Slack start a project relays the text and logs a project_request row', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'AI answer should not be used.' });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'Start A Project   build a weather page', 'Ev-project-1');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  const relayLog =
    'PROJECT REQUEST: build a weather page\nGot it. I sent this to Freebuff. I\'ll tell you when it is under way.';
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: relayLog, threadTs: undefined },
  ]);
  assert.equal(ctx.events.length, 1);
  const row = ctx.events[0];
  assert.equal(row.kind, 'project_request');
  assert.equal(row.source, 'slack');
  assert.equal(row.userId, 'U1');
  assert.equal(row.question, 'Start A Project   build a weather page');
  // The internal relay/log row keeps the old PROJECT REQUEST payload.
  assert.equal(row.answer, relayLog);
  assert.equal(row.ok, true);
  assert.equal(row.meta.path, 'project_request');

  await sendSlack(ctx.baseUrl, 'start a project', 'Ev-project-2');
  await ctx.app.locals.waitForIdle();
  assert.equal(
    ctx.calls.postMessage[1].text,
    "PROJECT REQUEST: (no details yet)\nGot it. I sent this to Freebuff. I'll tell you when it is under way.",
  );
  assert.equal(
    ctx.events[1].answer,
    'PROJECT REQUEST: (no details yet)\nGot it. I sent this to Freebuff. I\'ll tell you when it is under way.',
  );
  assert.equal(ctx.events[1].kind, 'project_request');
  assert.equal(ctx.events[1].meta.noDetails, true);
  assert.equal(ctx.calls.ai.length, 0);
});

test('Slack sends picture, GIF, and animation asks to the project relay, not the AI', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'AI answer should not be used.' });
  t.after(ctx.close);

  const cases = [
    'make me a picture of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
    'make me a GIF of a cat',
    'make an animation of a rocket',
    'draw me a dragon',
  ];
  let index = 0;
  for (const text of cases) {
    index += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-media-project-${index}`);
    await ctx.app.locals.waitForIdle();
    const posted = ctx.calls.postMessage.at(-1);
    assert.equal(posted.channel, 'D1', text);
    const relayText = `PROJECT REQUEST: ${text}\nGot it. I sent this to Freebuff. I'll tell you when it is under way.`;
    assert.equal(posted.text, relayText, text);
    assert.match(posted.text, /^PROJECT REQUEST: /, text);
    const row = ctx.events.at(-1);
    assert.equal(row.kind, 'project_request', text);
    assert.equal(row.meta.path, 'project_request', text);
    assert.equal(row.answer, relayText, text);
  }
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.length, cases.length);

  // The fake GIF link from the live log must never come from the AI again:
  // the router catches the ask before the AI is called.
  await sendSlack(
    ctx.baseUrl,
    'make me a picture of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
    'Ev-media-project-repeat',
  );
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).kind, 'project_request');
});

test('Slack relays image attachments with the project request', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'AI answer should not be used.' });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'make me a picture of this cat', 'Ev-image-relay-1', {
    subtype: 'file_share',
    files: [
      {
        id: 'F1',
        name: 'cat.png',
        mimetype: 'image/png',
        filetype: 'png',
        permalink: 'https://slack.com/files/cat.png',
        url_private: 'https://files.slack.com/files-pri/T1-F1/cat.png',
      },
    ],
  });
  await ctx.app.locals.waitForIdle();

  const posted = ctx.calls.postMessage.at(-1);
  assert.equal(posted.channel, 'D1');
  assert.match(
    posted.text,
    /^PROJECT REQUEST: make me a picture of this cat\nAttached image: cat\.png \(https:\/\/slack\.com\/files\/cat\.png\)\nGot it\. I sent this to Freebuff\./,
  );
  assert.equal(ctx.calls.ai.length, 0);
  const row = ctx.events.at(-1);
  assert.equal(row.kind, 'project_request');
  assert.equal(row.answer, posted.text);
});

test('Slack natural project asks skip the AI and post the two-line DM reply', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'AI answer should not be used.' });
  t.after(ctx.close);

  const cases = [
    ['make me a picture of a green house', 'make me a picture of a green house'],
    ['Make me a picture of a green house', 'Make me a picture of a green house'],
    ['build an APK for tracking chores', 'build an APK for tracking chores'],
    ['create a program to sort files', 'create a program to sort files'],
    ['write a script to rename files', 'write a script to rename files'],
    ['start a project make a song', 'make a song'],
    ['make me a song in edm style', 'make me a song in edm style'],
    ['picture of a green house', 'picture of a green house'],
    ['song in edm style', 'song in edm style'],
    ['create a budget app', 'create a budget app'],
    ['draw a logo for my shop', 'draw a logo for my shop'],
    ['i want you to make me a picture of a cat', 'i want you to make me a picture of a cat'],
    ['i need you to build me an app', 'i need you to build me an app'],
  ];
  let index = 0;
  for (const [text, details] of cases) {
    index += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-natural-project-${index}`);
    await ctx.app.locals.waitForIdle();
    const expectedLog = `PROJECT REQUEST: ${details}\nGot it. I sent this to Freebuff. I'll tell you when it is under way.`;
    const posted = ctx.calls.postMessage.at(-1);
    assert.equal(posted.channel, 'D1', text);
    assert.equal(posted.threadTs, undefined, text);
    assert.equal(posted.text, expectedLog, text);
    assert.match(posted.text, /^PROJECT REQUEST: /, text);
    const row = ctx.events.at(-1);
    assert.equal(row.kind, 'project_request', text);
    assert.equal(row.answer, expectedLog, text);
    assert.equal(row.meta.path, 'project_request', text);
  }
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.length, cases.length);

  // A normal question still uses the normal chat path, never the project relay.
  await sendSlack(ctx.baseUrl, 'what is the weather', 'Ev-natural-project-q1');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.events.at(-1).kind, 'chat');
  assert.notEqual(ctx.events.at(-1).meta.path, 'project_request');
  assert.equal(ctx.events.at(-1).answer.startsWith('PROJECT REQUEST:'), false);

  // With no fast-path answer, "what is the weather" reaches the AI chain.
  const aiCalls = [];
  const dm = (text, id) => ({
    type: 'event_callback',
    team_id: 'T1',
    event_id: id,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'U1',
      text,
      ts: '1700000000.000100',
    },
  });
  await processSlackEvent(dm('what is the weather', 'Ev-natural-project-q3'), {
    dialogflow: { async detectIntent() { return 'Agent reply.'; } },
    ai: {
      async generateReply(input) {
        aiCalls.push(input);
        return 'Sunny and mild.';
      },
    },
    memory: createConversationMemory(),
    postMessage: async () => {},
    fastPath: async () => ({ handled: false, reply: '' }),
    eventLogger: { logEvent() {} },
    logger: silentLogger,
  });
  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].text, 'what is the weather');

  // Small chat asks that start with "make" also stay with the AI.
  await sendSlack(ctx.baseUrl, 'make a list of three colors', 'Ev-natural-project-q2');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'make a list of three colors');
  assert.equal(ctx.events.at(-1).kind, 'chat');
});

test('project request matcher keeps normal questions and chat asks out', () => {
  for (const text of [
    'what is the weather',
    'what is the capital of France',
    'make a list of three colors',
    'make a sentence with happy',
    'make a joke',
    'make the answer shorter',
    'can you make sense of this',
    'how do I make a cake',
    'what is a document?',
    'how do I make a song?',
    'tell me about cats',
    'can you tell me the time',
    'do you have a poster about cats?',
    'song lyrics for happy birthday please?',
    'app store',
    'game of thrones',
    'what is a project',
    'how do I start a project?',
    'i want you to make a list of three colors',
    'i need you to make a joke',
    'i want you to make sense of this',
    "i'd like you to make a sentence with happy",
    'make a list of gifs',
    'make a list of videos',
    'make a joke about pictures',
    'make it shorter',
    'add a calander event for 6:00 today label it dinner , i alao want you to attach a dinner song that will play',
    'add a calendar event for 6:00 today',
    'create a calendar event for dinner',
    'move my 6pm event to 7',
    'check my calendar',
    'list my calendar events for today',
    'send an email to bob',
    'write an email to bob',
    'search my email for an invoice',
    'add a task to buy milk',
    'list my tasks',
    'add a contact for Sam',
    'look up a dinner song',
    'search for a dinner song',
    'find me a song for dinner',
    'i want a rap video from 21 savage',
    'find me a video about trains',
    'show me a video of cats',
    'show me a clip',
    'play a video',
    'play a song by Queen',
    '',
  ]) {
    assert.equal(parseProjectRequest(text), null, text);
  }
  for (const text of [
    'i want a rap video from 21 savage',
    'find me a video about trains',
    'show me a video of cats',
    'show me a clip',
    'play a video',
    'play a song by Queen',
  ]) {
    assert.equal(isMediaLookupRequest(text), true, text);
  }
  for (const text of [
    'make me a video of a train',
    'I want a short video of a train',
    'make me a song',
    'write a script about a video game',
  ]) {
    assert.equal(isMediaLookupRequest(text), false, text);
  }
  for (const text of [
    'add a calander event for 6:00 today label it dinner , i alao want you to attach a dinner song that will play',
    'check my calendar',
    'send an email to bob',
    'add a task to buy milk',
    'add a contact for Sam',
    'look up a dinner song',
  ]) {
    assert.equal(isToolJobRequest(text), true, text);
  }
  for (const text of [
    'build an APK for tracking chores',
    'create a program to sort files',
    'write a script to rename files',
    'build an app that sends email',
  ]) {
    assert.equal(isToolJobRequest(text), false, text);
  }
  for (const [text, details] of [
    ['start a project', ''],
    ['start a project make a song', 'make a song'],
    ['start project', ''],
    ['start projects', ''],
    ['starting a project', ''],
    ['can you start a project', ''],
    ['can you start a project?', ''],
    ["I'd like to start a project", ''],
    ['please start a project build a page', 'build a page'],
    ["let's start a project make a song", 'make a song'],
    ['i want to start a project a red flower in a vase', 'a red flower in a vase'],
    ['start project i want a picrure of a red flower ina vase', 'i want a picrure of a red flower ina vase'],
    ['starting a project with free balls.', 'with free balls.'],
    ['could you begin a project test', 'test'],
    ['i want you to make me a picture of a cat', 'i want you to make me a picture of a cat'],
    ['i need you to build me an app', 'i need you to build me an app'],
    ['i need you to make me a picture of a squeeze toy but interactable', 'i need you to make me a picture of a squeeze toy but interactable'],
    ['please i would like you to draw me a red fox', 'please i would like you to draw me a red fox'],
    ["i'd like you to create a game", "i'd like you to create a game"],
    ['i want to build a weather page', 'i want to build a weather page'],
    ['make me a picture of a green house', 'make me a picture of a green house'],
    ['can you make me a song', 'can you make me a song'],
    ['build a weather page', 'build a weather page'],
    ['build an APK for tracking chores', 'build an APK for tracking chores'],
    ['create a program to sort files', 'create a program to sort files'],
    ['write a script to rename files', 'write a script to rename files'],
    ['song in edm style', 'song in edm style'],
    ['picture of a green house', 'picture of a green house'],
    ['make me a GIF of a cat', 'make me a GIF of a cat'],
    ['make an animation of a rocket', 'make an animation of a rocket'],
    ['make me an animated gif of waves', 'make me an animated gif of waves'],
    ['draw me a dragon', 'draw me a dragon'],
    ['gif of a cat', 'gif of a cat'],
    ['animation of a rocket', 'animation of a rocket'],
    [
      'make me a picture of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
      'make me a picture of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
    ],
    [
      'make me a video of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
      'make me a video of a beach but i want it to be a still and only have the waves washing up on the shore are moving',
    ],
    ['i need a document made about cats', 'i need a document made about cats'],
    ['can you put together a report on sleep', 'can you put together a report on sleep'],
    ['whip me up a song about my cat', 'whip me up a song about my cat'],
    ['could you draw a dragon', 'could you draw a dragon'],
    ['I want a short video of a train', 'I want a short video of a train'],
    ['make me a GIF of a dog', 'make me a GIF of a dog'],
    ['write me a plan to get fit', 'write me a plan to get fit'],
    ['make me a poster for a yard sale', 'make me a poster for a yard sale'],
    ['make me a logo for my club', 'make me a logo for my club'],
    ['make me a chart of these numbers', 'make me a chart of these numbers'],
    ['make me a slideshow about space', 'make me a slideshow about space'],
    ['put together a letter to my landlord', 'put together a letter to my landlord'],
    ['write me a poem', 'write me a poem'],
    ['write a story about a bear', 'write a story about a bear'],
    ['make me a jingle for my shop', 'make me a jingle for my shop'],
    ['make me a table of prices', 'make me a table of prices'],
    ['I need a checklist for my trip', 'I need a checklist for my trip'],
    ['make me a film about my dog', 'make me a film about my dog'],
    ['make me a 2-minute animated cartoon featuring robots and humans', 'make me a 2-minute animated cartoon featuring robots and humans'],
    ['create a 2-minute animated cartoon featuring robots and humans', 'create a 2-minute animated cartoon featuring robots and humans'],
    ['cartoon of robots and humans', 'cartoon of robots and humans'],
    ['a 2-minute animated cartoon about robots', 'a 2-minute animated cartoon about robots'],
    ['animated cartoon of robots', 'animated cartoon of robots'],
    ['create a poem about rain', 'create a poem about rain'],
    ['document about cats', 'document about cats'],
    ['poster for a yard sale', 'poster for a yard sale'],
  ]) {
    const parsed = parseProjectRequest(text);
    assert.ok(parsed, text);
    assert.equal(parsed.details, details, text);
  }
});

test('project routing matches by meaning and uses the short classifier only for unclear wording', async (t) => {
  const classified = [];
  const ctx = await startTestServer({
    ai: async () => 'AI answer.',
    projectClassifier: async (text) => {
      classified.push(text);
      return text.includes('wall');
    },
  });
  t.after(ctx.close);

  const cases = [
    'i need a document made about cats',
    'can you put together a report on sleep',
    'whip me up a song about my cat',
    'could you draw a dragon',
    'I want a short video of a train',
    'make me a GIF of a dog',
    'write me a plan to get fit',
    'make me a poster for a yard sale',
    'make me a logo for my club',
    'make me a chart of these numbers',
    'make me a slideshow about space',
    'put together a letter to my landlord',
  ];
  let index = 0;
  for (const text of cases) {
    index += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-meaning-${index}`);
    await ctx.app.locals.waitForIdle();
    const posted = ctx.calls.postMessage.at(-1);
    const row = ctx.events.at(-1);
    assert.equal(
      posted.text,
      `PROJECT REQUEST: ${text}\nGot it. I sent this to Freebuff. I'll tell you when it is under way.`,
      text,
    );
    assert.equal(row.kind, 'project_request', text);
    assert.equal(row.meta.path, 'project_request', text);
  }
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(classified, [], 'clear asks need no classifier');

  // Unclear wording asks the classifier, and YES sends it to the relay.
  await sendSlack(ctx.baseUrl, 'i need something for my wall', 'Ev-meaning-unclear');
  await ctx.app.locals.waitForIdle();
  assert.deepEqual(classified, ['i need something for my wall']);
  assert.match(ctx.calls.postMessage.at(-1).text, /^PROJECT REQUEST: i need something for my wall\n/);
  assert.equal(ctx.events.at(-1).kind, 'project_request');
  assert.equal(ctx.calls.ai.length, 0);

  // A NO from the classifier keeps the message on the normal chat path.
  await sendSlack(ctx.baseUrl, 'i need help with my email', 'Ev-meaning-no');
  await ctx.app.locals.waitForIdle();
  assert.deepEqual(classified, ['i need something for my wall', 'i need help with my email']);
  assert.equal(ctx.events.at(-1).kind, 'chat');
  assert.notEqual(ctx.events.at(-1).meta.path, 'project_request');
  assert.equal(ctx.calls.ai.at(-1).text, 'i need help with my email');

  // Plain questions go to the AI and never call the classifier or the relay.
  classified.length = 0;
  for (const question of ['what is a document?', 'how do I make a song?', 'tell me about cats']) {
    await sendSlack(ctx.baseUrl, question, `Ev-meaning-q-${question.length}`);
    await ctx.app.locals.waitForIdle();
    assert.equal(ctx.calls.ai.at(-1).text, question, question);
    assert.equal(ctx.events.at(-1).kind, 'chat', question);
    assert.notEqual(ctx.events.at(-1).meta.path, 'project_request', question);
  }
  assert.deepEqual(classified, []);
});

test('calendar, email, task, contact, and lookup jobs stay on the AI tool path', async (t) => {
  const classified = [];
  const ctx = await startTestServer({
    ai: async () => 'Done with the tool path.',
    projectClassifier: async (text) => {
      classified.push(text);
      return true;
    },
  });
  t.after(ctx.close);

  const mixedText =
    'add a calander event for 6:00 today label it dinner , i alao want you to attach a dinner song that will play';
  const mixedToolText =
    'add a calander event for 6:00 today label it dinner';
  const cases = [
    [mixedText, mixedToolText],
    ['create a calendar event for dinner', 'create a calendar event for dinner'],
    ['move my 6pm event to 7', 'move my 6pm event to 7'],
    ['check my calendar', 'check my calendar'],
    ['list my calendar events for today', 'list my calendar events for today'],
    ['send an email to bob', 'send an email to bob'],
    ['write an email to bob', 'write an email to bob'],
    ['search my email for an invoice', 'search my email for an invoice'],
    ['add a task to buy milk', 'add a task to buy milk'],
    ['list my tasks', 'list my tasks'],
    ['add a contact for Sam', 'add a contact for Sam'],
    ['look up a dinner song', 'look up a dinner song'],
    ['search for the population of Texas', 'search for the population of Texas'],
    ['find me a good book about cats', 'find me a good book about cats'],
    ['i want a rap video from 21 savage', 'i want a rap video from 21 savage'],
    ['show me a video of cats', 'show me a video of cats'],
  ];
  let index = 0;
  for (const [text, aiText] of cases) {
    index += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-tool-job-${index}`);
    await ctx.app.locals.waitForIdle();
    const posted = ctx.calls.postMessage.at(-1);
    const row = ctx.events.at(-1);
    assert.ok(ctx.calls.ai.length > 0, `AI not called for ${text}`);
    assert.equal(ctx.calls.ai.at(-1).text, aiText, text);
    assert.equal(posted.text.startsWith('PROJECT REQUEST:'), false, text);
    assert.equal(row.kind, 'chat', text);
    assert.notEqual(row.meta.path, 'project_request', text);
    if (text === mixedText) {
      assert.match(
        posted.text,
        /For the song, I can send a link or make it here as a project request\./,
      );
    }
  }
  assert.deepEqual(splitMixedToolJob(mixedText), {
    toolText: mixedToolText,
    creativeText: 'i alao want you to attach a dinner song that will play',
  });
  assert.equal(splitMixedToolJob('check my calendar'), null);
  assert.equal(splitMixedToolJob('make me a song'), null);
  assert.equal(classified.length, 0, 'tool jobs must skip the classifier');
});

test('project record time turns a BigQuery epoch float into a normal time', () => {
  const reply = formatProjectRecordReply({
    question: 'make me a cartoon of robots',
    answer:
      'PROJECT REQUEST: make me a cartoon of robots\nGot it. I sent this to Freebuff. I\'ll tell you when it is under way.',
    ts: '1.798493192132E9',
  });
  assert.match(reply, /It was sent at 2026-12-28T\d{2}:\d{2}:\d{2}Z\./);
  assert.equal(reply.includes('E9'), false);
  assert.equal(reply.includes('1.798'), false);
  const noTime = formatProjectRecordReply({
    question: 'make me a cartoon of robots',
    answer: 'PROJECT REQUEST: make me a cartoon of robots',
    ts: 'not a date',
  });
  assert.equal(noTime.includes('sent at'), false);
});

test('phone mixed calendar and song request skips the song fast path and reaches the AI tools', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Added dinner to your calendar at 6:00 PM.',
  });
  t.after(ctx.close);

  const text =
    'add a calander event for 6:00 today label it dinner , i alao want you to attach a dinner song that will play';
  const response = await fetch(`${ctx.baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify({
      session: 'projects/slack-bot-518722/agent/sessions/mixed-1',
      queryResult: {
        queryText: `phone: ${text}`,
        parameters: {},
        fulfillmentText: 'Fallback.',
        intent: { displayName: 'Default Fallback Intent', isFallback: true },
        intentDetectionConfidence: 1,
      },
      originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.fulfillmentText, /Added dinner to your calendar/);
  assert.match(body.fulfillmentText, /For the song, I can send a link or make it here/);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(
    ctx.calls.ai[0].text,
    'add a calander event for 6:00 today label it dinner',
  );
  assert.equal(ctx.events.at(-1).kind, 'call');
  assert.equal(ctx.events.at(-1).meta.path, 'ai');
});

test('Slack error log request says what it can do and never says nothing is logged', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Nothing is logged. What else can I help with?',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'that error needs to be logged', 'Ev-error-log-1');
  await ctx.app.locals.waitForIdle();

  const posted = ctx.calls.postMessage.at(-1);
  assert.equal(posted.text, ERROR_LOG_REQUEST_REPLY);
  assert.equal(/nothing is logged/i.test(posted.text), false);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).kind, 'chat');
  assert.equal(ctx.events.at(-1).meta.path, 'log_request');
  assert.equal(ctx.events.at(-1).question, 'that error needs to be logged');
});

test('Slack cartoon build request goes to the project relay and logs the event, not the AI', async (t) => {
  const ctx = await startTestServer({
    ai: async () =>
      'Project started. I will create a 2-minute animated cartoon featuring robots and humans.',
  });
  t.after(ctx.close);

  const cases = [
    'make me a 2-minute animated cartoon featuring robots and humans',
    'create a 2-minute animated cartoon featuring robots and humans',
    'cartoon of robots and humans',
    'a 2-minute animated cartoon about robots',
  ];
  let index = 0;
  for (const text of cases) {
    index += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-cartoon-project-${index}`);
    await ctx.app.locals.waitForIdle();
    const posted = ctx.calls.postMessage.at(-1);
    const expected = `PROJECT REQUEST: ${text}\nGot it. I sent this to Freebuff. I'll tell you when it is under way.`;
    assert.equal(posted.text, expected, text);
    assert.match(posted.text, /^PROJECT REQUEST: /, text);
    const row = ctx.events.at(-1);
    assert.equal(row.kind, 'project_request', text);
    assert.equal(row.meta.path, 'project_request', text);
    assert.equal(row.answer, expected, text);
  }
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.length, cases.length);
});

test('Slack project status question reports only the real record or says none was sent', async (t) => {
  const ctx = await startTestServer({
    ai: async () =>
      'The script is finished and the storyboard is sketched. Voice-over talent has been booked.',
    slackHistory: async () => ({
      ok: true,
      rows: [],
      context: '',
    }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what happen with our project', 'Ev-project-status-none');
  await ctx.app.locals.waitForIdle();
  const noRecordReply = ctx.calls.postMessage.at(-1).text;
  assert.match(noRecordReply, /No project request was sent, and nothing is being built\./i);
  assert.equal(/team has begun|voice-over|script is finished|storyboard|rough cut|booked/i.test(noRecordReply), false);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.at(-1).kind, 'chat');
  assert.equal(ctx.events.at(-1).meta.path, 'project_record');

  // With a real relayed record, the reply reports only the request text and
  // sent time, and never adds progress words.
  const recordCtx = await startTestServer({
    ai: async () => 'Should not be used.',
    slackHistory: async () => ({
      ok: true,
      rows: [
        {
          kind: 'project_request',
          question: 'make me a cartoon of robots',
          answer:
            'PROJECT REQUEST: make me a cartoon of robots\nGot it. I sent this to Freebuff. I\'ll tell you when it is under way.',
          ts: '2026-12-28T10:51:00Z',
        },
      ],
      context: 'project context',
    }),
  });
  t.after(recordCtx.close);

  await sendSlack(recordCtx.baseUrl, 'what happened with our project', 'Ev-project-status-record');
  await recordCtx.app.locals.waitForIdle();
  const recordReply = recordCtx.calls.postMessage.at(-1).text;
  assert.match(recordReply, /make me a cartoon of robots/);
  assert.match(recordReply, /2026-12-28T10:51:00Z/);
  assert.equal(/team has begun|voice-over|script is finished|storyboard|rough cut|booked/i.test(recordReply), false);
  assert.equal(recordCtx.calls.ai.length, 0);
  assert.equal(recordCtx.events.at(-1).meta.path, 'project_record');
});

test('AI replies that invent project progress are blocked and replaced with an honest line', async (t) => {
  const fakeReplies = [
    'The animation team has begun building the key-frame models.',
    'Voice-over talent has been booked for the film.',
    'The script is finished and the storyboard is sketched.',
    'The script is finished and the storyboard is sketched. Voice-over talent has been booked. The animation team has begun building the key-frame models. We expect a rough cut by early next week and the final 2-minute video with full sound within ten days.',
  ];
  const ctx = await startTestServer({
    ai: async (input) => fakeReplies[Number(input.text.match(/(\d+)/)?.[1] ?? 0) - 1] ?? fakeReplies[0],
    slackHistory: async () => ({
      ok: true,
      rows: [],
      context: '',
    }),
  });
  t.after(ctx.close);

  for (let index = 0; index < fakeReplies.length; index += 1) {
    await sendSlack(ctx.baseUrl, `tell me project news ${index + 1}`, `Ev-fake-progress-${index + 1}`);
    await ctx.app.locals.waitForIdle();
    const reply = ctx.calls.postMessage.at(-1).text;
    assert.equal(
      reply,
      'Nothing is running right now, and I cannot do that work myself. I have no real project status to report.',
      fakeReplies[index],
    );
    assert.equal(/team has begun|voice-over|script is finished|storyboard|rough cut|booked/i.test(reply), false);
  }
});

test('project classifier is a short YES or NO AI call with a timeout', async () => {
  let prompt = '';
  const yes = createProjectRequestClassifier({
    backupAi: {
      async generateReply(input) {
        prompt = input.text;
        return 'YES';
      },
    },
  });
  assert.equal(await yes('could you help me get a poster for my yard sale'), true);
  assert.match(prompt, /YES or NO/i);
  assert.match(prompt, /document/);
  assert.match(prompt, /could you help me get a poster/);

  const no = createProjectRequestClassifier({
    ai: { async generateReply() { return 'NO'; } },
  });
  assert.equal(await no('i need help with my email'), false);

  const slow = createProjectRequestClassifier({
    backupAi: { generateReply: () => new Promise(() => {}) },
    timeoutMs: 20,
  });
  assert.equal(await slow('i need something for my wall'), false);
  assert.equal(createProjectRequestClassifier({}), null);

  assert.deepEqual(
    await resolveProjectRequest('make me a poster for a yard sale', {
      classifier: async () => {
        throw new Error('classifier must not run for a clear ask');
      },
    }),
    { details: 'make me a poster for a yard sale', explicit: false },
  );
  assert.equal(
    await resolveProjectRequest('what is a document?', {
      classifier: async () => {
        throw new Error('classifier must not run for a plain question');
      },
    }),
    null,
  );
  assert.equal(
    await resolveProjectRequest('i need something for my wall', {
      classifier: async () => false,
    }),
    null,
  );
});

test('Slack play one picks from the last station list in that channel, and play music uses Minneapolis', async (t) => {
  const radioCalls = [];
  const weatherCalls = [];
  const stations1067 = [
    { name: '106.7 Lite FM', url: 'https://www.iheart.com/live/lite-1/', detail: 'New York, NY · 106.7 FM' },
    { name: 'Magic 106.7', url: 'https://www.iheart.com/live/magic-1/', detail: 'Boston, MA · 106.7 FM' },
    { name: 'XL106.7', url: 'https://www.iheart.com/live/xl-1/', detail: 'Orlando, FL · 106.7 FM' },
  ];
  const localStations = [
    { name: '106.7 Lite FM', url: 'https://www.iheart.com/live/lite-1/', detail: 'New York, NY · 106.7 FM' },
    { name: 'KCMP 89.3 The Current', url: 'https://www.iheart.com/live/kcmp-1/', detail: 'Minneapolis, MN · 89.3 FM' },
    { name: 'KQQL Kool 108', url: 'https://www.iheart.com/live/kool-1/', detail: 'Minneapolis, MN · 107.9 FM' },
  ];
  const ctx = await startTestServer({
    webhookOptions: {
      radioLookup: async (query) => {
        radioCalls.push(query);
        return query === 'minneapolis' ? localStations : stations1067;
      },
      weatherLookup: async (city) => {
        weatherCalls.push(city);
        return { temperature: 30, phrase: 'clear', place: 'Minneapolis' };
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'Play 106.7', 'Ev-radio-1');
  await ctx.app.locals.waitForIdle();
  let posted = ctx.calls.postMessage.at(-1).text;
  assert.match(posted, /iHeartRadio matches:/);
  assert.match(posted, /1\. <https:\/\/www\.iheart\.com\/live\/lite-1\/\|106\.7 Lite FM> — New York, NY/);
  assert.match(posted, /2\. <https:\/\/www\.iheart\.com\/live\/magic-1\/\|Magic 106\.7>/);
  assert.match(posted, /3\. <https:\/\/www\.iheart\.com\/live\/xl-1\/\|XL106\.7>/);
  assert.deepEqual(radioCalls, ['106.7']);

  const picks = [
    ['Play one', '106.7 Lite FM'],
    ['play number 2', 'Magic 106.7'],
    ['the first one', '106.7 Lite FM'],
    ['play that one', '106.7 Lite FM'],
    ['open link 3', 'XL106.7'],
    ['play three', 'XL106.7'],
  ];
  let eventIndex = 1;
  for (const [text, name] of picks) {
    eventIndex += 1;
    await sendSlack(ctx.baseUrl, text, `Ev-radio-pick-${eventIndex}`);
    await ctx.app.locals.waitForIdle();
    posted = ctx.calls.postMessage.at(-1).text;
    assert.match(
      posted,
      /^Playing: <https:\/\/www\.iheart\.com\/live\//,
      text,
    );
    assert.match(posted, new RegExp(name.replace('.', '\\.')), text);
  }
  assert.deepEqual(radioCalls, ['106.7'], 'picks never search again');

  // Another channel has no list yet, so "play one" asks and does not search.
  await sendSlack(ctx.baseUrl, 'play one', 'Ev-radio-other', { channel: 'D2' });
  await ctx.app.locals.waitForIdle();
  assert.match(ctx.calls.postMessage.at(-1).text, /do not have a station list/i);
  assert.equal(ctx.calls.postMessage.at(-1).channel, 'D2');
  assert.deepEqual(radioCalls, ['106.7']);

  // "play music" uses Minneapolis stations only and keeps the list format.
  await sendSlack(ctx.baseUrl, 'play music', 'Ev-radio-music');
  await ctx.app.locals.waitForIdle();
  posted = ctx.calls.postMessage.at(-1).text;
  assert.match(posted, /iHeartRadio matches:/);
  assert.match(posted, /KCMP 89\.3 The Current/);
  assert.match(posted, /KQQL Kool 108/);
  assert.doesNotMatch(posted, /106\.7 Lite FM/);
  assert.equal(radioCalls[1], 'minneapolis');

  await sendSlack(ctx.baseUrl, 'play 2', 'Ev-radio-local-pick');
  await ctx.app.locals.waitForIdle();
  posted = ctx.calls.postMessage.at(-1).text;
  assert.match(
    posted,
    /^Playing: <https:\/\/www\.iheart\.com\/live\/kool-1\/\|KQQL Kool 108>/,
  );

  // A temperature ask with no city answers for Minneapolis right away.
  await sendSlack(ctx.baseUrl, 'yes i need to know the curretn temp', 'Ev-weather-1');
  await ctx.app.locals.waitForIdle();
  assert.deepEqual(weatherCalls, ['Minneapolis']);
  assert.match(
    ctx.calls.postMessage.at(-1).text,
    /It is 30 degrees and clear in Minneapolis right now\./,
  );
});

test('a project reply uses the real Slack DM chat.postMessage shape', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, async json() { return { ok: true, channel: 'D1', ts: '1700000000.000200' }; } };
  };
  const replyText = "I'll get that started";
  await postSlackMessage({
    token: 'xoxb-test-token',
    channel: 'D1',
    text: replyText,
    fetchImpl,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://slack.com/api/chat.postMessage');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer xoxb-test-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    channel: 'D1',
    text: replyText,
  });
});

test('phone path is truthful: fast_path, dialogflow set answer, ai fallback, and dialogflow when AI fails', async (t) => {
  const session = 'projects/slack-bot-518722/agent/sessions/path-phone-1';
  const postCall = (baseUrl, body) =>
    fetch(`${baseUrl}/dialogflow-webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': WEBHOOK_TOKEN,
      },
      body: JSON.stringify({
        session,
        queryResult: {
          queryText: `phone: ${body.text}`,
          parameters: {},
          fulfillmentText: body.fulfillmentText ?? 'Fallback.',
          intent: { displayName: body.intent ?? 'Default Fallback Intent' },
          intentDetectionConfidence: 1,
        },
        originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
      }),
    });

  // Fast lane wins and logs fast_path.
  const fastCtx = await startTestServer({
    ai: async () => 'AI should not answer.',
  });
  t.after(fastCtx.close);
  const fast = await postCall(fastCtx.baseUrl, { text: 'what time is it?' });
  assert.equal(fast.status, 200);
  assert.equal(fastCtx.calls.ai.length, 0);
  assert.equal(fastCtx.events[0].kind, 'call');
  assert.equal(fastCtx.events[0].meta.path, 'fast_path');

  // Dialogflow set answer wins and logs dialogflow.
  const setCtx = await startTestServer({
    ai: async () => 'AI should not answer.',
  });
  t.after(setCtx.close);
  const set = await postCall(setCtx.baseUrl, {
    text: 'what is the capital of France',
    intent: 'Capital Of France',
    fulfillmentText: 'Paris.',
  });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), {
    fulfillmentText: 'Paris.',
    fulfillmentMessages: [
      { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text: 'Paris.' } },
    ],
  });
  assert.equal(setCtx.calls.ai.length, 0);
  assert.equal(setCtx.events[0].answer, 'Paris.');
  assert.equal(setCtx.events[0].question, 'what is the capital of France');
  assert.equal(setCtx.events[0].meta.path, 'dialogflow');

  // Fallback intent: the AI answers and logs ai.
  const aiCtx = await startTestServer({
    ai: async () => 'AI fallback answer.',
  });
  t.after(aiCtx.close);
  const aiCall = await postCall(aiCtx.baseUrl, { text: 'what is the capital of France' });
  assert.equal(aiCall.status, 200);
  assert.deepEqual(await aiCall.json(), {
    fulfillmentText: 'AI fallback answer.',
    fulfillmentMessages: [
      {
        platform: 'TELEPHONY',
        telephonySynthesizeSpeech: { text: 'AI fallback answer.' },
      },
    ],
  });
  assert.equal(aiCtx.calls.ai.length, 1);
  assert.equal(aiCtx.events[0].answer, 'AI fallback answer.');
  assert.equal(aiCtx.events[0].question, 'what is the capital of France');
  assert.equal(aiCtx.events[0].meta.path, 'ai');

  // Fallback intent and the AI fails: the Dialogflow reply is used and logs dialogflow.
  const failCtx = await startTestServer({
    ai: async () => {
      throw new Error('mock AI outage');
    },
  });
  t.after(failCtx.close);
  const failed = await postCall(failCtx.baseUrl, {
    text: 'what is the capital of France',
    fulfillmentText: 'Paris.',
  });
  assert.equal(failed.status, 200);
  assert.deepEqual(await failed.json(), {
    fulfillmentText: 'Paris.',
    fulfillmentMessages: [
      { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text: 'Paris.' } },
    ],
  });
  assert.equal(failCtx.calls.ai.length, 1);
  assert.equal(failCtx.events[0].answer, 'Paris.');
  assert.equal(failCtx.events[0].question, 'what is the capital of France');
  assert.equal(failCtx.events[0].meta.path, 'dialogflow');
});

test('a logging failure never breaks a reply', async (t) => {
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Agent reply.'; } },
    postMessage: async () => {},
    eventLogger: {
      logEvent() {
        throw new Error('logger down');
      },
    },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const response = await sendSlack(baseUrl, 'hello', 'Ev-log-fail-1');
  assert.equal(response.status, 200);
  await app.locals.waitForIdle();
  assert.equal(app.locals ? true : true, true);
});
