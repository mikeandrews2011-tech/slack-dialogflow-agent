import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { HELP_REPLY } from '../src/help.js';
import { MAX_AUDIO_BYTES } from '../src/transcribe.js';
import { WEBHOOK_TIMEOUT_REPLY } from '../src/webhook.js';
import {
  sanitizeVoiceReply,
  VOICE_TRANSCRIBE_FAILED,
  VOICE_TRANSCRIBE_NOT_CONFIGURED,
} from '../src/voice-web.js';

const SIGNING_SECRET = 'test-signing-secret';
const VOICE_TOKEN = 'test-voice-token';
const FALLBACK_REPLY =
  "I'm not sure how to help with that yet. Try saying hello or ask for help.";
const silentLogger = { error() {}, warn() {} };

async function startTestServer({
  voiceToken = VOICE_TOKEN,
  detectIntent,
  detectIntentDetailed,
  ai,
  backupAi,
  synthesizeVoice,
  transcribe,
  webhookOptions,
  postMessage,
  talkLive,
  projectClassifier,
} = {}) {
  const calls = { detectIntent: [], detectIntentDetailed: [], ai: [], backupAi: [], synthesizeVoice: [], transcribe: [], postMessage: [] };

  const dialogflow = {
    async detectIntent(input) {
      calls.detectIntent.push(input);
      return detectIntent ? detectIntent(input) : 'Agent reply.';
    },
  };
  if (detectIntentDetailed) {
    dialogflow.detectIntentDetailed = async (input) => {
      calls.detectIntentDetailed.push(input);
      return detectIntentDetailed(input);
    };
  }
  if (synthesizeVoice) {
    dialogflow.synthesizeVoice = async (text) => {
      calls.synthesizeVoice.push(text);
      return synthesizeVoice(text);
    };
  }

  let aiService;
  if (ai) {
    aiService = {
      async generateReply(input) {
        calls.ai.push(input);
        return ai(input);
      },
    };
  }

  let backupAiService;
  if (backupAi) {
    backupAiService = {
      async generateReply(input) {
        calls.backupAi.push(input);
        return backupAi(input);
      },
    };
  }

  let transcribeService;
  if (transcribe) {
    transcribeService = {
      async transcribe(input) {
        calls.transcribe.push(input);
        return transcribe(input);
      },
    };
  }

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    ai: aiService,
    backupAi: backupAiService,
    transcribe: transcribeService,
    postMessage: async (message) => {
      calls.postMessage.push(message);
      if (postMessage) {
        return postMessage(message);
      }
    },
    voiceToken,
    webhookOptions,
    talkLive: talkLive ?? null,
    ...(projectClassifier ? { projectClassifier } : {}),
    logger: silentLogger,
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

function postAnswer(baseUrl, body, { token = VOICE_TOKEN } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) {
    headers['x-voice-token'] = token;
  }
  return fetch(`${baseUrl}/voice/answer`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function postAudio(baseUrl, audio, { token = VOICE_TOKEN, contentType = 'audio/webm' } = {}) {
  const headers = { 'content-type': contentType };
  if (token !== null) {
    headers['x-voice-token'] = token;
  }
  return fetch(`${baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers,
    body: audio,
  });
}

test('/voice page is gone and the widget config still works', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/voice`);
  assert.equal(response.status, 410);
  assert.match(response.headers.get('content-type') ?? '', /text\/plain/);
  const body = await response.text();
  assert.match(body, /Use the Talk live button in Slack\./);
  assert.doesNotMatch(body, /id="micBtn"/);
  assert.doesNotMatch(body, /MediaRecorder/);

  const config = await fetch(`${ctx.baseUrl}/voice/config`);
  assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), { token: VOICE_TOKEN });
});

