import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { sanitizeVoiceReply } from '../src/voice-web.js';

const silentLogger = { error() {}, warn() {}, info() {}, log() {} };

async function startTestServer({
  detectIntentDetailed,
  ai,
  backupAi,
  transcribe,
  webhookOptions = {},
} = {}) {
  const calls = { detectIntentDetailed: [], ai: [], backupAi: [], transcribe: [] };
  const dialogflow = {
    async detectIntent() {
      return 'fallback';
    },
    async detectIntentDetailed(input) {
      calls.detectIntentDetailed.push(input);
      return detectIntentDetailed
        ? detectIntentDetailed(input)
        : { reply: 'fallback', isFallback: true };
    },
  };
  const app = createApp({
    signingSecret: 'test-secret',
    dialogflow,
    ai: {
      async generateReply(input) {
        calls.ai.push(input);
        return ai ? ai(input) : 'fallback';
      },
    },
    backupAi: backupAi
      ? {
          async generateReply(input) {
            calls.backupAi.push(input);
            return backupAi(input);
          },
        }
      : undefined,
    transcribe: transcribe
      ? {
          async transcribe(input) {
            calls.transcribe.push(input);
            return transcribe(input);
          },
        }
      : undefined,
    postMessage: async () => {},
    postFile: async () => {},
    logger: silentLogger,
    voiceToken: 'test-voice-token',
    now: () => new Date('2026-12-26T20:05:00Z'),
    ...webhookOptions,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      app.locals.preloadCache?.stop?.();
    });
  return { app, calls, baseUrl, close };
}

async function postAnswer(baseUrl, body, { token = 'test-voice-token' } = {}) {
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

function fastPathOptions() {
  return {
    webhookOptions: {
      weatherLookup: async () => ({
        location: 'Minneapolis',
        temperature: 20,
        condition: 'Light Snow',
      }),
      newsSearch: async () => ({
        headline: 'Snow falls in Minneapolis',
        stories: [
          { title: 'Snow falls in Minneapolis', link: 'https://example.com/snow' },
        ],
      }),
      radioLookup: async () => ([
        { callLetters: 'KCMP', name: 'The Current', city: 'Minneapolis', state: 'MN', frequency: '89.3 FM' },
      ]),
    },
  };
}

test('/voice serves the page with the embedded token and config hides nothing else', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const page = await fetch(`${ctx.baseUrl}/voice`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const html = await page.text();
  assert.match(html, /Talk to Mike's App/);
  assert.match(html, /test-voice-token/);

  const config = await fetch(`${ctx.baseUrl}/voice/config`);
  assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), { token: 'test-voice-token', transcribe: false });
});

test('/voice/answer needs the token and returns a short clean reply', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'That is forgotten.', isFallback: false }),
    ai: async () =>
      'The capital of France is **Paris**. See [details](https://example.com/paris).\n- First point\n- Second point',
  });
  t.after(ctx.close);

  const missing = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' }, { token: null });
  assert.equal(missing.status, 401);
  const wrong = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' }, { token: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);

  const bad = await postAnswer(ctx.baseUrl, { sessionId: '', text: 'hello' });
  assert.equal(bad.status, 400);

  const ok = await postAnswer(ctx.baseUrl, { sessionId: 's1', text: 'hello' });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(
    data.reply,
    'The capital of France is Paris. See details. First point Second point',
  );
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai[0].text, 'hello');
  assert.equal(ctx.calls.ai[0].conversationKey, 'voice-web:s1');
});

test('/voice/answer uses Groq first and remembers the conversation per session', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'fallback', isFallback: true }),
    backupAi: async () => 'Groq says hello.',
    ai: async () => 'Gemini should not answer.',
  });
  t.after(ctx.close);

  const first = await postAnswer(ctx.baseUrl, { sessionId: 'g1', text: 'my name is Sam' });
  assert.deepEqual(await first.json(), { reply: 'Groq says hello.' });
  const second = await postAnswer(ctx.baseUrl, { sessionId: 'g1', text: 'what is my name?' });
  assert.deepEqual(await second.json(), { reply: 'Groq says hello.' });

  assert.equal(ctx.calls.backupAi.length, 2);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  const history = ctx.calls.backupAi[1].history.map((entry) => `${entry.role}:${entry.text}`);
  assert.deepEqual(history, ['user:my name is Sam', 'model:Groq says hello.']);
  assert.equal(ctx.app.locals.voiceMemory.get('voice-web:g1').length, 4);
});

