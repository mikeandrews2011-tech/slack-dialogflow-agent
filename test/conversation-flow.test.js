import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createConversationMemory, processSlackEvent } from '../src/bot.js';
import {
  cleanFlowReply,
  isRetryRequest,
  isSmallTalkIntent,
  MAX_MEMORY_MESSAGES,
  shouldPreferAiOverDialogflow,
} from '../src/conversation-flow.js';
import { GEMINI_SYSTEM_PROMPT, createGeminiService } from '../src/gemini.js';
import { createGroqService } from '../src/groq.js';
import { TELEPHONY_SOURCE } from '../src/webhook.js';

const SIGNING_SECRET = 'test-signing-secret';
const WEBHOOK_TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };

async function startTestServer({ ai, backupAi } = {}) {
  const events = [];
  const calls = { ai: [], backupAi: [], postMessage: [] };
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: {
      async detectIntent() {
        return 'Agent reply.';
      },
      async detectIntentDetailed() {
        return { reply: 'Fallback.', isFallback: true, intentName: 'Default Fallback Intent', confidence: 0.5 };
      },
    },
    dialogflowWebhookToken: WEBHOOK_TOKEN,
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
    webhookOptions: {
      weatherLookup: async () => {
        throw new Error('weather is offline in this test');
      },
      now: () => new Date('2026-12-26T20:05:00Z'),
    },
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

async function sendSlack(baseUrl, text, eventId = `Ev-${Math.random().toString(36).slice(2)}`) {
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

function phoneBody({
  session = 'projects/slack-bot-518722/agent/sessions/flow-call',
  text = 'hello',
  intent = 'Default Fallback Intent',
  fulfillmentText = 'Fallback.',
  confidence = 1,
} = {}) {
  return {
    session,
    queryResult: {
      queryText: `phone: ${text}`,
      parameters: {},
      fulfillmentText,
      intent: { displayName: intent },
      intentDetectionConfidence: confidence,
    },
    originalDetectIntentRequest: { source: TELEPHONY_SOURCE },
  };
}

async function postPhone(baseUrl, body) {
  return fetch(`${baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify(body),
  });
}

test('Slack follow-up uses the recent turn in order and strips repeated greetings', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) =>
      text === 'and tomorrow?'
        ? 'Hello! How can I help you today? Tomorrow it will be 4:05 PM.'
        : `Answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'what time is it?', 'Ev-flow-1');
  await ctx.app.locals.waitForIdle();
  assert.match(ctx.calls.postMessage[0].text, /2:05 PM/);

  await sendSlack(ctx.baseUrl, 'and tomorrow?', 'Ev-flow-2');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'and tomorrow?');
  assert.deepEqual(ctx.calls.ai[0].history, [
    { role: 'user', text: 'what time is it?' },
    { role: 'model', text: ctx.calls.postMessage[0].text },
  ]);
  const reply = ctx.calls.postMessage[1].text;
  assert.equal(/You said:|Hello!|How can I help/i.test(reply), false, reply);
  assert.match(reply, /Tomorrow it will be 4:05 PM\./);
});

test('greeting is kept on turn one and removed mid-conversation', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Hello! How can I help you?',
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'hi there', 'Ev-greet-1');
  await ctx.app.locals.waitForIdle();
  assert.match(ctx.calls.postMessage[0].text, /Hello! How can I help you\?/);

  await sendSlack(ctx.baseUrl, 'thanks', 'Ev-greet-2');
  await ctx.app.locals.waitForIdle();
  const second = ctx.calls.postMessage[1].text;
  assert.equal(/Hello!|How can I help/i.test(second), false, second);
  assert.match(second, /Go ahead\./);
});

test('Dialogflow small-talk and weak matches mid-conversation go to the AI with history', async (t) => {
  const ctx = await startTestServer({
    ai: async ({ text }) =>
      text === 'what is the capital of France?' ? 'Paris.' : 'It is in Europe.',
  });
  t.after(ctx.close);
  const session = 'projects/slack-bot-518722/agent/sessions/flow-call-2';

  const first = await postPhone(
    ctx.baseUrl,
    phoneBody({ session, text: 'what is the capital of France?', fulfillmentText: 'Fallback.' }),
  );
  assert.equal(first.status, 200);
  assert.equal((await first.json()).fulfillmentText, 'Paris.');
  assert.equal(ctx.calls.ai.length, 1);
  // The phone gateway prefix is not part of the message or the history.
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');

  // A strong canned small-talk answer does not interrupt the conversation.
  const smallTalk = await postPhone(
    ctx.baseUrl,
    phoneBody({
      session,
      text: 'tell me more',
      intent: 'Greeting',
      fulfillmentText: 'Hello! How can I help you?',
      confidence: 1,
    }),
  );
  assert.equal(smallTalk.status, 200);
  assert.equal((await smallTalk.json()).fulfillmentText, 'It is in Europe.');
  assert.equal(ctx.calls.ai.length, 2);
  assert.equal(ctx.calls.ai[1].text, 'tell me more');
  assert.deepEqual(ctx.calls.ai[1].history, [
    { role: 'user', text: 'what is the capital of France?' },
    { role: 'model', text: 'Paris.' },
  ]);

  // A low-confidence set answer also lets the AI answer.
  const weak = await postPhone(
    ctx.baseUrl,
    phoneBody({
      session,
      text: 'and the language?',
      intent: 'Chat Language',
      fulfillmentText: 'French.',
      confidence: 0.7,
    }),
  );
  assert.equal((await weak.json()).fulfillmentText, 'It is in Europe.');
  assert.equal(ctx.calls.ai.length, 3);
});