test('/voice/answer needs the token and returns a short clean reply', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply:
        'The capital of France is **Paris**. See [details](https://example.com/paris).\n- First point\n- Second point',
      isFallback: false,
      confidence: 1,
    }),
    ai: async () => 'AI answer should not be used.',
  });
  t.after(ctx.close);

  const missing = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' }, { token: null });
  assert.equal(missing.status, 401);
  const wrong = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' }, { token: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);

  const bad = await postAnswer(ctx.baseUrl, { sessionId: '', text: 'hello' });
  assert.equal(bad.status, 400);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);

  const ok = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(
    data.reply,
    'The capital of France is Paris. See details. First point Second point',
  );
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'hello');
  assert.equal(ctx.calls.detectIntentDetailed[0].sessionId, 'voice-web-s1');
  assert.equal(ctx.calls.ai.length, 0);
});

test('/voice/answer sends project requests through the Slack DM relay', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => 'AI answer.',
    backupAi: async () => 'Groq answer should not be used.',
    talkLive: { baseUrl: 'https://example.com', ownerSlackUserId: 'UCPJ17CKW' },
  });
  t.after(ctx.close);

  const ok = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-1',
    text: 'start a project build a weather page',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    reply: "I'll get that started",
  });
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'UCPJ17CKW',
      text: "PROJECT REQUEST: build a weather page\nGot it. I sent this to Freebuff. I'll tell you when it is under way.",
      threadTs: undefined,
    },
  ]);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntent.length, 0);

  // A plain question still takes the normal voice answer path.
  const plain = await postAnswer(ctx.baseUrl, { sessionId: 'proj-1', text: 'what is Docker?' });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).reply, 'AI answer.');
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'what is Docker?');
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.postMessage.length, 2);
  assert.deepEqual(ctx.calls.postMessage[1], {
    channel: 'UCPJ17CKW',
    text: 'Voice: what is Docker?\nBot: AI answer.',
  });
});

test('/voice/answer accepts project request openers like "starting a project"', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Okay, I will start over from the beginning.',
      isFallback: false,
      intentName: 'Chat Yes No - Start Again',
      confidence: 0.99,
    }),
    ai: async () => 'AI answer should not be used.',
    backupAi: async () => 'Groq answer should not be used.',
    talkLive: { baseUrl: 'https://example.com', ownerSlackUserId: 'UCPJ17CKW' },
  });
  t.after(ctx.close);

  const sent = { reply: "I'll get that started" };
  const first = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-open-1',
    text: 'starting a project with free balls.',
  });
  assert.equal(first.status, 200);
  const relay = (details) =>
    `PROJECT REQUEST: ${details || '(no details yet)'}\nGot it. I sent this to Freebuff. I'll tell you when it is under way.`;
  assert.deepEqual(await first.json(), sent);
  assert.equal(ctx.calls.postMessage[0].text, relay('with free balls.'));

  const second = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-open-1',
    text: 'can you start a project?',
  });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), sent);
  assert.equal(ctx.calls.postMessage[1].text, relay(''));

  const third = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-open-1',
    text: 'i need you to make me a picture of a squeeze toy but interactable',
  });
  assert.equal(third.status, 200);
  assert.deepEqual(await third.json(), sent);
  assert.equal(
    ctx.calls.postMessage[2].text,
    relay('i need you to make me a picture of a squeeze toy but interactable'),
  );

  const fourth = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-open-1',
    text: 'i want you to make me a picture of a cat',
  });
  assert.equal(fourth.status, 200);
  assert.deepEqual(await fourth.json(), sent);
  assert.equal(
    ctx.calls.postMessage[3].text,
    relay('i want you to make me a picture of a cat'),
  );
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('/voice/answer uses the short project classifier for unclear wording', async (t) => {
  const classified = [];
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    backupAi: async () => 'AI answer should not be used for the relay.',
    talkLive: { baseUrl: 'https://example.com', ownerSlackUserId: 'UCPJ17CKW' },
    projectClassifier: async (text) => {
      classified.push(text);
      return text.includes('wall');
    },
  });
  t.after(ctx.close);

  const yes = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-cls-1',
    text: 'i need something for my wall',
  });
  assert.equal(yes.status, 200);
  assert.deepEqual(await yes.json(), { reply: "I'll get that started" });
  assert.match(
    ctx.calls.postMessage[0].text,
    /^PROJECT REQUEST: i need something for my wall\n/,
  );
  assert.deepEqual(classified, ['i need something for my wall']);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);

  const no = await postAnswer(ctx.baseUrl, {
    sessionId: 'proj-cls-1',
    text: 'i need something for my desk',
  });
  assert.equal(no.status, 200);
  assert.deepEqual(await no.json(), { reply: 'AI answer should not be used for the relay.' });
  assert.deepEqual(classified, [
    'i need something for my wall',
    'i need something for my desk',
  ]);
});

