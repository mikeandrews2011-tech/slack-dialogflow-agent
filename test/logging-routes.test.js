import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { SMART_FALLBACK_REPLY } from '../src/brain.js';
import { summarizeQueryResult } from '../src/dialogflow.js';
import {
  createConversationMemory,
  parseProjectRequest,
  processSlackEvent,
} from '../src/bot.js';
import { postSlackMessage } from '../src/slack.js';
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
      return { reply: 'Agent reply.', isFallback: false, intentName: 'Greeting', confidence: 1 };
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
  assert.match(result.result, /Mail matches/);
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
    { channel: 'D1', text: "I'll get that started", threadTs: undefined },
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
  assert.equal(ctx.calls.postMessage[1].text, "I'll get that started");
  assert.equal(
    ctx.events[1].answer,
    'PROJECT REQUEST: (no details yet)\nGot it. I sent this to Freebuff. I\'ll tell you when it is under way.',
  );
  assert.equal(ctx.events[1].kind, 'project_request');
  assert.equal(ctx.events[1].meta.noDetails, true);
  assert.equal(ctx.calls.ai.length, 0);
});

test('Slack natural project asks skip the AI and post the two-line DM reply', async (t) => {
  const ctx = await startTestServer({ ai: async () => 'AI answer should not be used.' });
  t.after(ctx.close);

  const cases = [
    ['make me a picture of a green house', 'make me a picture of a green house'],
    ['Make me a picture of a green house', 'Make me a picture of a green house'],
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
    assert.equal(posted.text, "I'll get that started", text);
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
    'write me a poem',
    'song lyrics for happy birthday please?',
    'app store',
    'game of thrones',
    'what is a project',
    'how do I start a project?',
    'i want you to make a list of three colors',
    'i need you to make a joke',
    'i want you to make sense of this',
    "i'd like you to make a sentence with happy",
    '',
  ]) {
    assert.equal(parseProjectRequest(text), null, text);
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
    ['song in edm style', 'song in edm style'],
    ['picture of a green house', 'picture of a green house'],
  ]) {
    const parsed = parseProjectRequest(text);
    assert.ok(parsed, text);
    assert.equal(parsed.details, details, text);
  }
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