test('first-turn Dialogflow set answers still win on the phone', async () => {
  const ctx = await startTestServer({ ai: async () => 'AI should not answer.' });
  try {
    const response = await postPhone(
      ctx.baseUrl,
      phoneBody({
        session: 'projects/slack-bot-518722/agent/sessions/flow-call-3',
        text: 'hello',
        intent: 'Greeting',
        fulfillmentText: 'Hello from Dialogflow.',
        confidence: 1,
      }),
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fulfillmentText, 'Hello from Dialogflow.');
    assert.equal(ctx.calls.ai.length, 0);
  } finally {
    await ctx.close();
  }
});

test('cleanFlowReply and small-talk helpers', () => {
  assert.equal(cleanFlowReply('Hello! How can I help?', { hasHistory: false }), 'Hello! How can I help?');
  assert.equal(cleanFlowReply('Hello! How can I help?', { hasHistory: true }), 'Go ahead.');
  assert.equal(
    cleanFlowReply('Hi there! The Vikings won. The Vikings won.', { hasHistory: true }),
    'The Vikings won.',
  );
  assert.equal(
    cleanFlowReply('Sure! The Vikings won. Let me know if you need anything else!', { hasHistory: true }),
    'The Vikings won.',
  );
  assert.equal(
    cleanFlowReply('The score is 24 to 17. Is there anything else I can help with?', { hasHistory: false }),
    'The score is 24 to 17.',
  );
  assert.equal(
    cleanFlowReply('Hello! The Vikings won.', { hasHistory: true }),
    'The Vikings won.',
  );
  assert.equal(isSmallTalkIntent({ intentName: 'Greeting' }), true);
  assert.equal(isSmallTalkIntent({ intentName: 'Chat Thanks' }), true);
  assert.equal(isSmallTalkIntent({ intentName: 'Hours' }), false);
  assert.equal(
    shouldPreferAiOverDialogflow({ reply: 'Paris.', confidence: 1, intentName: 'Capital' }, { hasHistory: false }),
    false,
  );
  assert.equal(
    shouldPreferAiOverDialogflow({ reply: 'Paris.', confidence: 0.8, intentName: 'Capital' }, { hasHistory: true }),
    true,
  );
  assert.equal(
    shouldPreferAiOverDialogflow({ reply: 'Hello!', confidence: 1, intentName: 'Greeting' }, { hasHistory: true }),
    true,
  );
});

test('memory keeps eight turns and Gemini and Groq get them oldest first', async () => {
  const memory = createConversationMemory();
  for (let turn = 1; turn <= 10; turn += 1) {
    memory.add('key', 'user', `question ${turn}`);
    memory.add('key', 'model', `answer ${turn}`);
  }
  const history = memory.get('key');
  assert.equal(history.length, MAX_MEMORY_MESSAGES);
  assert.deepEqual(history[0], { role: 'user', text: 'question 3' });
  assert.deepEqual(history.at(-1), { role: 'model', text: 'answer 10' });

  const geminiBodies = [];
  const gemini = createGeminiService({
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      geminiBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini.' }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await gemini.generateReply({ text: 'and tomorrow?', history: history.slice(-4) });
  assert.deepEqual(
    geminiBodies[0].contents.map((entry) => entry.role),
    ['user', 'model', 'user', 'model', 'user'],
  );
  assert.equal(geminiBodies[0].contents.at(-1).parts[0].text, 'and tomorrow?');
  assert.match(geminiBodies[0].systemInstruction.parts[0].text, /do not greet the user again/i);
  assert.match(geminiBodies[0].systemInstruction.parts[0].text, /Short follow-ups like/);

  const groqBodies = [];
  const groq = createGroqService({
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      groqBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Groq.' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await groq.generateReply({ text: 'and tomorrow?', history: history.slice(-4) });
  assert.deepEqual(
    groqBodies[0].messages.map((entry) => entry.role),
    ['system', 'user', 'assistant', 'user', 'assistant', 'user'],
  );
  assert.equal(groqBodies[0].messages.at(-1).content, 'and tomorrow?');
  assert.match(groqBodies[0].messages[0].content, /do not greet the user again/i);
  assert.match(GEMINI_SYSTEM_PROMPT, /Do not repeat the same point or sentence twice/);
});

test('retry requests are detected and normal questions are not', () => {
  for (const text of [
    'try harder',
    'Try again!',
    'please try harder',
    'yes try harder',
    'no that was wrong',
    'search again',
    'look again',
  ]) {
    assert.equal(isRetryRequest(text), true, text);
  }
  for (const text of [
    'search the web for news',
    'try harder to be nice',
    'what is the weather',
    'no',
    'no thanks',
    '',
  ]) {
    assert.equal(isRetryRequest(text), false, text);
  }
});

test('channel mentions and a new Slack DM still do not share memory', async () => {
  const seen = [];
  const memory = createConversationMemory();
  const shared = {
    dialogflow: { async detectIntent() { return 'Agent.'; } },
    ai: {
      async generateReply(input) {
        seen.push(input);
        return 'AI.';
      },
    },
    memory,
    postMessage: async () => {},
    eventLogger: { logEvent() {} },
    logger: silentLogger,
  };
  const mention = (channel, text) => ({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-${Math.random().toString(36).slice(2)}`,
    event: {
      type: 'message',
      channel_type: 'im',
      channel,
      user: 'U1',
      text,
      ts: '1700000000.000100',
    },
  });
  await processSlackEvent(mention('D1', 'remember this'), shared);
  await processSlackEvent(mention('D2', 'new chat'), shared);
  assert.equal(seen[0].history.length, 0);
  assert.equal(seen[1].history.length, 0);
  await processSlackEvent(mention('D1', 'what did I say'), shared);
  assert.deepEqual(seen[2].history, [
    { role: 'user', text: 'remember this' },
    { role: 'model', text: 'AI.' },
  ]);
});