test('/voice/answer mirrors each voice turn to the DM and guards rapid repeats', async (t) => {
  let now = 1000;
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async ({ text }) => `Answer to ${text}`,
    backupAi: async () => 'Groq answer should not be used.',
    talkLive: { baseUrl: 'https://example.com', ownerSlackUserId: 'UCPJ17CKW' },
    webhookOptions: { logNow: () => now },
  });
  t.after(ctx.close);

  const first = await postAnswer(ctx.baseUrl, { sessionId: 'log-1', text: 'what is Docker?' });
  assert.equal(first.status, 200);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'UCPJ17CKW', text: 'Voice: what is Docker?\nBot: Answer to what is Docker?' },
  ]);

  // A normal next turn a few seconds later is logged too.
  now += 3000;
  await postAnswer(ctx.baseUrl, { sessionId: 'log-1', text: 'what is a container?' });
  assert.equal(ctx.calls.postMessage.length, 2);
  assert.equal(ctx.calls.postMessage[1].text, 'Voice: what is a container?\nBot: Answer to what is a container?');

  // A rapid repeat or a quick burst is dropped from the DM, not the reply.
  now += 200;
  const burst = await postAnswer(ctx.baseUrl, { sessionId: 'log-1', text: 'what is a layer?' });
  assert.equal(burst.status, 200);
  assert.equal(ctx.calls.postMessage.length, 2);

  now += 2000;
  await postAnswer(ctx.baseUrl, { sessionId: 'log-1', text: 'what is a container?' });
  assert.equal(ctx.calls.postMessage.length, 2);

  // After the duplicate window, the same question logs again.
  now += 11000;
  await postAnswer(ctx.baseUrl, { sessionId: 'log-1', text: 'what is a container?' });
  assert.equal(ctx.calls.postMessage.length, 3);
});

test('/voice/answer keeps the spoken reply when the Slack DM log fails', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
    backupAi: async () => 'Still spoken.',
    postMessage: async () => { throw new Error('Slack down'); },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, { sessionId: 'log-fail', text: 'what is Docker?' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'Still spoken.' });
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 1);
  assert.equal(ctx.calls.postMessage.length, 1);
});

test('/voice/answer says plainly when the Slack project relay fails', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI answer should not be used.',
    postMessage: async () => { throw new Error('Slack down'); },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, { sessionId: 'proj-2', text: 'start a project' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reply: 'Sorry, I could not start that right now. Please try again.',
  });
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    "PROJECT REQUEST: (no details yet)\nGot it. I sent this to Freebuff. I'll tell you when it is under way.",
  );
  assert.equal(ctx.calls.ai.length, 0);
});

test('/voice/answer never returns a weak Dialogflow set answer when the AI fails', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Okay, I will use yesterday for the plan.',
      isFallback: false,
      intentName: 'Chat Time Yesterday - How About',
      confidence: 0.8179779,
    }),
    backupAi: async () => {
      throw new Error('mock Groq outage');
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'weak-voice-1',
    text: 'how about tech',
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.reply, 'Sorry, I could not answer that right now. Please try again.');
  assert.notEqual(data.reply, 'Okay, I will use yesterday for the plan.');
});