test('/voice/answer uses the phone fast paths for weather, time, news, music, and scores', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'I cannot see a weather feed in this set answer.',
      isFallback: false,
    }),
    ai: async () => 'The model should not answer fast-path questions.',
    ...fastPathOptions(),
  });
  t.after(ctx.close);

  const weather = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'what is the weather' });
  assert.deepEqual(await weather.json(), {
    reply: 'It is 20 degrees and light snow in Minneapolis right now.',
  });

  const time = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'time check' });
  assert.deepEqual(await time.json(), { reply: 'It is 2:05 PM CST in Minneapolis.' });

  const morning = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'is it morning' });
  assert.deepEqual(await morning.json(), { reply: 'No, it is not morning in Minneapolis.' });

  const news = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'what is the news' });
  assert.deepEqual(await news.json(), { reply: 'Headlines: Snow falls in Minneapolis.' });

  const score = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'how are the vikings doing' });
  assert.deepEqual(await score.json(), {
    reply: 'The Vikings last played the Green Bay Packers and won 24 to 17.',
  });

  const music = await postAnswer(ctx.baseUrl, { sessionId: 'f1', text: 'play music' });
  assert.deepEqual(await music.json(), {
    reply: 'I found this station: KCMP, Minneapolis, MN, 89.3 FM.',
  });

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('/voice/answer still sends normal questions to the shared brain after fast paths miss', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Canned Dialogflow line.', isFallback: false }),
    ai: async () => 'The capital is Paris.',
    webhookOptions: {
      weatherLookup: async () => ({ location: 'Minneapolis', temperature: 20, condition: 'Clear' }),
      newsSearch: async () => ({ headline: 'News', stories: [] }),
      radioLookup: async () => ([]),
    },
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, {
    sessionId: 'f2',
    text: 'what is the capital of France?',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reply: 'The capital is Paris.' });
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');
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
  assert.deepEqual(await help.json(), {
    reply: 'I can answer questions, check email, weather, news, and scores.',
  });

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.deepEqual(
    ctx.calls.ai.map((call) => call.text),
    ['delete all emails from cash app', 'what can you do'],
  );
});

test('sanitizeVoiceReply keeps decimals, removes markdown, and caps length', () => {
  assert.equal(
    sanitizeVoiceReply('It is **20 degrees** at 89.3 FM. [Source](https://example.com)'),
    'It is 20 degrees at 89.3 FM. Source',
  );
  assert.equal(sanitizeVoiceReply(''), '');
});

test('/voice/answer cleans spoken replies and keeps the tail of long answers', async (t) => {
  const ctx = await startTestServer({
    ai: async () =>
      'First sentence has **bold** and [a link](https://example.com). ' +
      'Second sentence is here. Third sentence is here. Fourth sentence is here. ' +
      'Fifth sentence is here. Sixth sentence is here. Seventh sentence is here.',
  });
  t.after(ctx.close);

  const response = await postAnswer(ctx.baseUrl, { sessionId: 's2', text: 'explain something' });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(!data.reply.includes('**'));
  assert.ok(!data.reply.includes('https://'));
  assert.ok(data.reply.length <= 420);
});

test('/voice/transcribe posts raw audio to the transcribe service', async (t) => {
  const ctx = await startTestServer({
    transcribe: async ({ audio, mimeType, filename }) => {
      assert.ok(audio.length > 0);
      assert.equal(mimeType, 'audio/webm');
      assert.equal(filename, 'voice.webm');
      return 'hello from audio';
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers: {
      'content-type': 'audio/webm',
      'x-voice-token': 'test-voice-token',
      'x-audio-filename': 'voice.webm',
    },
    body: Buffer.from('fake-audio'),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: 'hello from audio' });
});

test('/voice/transcribe returns 503 when speech-to-text is not configured', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/webm', 'x-voice-token': 'test-voice-token' },
    body: Buffer.from('fake-audio'),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'VOICE_TRANSCRIBE_NOT_CONFIGURED' });
});

test('/voice/transcribe rejects bad tokens, bad types, and empty audio', async (t) => {
  const ctx = await startTestServer({ transcribe: async () => 'ok' });
  t.after(ctx.close);

  const noToken = await fetch(`${ctx.baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/webm' },
    body: Buffer.from('x'),
  });
  assert.equal(noToken.status, 401);

  const badType = await fetch(`${ctx.baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-voice-token': 'test-voice-token' },
    body: 'hello',
  });
  assert.equal(badType.status, 415);

  const empty = await fetch(`${ctx.baseUrl}/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/webm', 'x-voice-token': 'test-voice-token' },
    body: Buffer.alloc(0),
  });
  assert.equal(empty.status, 400);
});