test('/voice/answer uses Gemini first like Slack plain messages and keeps memory', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async ({ text }) => `Gemini answer to: ${text}`,
    backupAi: async ({ text }) => `Groq answer to: ${text}`,
  });
  t.after(ctx.close);

  const first = await postAnswer(ctx.baseUrl, { sessionId: 'mem-1', text: 'what is Docker?' });
  assert.deepEqual(await first.json(), { reply: 'Gemini answer to: what is Docker?' });
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'what is Docker?');
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].conversationKey, 'voice-web:mem-1');
  assert.equal(ctx.calls.backupAi.length, 0);

  const second = await postAnswer(ctx.baseUrl, { sessionId: 'mem-1', text: 'give an example' });
  assert.equal(second.status, 200);
  assert.equal(ctx.calls.ai.length, 2);
  assert.deepEqual(ctx.calls.ai[1].history, [
    { role: 'user', text: 'what is Docker?' },
    { role: 'model', text: 'Gemini answer to: what is Docker?' },
  ]);
  assert.equal(ctx.calls.backupAi.length, 0);

  // Another session starts with empty history.
  const other = await postAnswer(ctx.baseUrl, { sessionId: 'mem-2', text: 'hello' });
  assert.equal(other.status, 200);
  assert.deepEqual(ctx.calls.ai[2].history, []);
  assert.equal(ctx.calls.detectIntentDetailed.length, 3);
});

test('/voice/answer uses the phone fast paths for weather, time, news, music, and scores', async (t) => {
  const order = [];
  const fetchedWeather = [];
  const fetchedNews = [];
  const radioCalls = [];
  const canned = 'I cannot see a weather feed in this set answer.';
  const cache = {
    async getWeather(city) {
      order.push('fast');
      fetchedWeather.push(city);
      return { temperature: 20, phrase: 'light snow', place: 'Minneapolis' };
    },
    async getNews(query) {
      fetchedNews.push(query);
      return [{ title: 'Snow falls in Minneapolis', source: '', published: '' }];
    },
    readSports() {
      return {
        fresh: true,
        ageMs: 1000,
        items: [
          {
            key: 'vikings',
            team: 'Vikings',
            summary: 'The Vikings last played the Green Bay Packers and won 24 to 17.',
          },
        ],
      };
    },
  };
  const ctx = await startTestServer({
    detectIntentDetailed: async ({ text }) => {
      order.push(`dialogflow:${text}`);
      return { reply: canned, isFallback: false, confidence: 1 };
    },
    webhookOptions: {
      cache,
      now: () => new Date('2026-12-26T20:05:00Z'),
      radioLookup: async (query) => {
        radioCalls.push(query);
        return [{ name: 'KCMP', detail: 'Minneapolis, MN · 89.3 FM', url: 'https://www.iheart.com/live/kcmp/' }];
      },
    },
  });
  t.after(ctx.close);

  const weather = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: 'what is the weather?' });
  assert.equal(weather.status, 200);
  assert.deepEqual(await weather.json(), {
    reply: 'It is 20 degrees and light snow in Minneapolis right now.',
  });
  assert.deepEqual(fetchedWeather, ['Minneapolis']);
  // Dialogflow is asked first, then the fast path wins over its stale line.
  assert.deepEqual(order, ['dialogflow:what is the weather?', 'fast']);

  const time = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: 'time check' });
  assert.deepEqual(await time.json(), { reply: 'It is 2:05 PM CST in Minneapolis.' });

  const morning = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: 'is it morning' });
  assert.deepEqual(await morning.json(), { reply: 'No, it is not morning in Minneapolis.' });

  const news = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: "what's the news?" });
  assert.deepEqual(await news.json(), { reply: 'Headlines: Snow falls in Minneapolis.' });
  assert.deepEqual(fetchedNews, ['current news']);

  const score = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: 'how are the vikings doing' });
  assert.deepEqual(await score.json(), {
    reply: 'The Vikings last played the Green Bay Packers and won 24 to 17.',
  });

  const music = await postAnswer(ctx.baseUrl, { sessionId: 'fast-1', text: 'play music' });
  assert.deepEqual(await music.json(), {
    reply: 'I found this station: KCMP, Minneapolis, MN, 89.3 FM.',
  });
  assert.equal(radioCalls[0], 'minneapolis');

  // Dialogflow was asked first for each turn, but none returned its canned line.
  assert.equal(ctx.calls.detectIntentDetailed.length, 6);
  assert.equal(ctx.calls.ai.length, 0);
});

test('/voice/answer uses ESPN for next-game and recent words for team', async (t) => {
  const NEXT_VIKINGS =
    'The Vikings next play the New York Jets on Sunday, January 3 at 12:00 PM.';
  const nextCalls = [];
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    backupAi: async () => 'AI should not answer.',
    webhookOptions: {
      nextGameLookup: async (team) => {
        nextCalls.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  const first = await postAnswer(ctx.baseUrl, {
    sessionId: 'sports-1',
    text: 'can you tell me next time the vikings play',
  });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { reply: NEXT_VIKINGS });

  const second = await postAnswer(ctx.baseUrl, {
    sessionId: 'sports-1',
    text: 'when is there next game',
  });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { reply: NEXT_VIKINGS });
  assert.deepEqual(nextCalls, ['vikings']);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('/voice/answer still sends normal questions to the shared brain after fast paths miss', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => 'The capital is Paris.',
    webhookOptions: {
      now: () => new Date('2026-12-26T20:05:00Z'),
      cache: {
        async getWeather() {
          throw new Error('weather should not be called');
        },
        async getNews() {
          throw new Error('news should not be called');
        },
        readSports() {
          return { fresh: false, ageMs: null, items: [] };
        },
      },
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'normal-1',
    text: 'what is the capital of France?',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'The capital is Paris.' });
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed[0].text, 'what is the capital of France?');
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');
});

test('/voice/answer asks Dialogflow first and uses its answer', async (t) => {
  const order = [];
  const ctx = await startTestServer({
    detectIntentDetailed: async ({ text, sessionId }) => {
      order.push(`dialogflow:${text}:${sessionId}`);
      return {
        reply: 'Hello from Dialogflow.',
        isFallback: false,
        intentName: 'Greeting',
        confidence: 1,
      };
    },
    backupAi: async () => {
      order.push('groq');
      return 'Groq answer.';
    },
    ai: async () => {
      order.push('gemini');
      return 'Gemini answer.';
    },
    webhookOptions: { now: () => new Date('2026-12-26T20:05:00Z') },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, { sessionId: 'df-first-1', text: 'hello' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'Hello from Dialogflow.' });
  assert.deepEqual(order, ['dialogflow:hello:voice-web-df-first-1']);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'Voice: hello\nBot: Hello from Dialogflow.',
  );
});

test('/voice/answer ignores a weak Dialogflow match and lets the AI answer', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Have a good one!',
      isFallback: false,
      intentName: 'Chat Goodnight',
      confidence: 0.79,
    }),
    backupAi: async () => 'Groq answer.',
    ai: async () => 'Gemini answer.',
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'weak-1',
    text: "I'm going to have a Saturday night party tree.",
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.reply, 'Gemini answer.');
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('/voice/answer uses Dialogflow set answers at 0.9 confidence or higher', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Hello from Dialogflow.',
      isFallback: false,
      intentName: 'Greeting',
      confidence: 0.9,
    }),
    ai: async () => 'AI should not be used.',
    backupAi: async () => 'Groq should not be used.',
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, { sessionId: 'strong-1', text: 'hello' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'Hello from Dialogflow.' });
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('/voice/answer sends "Viking score" to the scores fast path', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Thanks for the correction. I will use the wild from now on.',
      isFallback: false,
      intentName: 'Chat Team Wild - Correction',
      confidence: 0.659,
    }),
    ai: async () => 'AI should not be used.',
    webhookOptions: {
      cache: {
        readSports() {
          return {
            fresh: true,
            ageMs: 1000,
            items: [
              {
                key: 'vikings',
                team: 'Vikings',
                summary: 'The Vikings last played the Green Bay Packers and won 24 to 17.',
              },
            ],
          };
        },
      },
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'viking-1',
    text: 'Can you tell me the Viking score?',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reply: 'The Vikings last played the Green Bay Packers and won 24 to 17.',
  });
  assert.equal(ctx.calls.ai.length, 0);
});

test('/voice/answer never returns a Dialogflow set answer for email requests or help', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: "That's forgotten.", isFallback: false }),
    ai: async ({ text }) =>
      text.includes('emails')
        ? 'Draft delete: 201 emails from Cash App are ready to move to Trash.'
        : 'I can answer questions, check email, weather, news, and scores.',
  });
  t.after(ctx.close);

  const emails = await postAnswer(ctx.baseUrl, {
    sessionId: 'smart-1',
    text: 'delete all emails from cash app',
  });
  assert.equal(emails.status, 200);
  assert.deepEqual(await emails.json(), {
    reply: 'Draft delete: 201 emails from Cash App are ready to move to Trash.',
  });

  const help = await postAnswer(ctx.baseUrl, {
    sessionId: 'smart-1',
    text: 'what can you do',
  });
  assert.equal(help.status, 200);
  const helpReply = (await help.json()).reply;
  assert.equal(helpReply, sanitizeVoiceReply(HELP_REPLY));
  assert.match(helpReply, /^Here is what I can do\./);
  assert.notEqual(helpReply, "That's forgotten.");

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.deepEqual(
    ctx.calls.ai.map((call) => call.text),
    ['delete all emails from cash app'],
  );
});

test('/voice/answer keeps answers inside the webhook deadline', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: () => new Promise(() => {}),
    ai: () => new Promise(() => {}),
    webhookOptions: { deadlineMs: 80 },
  });
  t.after(ctx.close);

  const startedAt = Date.now();
  const response = await postAnswer(ctx.baseUrl, { sessionId: 'slow-1', text: 'hello' });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: WEBHOOK_TIMEOUT_REPLY });
  assert.ok(elapsedMs < 1500, `answer took ${elapsedMs} ms`);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(ctx.calls.postMessage[0].text, `Voice: hello\nBot: ${WEBHOOK_TIMEOUT_REPLY}`);
});

test('/voice/answer includes agent-voice audio when synthesis works', async (t) => {
  const audio = Buffer.from('ID3fake-agent-voice');
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => 'Hello from the agent voice test.',
    synthesizeVoice: async () => ({
      audio,
      mimeType: 'audio/mpeg',
      filename: 'reply.mp3',
    }),
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'voice-audio-1',
    text: 'say something nice',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reply: 'Hello from the agent voice test.',
    audioBase64: audio.toString('base64'),
    audioMime: 'audio/mpeg',
  });
  assert.deepEqual(ctx.calls.synthesizeVoice, ['Hello from the agent voice test.']);
});

test('/voice/answer includes agent-voice audio for fast-path replies too', async (t) => {
  const audio = Buffer.from('ID3weather-voice');
  const ctx = await startTestServer({
    synthesizeVoice: async () => ({ audio, mimeType: 'audio/mpeg', filename: 'reply.mp3' }),
    webhookOptions: {
      cache: {
        async getWeather() {
          return { temperature: 20, phrase: 'light snow', place: 'Minneapolis' };
        },
        async getNews() {
          return [{ title: 'News', source: '', published: '' }];
        },
        readSports() {
          return { fresh: true, ageMs: 1000, items: [] };
        },
      },
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'voice-audio-2',
    text: 'what is the weather?',
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.reply, 'It is 20 degrees and light snow in Minneapolis right now.');
  assert.equal(data.audioBase64, audio.toString('base64'));
  assert.equal(data.audioMime, 'audio/mpeg');
});

test('/voice/answer omits audio when agent voice synthesis fails', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => 'No audio for this one.',
    synthesizeVoice: async () => {
      throw new Error('mock voice outage');
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'voice-audio-3',
    text: 'hello there',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'No audio for this one.' });
  assert.equal(ctx.calls.synthesizeVoice.length, 1);

  const nullSynth = await startTestServer({
    detectIntentDetailed: async () => ({ reply: FALLBACK_REPLY, isFallback: true }),
    ai: async () => 'Null audio.',
    synthesizeVoice: async () => null,
  });
  t.after(nullSynth.close);
  const second = await postAnswer(nullSynth.baseUrl, {
    sessionId: 'voice-audio-4',
    text: 'hello again',
  });
  assert.deepEqual(await second.json(), { reply: 'Null audio.' });
});

test('sanitizeVoiceReply removes markdown and keeps a few short sentences', () => {
  assert.equal(
    sanitizeVoiceReply('1. **One.**\n2. __Two.__\n3. `Three`.\n4. Four.\n5. Five.'),
    'One. Two. Three. Four.',
  );
  assert.equal(
    sanitizeVoiceReply('Open https://example.com/very/long/link and read more.'),
    'Open and read more.',
  );
  assert.equal(sanitizeVoiceReply('   '), '');
  const long = sanitizeVoiceReply('This is a long sentence that goes on and on. '.repeat(30));
  assert.ok(long.length <= 600);
});

test('/voice/transcribe returns text for raw and multipart audio, with token checks', async (t) => {
  const ctx = await startTestServer({
    transcribe: async () => 'what time is it?',
  });
  t.after(ctx.close);

  const noToken = await postAudio(ctx.baseUrl, Buffer.from('fake-audio'), { token: null });
  assert.equal(noToken.status, 401);
  const wrongToken = await postAudio(ctx.baseUrl, Buffer.from('fake-audio'), { token: 'bad' });
  assert.equal(wrongToken.status, 401);
  assert.equal(ctx.calls.transcribe.length, 0);

  const raw = await postAudio(ctx.baseUrl, Buffer.from('fake-audio'), {
    contentType: 'audio/webm;codecs=opus',
  });
  assert.equal(raw.status, 200);
  assert.deepEqual(await raw.json(), { text: 'what time is it?' });
  assert.equal(ctx.calls.transcribe.length, 1);
  assert.equal(ctx.calls.transcribe[0].audio.toString(), 'fake-audio');
  assert.equal(ctx.calls.transcribe[0].mimeType, 'audio/webm');
  assert.equal(ctx.calls.transcribe[0].filename, 'voice.webm');

  const boundary = '----testboundary';
  const multipartBody = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.webm"\r\nContent-Type: audio/webm\r\n\r\n`,
    ),
    Buffer.from('more-audio'),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const multipart = await postAudio(ctx.baseUrl, multipartBody, {
    contentType: `multipart/form-data; boundary=${boundary}`,
  });
  assert.equal(multipart.status, 200);
  assert.deepEqual(await multipart.json(), { text: 'what time is it?' });
  assert.equal(ctx.calls.transcribe[1].audio.toString(), 'more-audio');
  assert.equal(ctx.calls.transcribe[1].mimeType, 'audio/webm');

  const notAudio = await postAudio(ctx.baseUrl, Buffer.from('hi'), {
    contentType: 'text/plain',
  });
  assert.equal(notAudio.status, 415);
});

test('/voice/transcribe handles missing Groq, errors, empty text, and large audio', async (t) => {
  const noService = await startTestServer();
  t.after(noService.close);
  const missing = await postAudio(noService.baseUrl, Buffer.from('fake-audio'));
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { error: VOICE_TRANSCRIBE_NOT_CONFIGURED });

  const failing = await startTestServer({
    transcribe: async () => {
      throw new Error('mock Groq outage');
    },
  });
  t.after(failing.close);
  const failed = await postAudio(failing.baseUrl, Buffer.from('fake-audio'));
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: VOICE_TRANSCRIBE_FAILED });

  const empty = await startTestServer({ transcribe: async () => '   ' });
  t.after(empty.close);
  const emptyResponse = await postAudio(empty.baseUrl, Buffer.from('fake-audio'));
  assert.equal(emptyResponse.status, 422);

  const big = await startTestServer({ transcribe: async () => 'should not run' });
  t.after(big.close);
  const tooBig = await postAudio(big.baseUrl, Buffer.alloc(MAX_AUDIO_BYTES + 1));
  assert.equal(tooBig.status, 413);
  assert.equal(big.calls.transcribe.length, 0);
});
