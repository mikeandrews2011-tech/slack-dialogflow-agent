import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createPreloadCache } from '../src/cache.js';
import {
  createConversationMemory,
  DIALOGFLOW_ERROR_REPLY,
} from '../src/bot.js';
import {
  PHONE_GEMINI_TIMEOUT_MS,
  PHONE_GEMINI_TOOL_ROUNDS,
} from '../src/phone.js';
import {
  PHONE_WEATHER_FAILED_REPLY,
  PHONE_WEATHER_TIMEOUT_MS,
} from '../src/weather.js';
import {
  cleanSpokenText,
  TELEPHONY_SOURCE,
  tokenMatches,
  WEBHOOK_DEADLINE_MS,
  WEBHOOK_EMPTY_INPUT_REPLY,
  WEBHOOK_TIMEOUT_REPLY,
  WEBHOOK_UNAVAILABLE_REPLY,
} from '../src/webhook.js';

const SIGNING_SECRET = 'test-signing-secret';
const TOKEN = 'test-webhook-token';
const SESSION = 'projects/slack-bot-518722/agent/sessions/call-1';

async function startTestServer({
  webhookToken = TOKEN,
  detectIntentDetailed,
  isLocalSession,
  ai,
  handleConfirmation,
  backupAi,
  logger,
  webhookOptions,
  google,
  pictureService,
  webPictureService,
  webPictureFetch,
} = {}) {
  const calls = { detectIntentDetailed: [], ai: [], handleConfirmation: [], backupAi: [], postMessage: [] };
  const events = [];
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
    ...(typeof isLocalSession === 'function' ? { isLocalSession } : {}),
  };

  let aiService;
  if (ai) {
    aiService = {
      async generateReply(input) {
        calls.ai.push(input);
        return ai(input, calls.ai.length);
      },
    };
    if (handleConfirmation) {
      aiService.handleConfirmation = async (input) => {
        calls.handleConfirmation.push(input);
        return handleConfirmation(input);
      };
    }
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

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow,
    ai: aiService,
    backupAi: backupAiService,
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    dialogflowWebhookToken: webhookToken,
    ...(google ? { google } : {}),
    ...(pictureService ? { pictureService } : {}),
    ...(webPictureService ? { webPictureService } : {}),
    ...(webPictureFetch ? { webPictureFetch } : {}),
    webhookOptions,
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: logger ?? { error() {}, warn() {} },
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

  return { calls, events, baseUrl, close };
}

function webhookBody({
  session = SESSION,
  text = 'hello',
  source,
  intent = 'Default Fallback Intent',
  fulfillmentText = 'Fallback.',
  confidence = 1,
} = {}) {
  const body = {
    session,
    queryResult: {
      queryText: text,
      parameters: {},
      fulfillmentText,
      intent: { displayName: intent },
      intentDetectionConfidence: confidence,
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

function telephonyReply(text) {
  return {
    fulfillmentText: text,
    fulfillmentMessages: [
      { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text } },
    ],
  };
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
      text: 'tell me about z100 radio',
      source: TELEPHONY_SOURCE,
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['fulfillmentText', 'fulfillmentMessages']);
  const spoken = data.fulfillmentText;
  assert.deepEqual(data.fulfillmentMessages, [
    { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text: spoken } },
  ]);
  assert.match(spoken, /Z100/);
  assert.match(spoken, /New York/);
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.doesNotMatch(spoken, /iheart\.com/);
  assert.doesNotMatch(spoken, /Extra sentence two/);
  assert.ok(spoken.length <= 400);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'tell me about z100 radio');
});

test('other webhook callers get plain fulfillmentText from the shared brain', async (t) => {
  const ctx = await startTestServer();
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'what time is it',
      intent: 'Time',
      fulfillmentText: 'It is 2:05 PM in Chicago.',
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { fulfillmentText: 'It is 2:05 PM in Chicago.' });
  // The route uses the intent result in the request, so Dialogflow is not called again.
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
});

test('the Speak Text For Voice intent echoes the text without the trigger prefix', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'The brain should not answer this.',
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'speak this text: It is 20 degrees in Minneapolis.',
      intent: 'Speak Text For Voice',
      fulfillmentText: 'template',
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    fulfillmentText: 'It is 20 degrees in Minneapolis.',
  });

  const colonless = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'speak this text Good morning',
      intent: 'Speak Text For Voice',
    }),
  );
  assert.equal(colonless.status, 200);
  assert.deepEqual(await colonless.json(), { fulfillmentText: 'Good morning' });

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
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

  const closed = await startTestServer({ webhookToken: '' });
  t.after(closed.close);
  const noConfig = await postWebhook(closed.baseUrl, webhookBody());
  assert.equal(noConfig.status, 401);
  assert.equal(closed.calls.ai.length, 0);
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

  const telephony = await postWebhook(
    ctx.baseUrl,
    webhookBody({ source: TELEPHONY_SOURCE }),
  );
  assert.equal(telephony.status, 200);
  const data = await telephony.json();
  assert.deepEqual(data, telephonyReply('Fallback.'));
  assert.ok(DIALOGFLOW_ERROR_REPLY.length > 0);
  assert.ok(WEBHOOK_UNAVAILABLE_REPLY.length > 0);
});

test('empty queryText returns 200 instead of 400', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => 'Should not be called.',
  });
  t.after(ctx.close);

  const phone = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: '',
      source: TELEPHONY_SOURCE,
      intent: 'Default Fallback Intent',
      fulfillmentText: 'Static fallback.',
    }),
  );
  assert.equal(phone.status, 200);
  const phoneData = await phone.json();
  assert.deepEqual(phoneData, telephonyReply(WEBHOOK_EMPTY_INPUT_REPLY));

  const other = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: '', fulfillmentText: 'Say that again.' }),
  );
  assert.equal(other.status, 200);
  assert.deepEqual(await other.json(), { fulfillmentText: 'Say that again.' });

  const missingSession = await postWebhook(ctx.baseUrl, {
    queryResult: { queryText: 'hello' },
  });
  assert.equal(missingSession.status, 400);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone webhook logs the heard words as text but speaks only the answer', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    backupAi: async () => 'Groq phone answer.',
  });
  t.after(ctx.close);

  const spoken = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      session: 'call-echo-1',
      text: 'what is the capital of France?',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(spoken.status, 200);
  const data = await spoken.json();
  assert.deepEqual(data, telephonyReply('Groq phone answer.'));
  assert.doesNotMatch(data.fulfillmentText, /You said:/);
  assert.doesNotMatch(
    data.fulfillmentMessages[0].telephonySynthesizeSpeech.text,
    /You said:/,
  );
  assert.equal(ctx.events.length, 1);
  assert.equal(ctx.events[0].question, 'what is the capital of France?');
  assert.equal(ctx.events[0].answer, 'Groq phone answer.');
  assert.doesNotMatch(ctx.events[0].answer, /You said:/);

  // Fast path: the phone speaks only the answer and the answer log has no echo.
  const fast = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      session: 'call-echo-2',
      text: 'time check',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(fast.status, 200);
  const fastData = await fast.json();
  assert.doesNotMatch(fastData.fulfillmentText, /You said:/);
  assert.match(fastData.fulfillmentText, /^It is .+ in Minneapolis\.$/);
  assert.equal(
    fastData.fulfillmentMessages[0].telephonySynthesizeSpeech.text,
    fastData.fulfillmentText,
  );
  assert.equal(ctx.events[1].question, 'time check');
  assert.match(ctx.events[1].answer, /^It is .+ in Minneapolis\.$/);
  assert.doesNotMatch(ctx.events[1].answer, /You said:/);

  // Empty speech (no input turn) has no echo and writes no log row.
  const empty = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      session: 'call-echo-3',
      text: '',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(empty.status, 200);
  const emptyData = await empty.json();
  assert.deepEqual(emptyData, telephonyReply(WEBHOOK_EMPTY_INPUT_REPLY));
  assert.doesNotMatch(emptyData.fulfillmentText, /You said:/);
  assert.equal(ctx.events.length, 2);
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

test('phone music requests use the radio fast path and speak up to 3 Minneapolis stations', async (t) => {
  const radioCalls = [];
  const stations = [
    { name: '106.7 Lite FM', url: 'https://www.iheart.com/live/lite-1/', detail: 'New York, NY · 106.7 FM' },
    { name: 'KCMP 89.3 The Current', url: 'https://www.iheart.com/live/kcmp-1/', detail: 'Minneapolis, MN · 89.3 FM' },
    { name: 'KQQL Kool 108', url: 'https://www.iheart.com/live/kool-1/', detail: 'Minneapolis, MN · 107.9 FM' },
    { name: 'KDWB 101.3', url: 'https://www.iheart.com/live/kdwb-1/', detail: 'St. Paul, MN · 101.3 FM' },
    { name: 'Fourth Station', url: 'https://www.iheart.com/live/fourth-456/', detail: 'Miami, FL · 99.9 FM' },
  ];
  const ctx = await startTestServer({
    webhookOptions: {
      radioLookup: async (query, options) => {
        radioCalls.push({ query, options });
        return stations;
      },
    },
  });
  t.after(ctx.close);

  const music = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play music', source: TELEPHONY_SOURCE }),
  );
  assert.equal(music.status, 200);
  const musicData = await music.json();
  assert.deepEqual(Object.keys(musicData), ['fulfillmentText', 'fulfillmentMessages']);
  const musicSpoken = musicData.fulfillmentText;
  assert.deepEqual(musicData.fulfillmentMessages, [
    { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text: musicSpoken } },
  ]);
  assert.match(musicSpoken, /KCMP 89\.3 The Current/);
  assert.match(musicSpoken, /KQQL Kool 108/);
  assert.match(musicSpoken, /KDWB 101\.3/);
  assert.doesNotMatch(musicSpoken, /106\.7 Lite FM/);
  assert.doesNotMatch(musicSpoken, /Fourth Station/);
  assert.doesNotMatch(musicSpoken, /https?:\/\//);
  assert.doesNotMatch(musicSpoken, /iheart\.com/);
  assert.equal(radioCalls[0].query, 'minneapolis');

  // "Play" with no station name also uses Minneapolis stations.
  const bare = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'Play', source: TELEPHONY_SOURCE }),
  );
  assert.equal(bare.status, 200);
  assert.match((await bare.json()).fulfillmentText, /KCMP 89\.3 The Current/);
  assert.equal(radioCalls[1].query, 'minneapolis');

  const station = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'iheart z100', source: TELEPHONY_SOURCE }),
  );
  assert.equal(station.status, 200);
  assert.equal(radioCalls[2].query, 'z100');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
});

test('phone play one picks from the last station list in the same call', async (t) => {
  const radioCalls = [];
  const stations = [
    { name: '106.7 Lite FM', url: 'https://www.iheart.com/live/lite-1/', detail: 'New York, NY · 106.7 FM' },
    { name: 'Magic 106.7', url: 'https://www.iheart.com/live/magic-1/', detail: 'Boston, MA · 106.7 FM' },
    { name: 'XL106.7', url: 'https://www.iheart.com/live/xl-1/', detail: 'Orlando, FL · 106.7 FM' },
  ];
  const ctx = await startTestServer({
    webhookOptions: {
      radioLookup: async (query) => {
        radioCalls.push(query);
        return stations;
      },
    },
  });
  t.after(ctx.close);

  const list = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'Play 106.7', source: TELEPHONY_SOURCE }),
  );
  const listSpoken = (await list.json()).fulfillmentText;
  assert.match(listSpoken, /106\.7 Lite FM/);
  assert.match(listSpoken, /Magic 106\.7/);
  assert.match(listSpoken, /XL106\.7/);
  assert.equal(radioCalls.length, 1);
  assert.equal(radioCalls[0], '106.7');

  const cases = [
    ['Play one', /^Playing 106\.7 Lite FM,/],
    ['Play 2', /^Playing Magic 106\.7,/],
    ['play number 2', /^Playing Magic 106\.7,/],
    ['the first one', /^Playing 106\.7 Lite FM,/],
    ['play that one', /^Playing 106\.7 Lite FM,/],
    ['open link 3', /^Playing XL106\.7,/],
    ['play three', /^Playing XL106\.7,/],
  ];
  for (const [text, expected] of cases) {
    const response = await postWebhook(
      ctx.baseUrl,
      webhookBody({ text, source: TELEPHONY_SOURCE }),
    );
    assert.equal(response.status, 200, text);
    const spoken = (await response.json()).fulfillmentText;
    assert.match(spoken, expected, text);
    assert.doesNotMatch(spoken, /https?:\/\//, text);
  }
  // The pick never searched again.
  assert.equal(radioCalls.length, 1);

  // "play one" with no list does not search for random stations.
  const noList = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play one', session: 'other-call', source: TELEPHONY_SOURCE }),
  );
  assert.equal(noList.status, 200);
  assert.match((await noList.json()).fulfillmentText, /do not have a station list/i);
  assert.equal(radioCalls.length, 1);

  // A new station name searches again and replaces the list.
  const fresh = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play z100', source: TELEPHONY_SOURCE }),
  );
  assert.equal(fresh.status, 200);
  assert.equal(radioCalls.length, 2);
  assert.equal(radioCalls[1], 'z100');
});

test('phone song requests speak songs first and keep station requests unchanged', async (t) => {
  const songCalls = [];
  const radioCalls = [];
  const ctx = await startTestServer({
    webhookOptions: {
      songLookup: async (query, options) => {
        songCalls.push({ query, options });
        return [
          { title: 'Bohemian Rhapsody', artist: 'Queen', url: 'https://www.deezer.com/track/999', previewUrl: '' },
          { title: 'We Will Rock You', artist: 'Queen', url: 'https://www.deezer.com/track/998', previewUrl: '' },
        ];
      },
      radioLookup: async (query, options) => {
        radioCalls.push({ query, options });
        return [{ name: 'Z100', detail: 'New York, NY · 100.3 FM', url: 'https://www.iheart.com/live/z100-1469/' }];
      },
    },
  });
  t.after(ctx.close);

  const song = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play song by queen', source: TELEPHONY_SOURCE }),
  );
  assert.equal(song.status, 200);
  const spoken = (await song.json()).fulfillmentText;
  assert.equal(
    spoken,
    'I found 2 songs: Bohemian Rhapsody by Queen. We Will Rock You by Queen.',
  );
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.equal(songCalls.length, 1);
  assert.equal(songCalls[0].query, 'play song by queen');
  assert.equal(radioCalls.length, 0);
  assert.equal(ctx.calls.ai.length, 0);

  // A station request does not use the song source.
  const station = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play 90s', source: TELEPHONY_SOURCE }),
  );
  assert.equal(station.status, 200);
  assert.match((await station.json()).fulfillmentText, /Z100/);
  assert.equal(songCalls.length, 1);
  assert.equal(radioCalls.length, 1);
  assert.equal(radioCalls[0].query, '90s');

  // A link-to-a-song ask also uses songs, and falls back to stations when no song is found.
  const empty = await startTestServer({
    webhookOptions: {
      songLookup: async () => [],
      radioLookup: async () => [
        { name: 'Delilah', detail: 'New York, NY', url: 'https://www.iheart.com/live/delilah-1/' },
      ],
    },
  });
  t.after(empty.close);
  const none = await postWebhook(
    empty.baseUrl,
    webhookBody({ text: 'i need a link to a song', source: TELEPHONY_SOURCE }),
  );
  assert.equal(none.status, 200);
  assert.match((await none.json()).fulfillmentText, /Delilah/);
});

test('phone news requests use keyless Google News RSS and speak 2 to 3 headlines', async (t) => {
  const newsCalls = [];
  const ctx = await startTestServer({
    webhookOptions: {
      newsSearch: async (query, options) => {
        newsCalls.push({ query, options });
        return [
          { title: 'Storm hits Chicago & suburbs', source: 'WGN News', published: 'Dec 26' },
          { title: 'City council votes on budget', source: '', published: '' },
          { title: 'Third headline', source: '', published: '' },
          { title: 'Fourth headline should be dropped', source: '', published: '' },
        ];
      },
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'Current news.', source: TELEPHONY_SOURCE }),
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['fulfillmentText', 'fulfillmentMessages']);
  const spoken = data.fulfillmentText;
  assert.deepEqual(data.fulfillmentMessages, [
    { platform: 'TELEPHONY', telephonySynthesizeSpeech: { text: spoken } },
  ]);
  assert.match(spoken, /Storm hits Chicago & suburbs/);
  assert.match(spoken, /City council votes on budget/);
  assert.match(spoken, /Third headline/);
  assert.doesNotMatch(spoken, /Fourth headline/);
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.equal(newsCalls.length, 1);
  assert.equal(newsCalls[0].query, 'current news');
  assert.equal(newsCalls[0].options.timeoutMs, 1500);
  assert.equal(ctx.calls.ai.length, 0);

  // The second news request uses the cached headlines under 60 minutes old.
  const headlines = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'headlines', source: TELEPHONY_SOURCE }),
  );
  assert.equal(headlines.status, 200);
  assert.match((await headlines.json()).fulfillmentText, /Storm hits Chicago/);
  assert.equal(newsCalls.length, 1);
});

test('phone plain questions use Gemini first with the phone timeout, and fast paths skip it', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => 'Gemini answer.',
    backupAi: async () => 'Groq phone answer.',
    webhookOptions: {
      radioLookup: async () => [
        { name: 'Z100', detail: 'New York, NY' },
      ],
    },
  });
  t.after(ctx.close);

  const music = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'play music', source: TELEPHONY_SOURCE }),
  );
  assert.equal(music.status, 200);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.ai.length, 0);

  const plain = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'what is the capital of France?', source: TELEPHONY_SOURCE }),
  );
  assert.equal(plain.status, 200);
  const data = await plain.json();
  assert.deepEqual(data, telephonyReply('Gemini answer.'));
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].timeoutMs, PHONE_GEMINI_TIMEOUT_MS);
  assert.equal(ctx.calls.ai[0].maxToolRounds, PHONE_GEMINI_TOOL_ROUNDS);
  assert.equal(ctx.calls.backupAi.length, 0);
});

test('phone uses Groq as the backup when Gemini fails on a fallback intent', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
    backupAi: async ({ text }) => `Groq backup to: ${text}`,
  });
  t.after(ctx.close);

  const startedAt = Date.now();
  const plain = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'what is the capital of France?', source: TELEPHONY_SOURCE }),
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(plain.status, 200);
  assert.deepEqual(
    await plain.json(),
    telephonyReply('Groq backup to: what is the capital of France?'),
  );
  assert.ok(elapsed < WEBHOOK_DEADLINE_MS + 1000, `phone reply took ${elapsed}ms`);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].timeoutMs, PHONE_GEMINI_TIMEOUT_MS);
  assert.equal(ctx.calls.backupAi.length, 1);
  assert.equal(ctx.calls.backupAi[0].timeoutMs, PHONE_GEMINI_TIMEOUT_MS);
});

test('phone weather questions use Open-Meteo with a city or default to Minneapolis', async (t) => {
  const weatherCalls = [];
  const ctx = await startTestServer({
    webhookOptions: {
      weatherLookup: async (city, options) => {
        weatherCalls.push({ city, options });
        return {
          temperature: 34.2,
          phrase: 'cloudy',
          place: city.toLowerCase() === 'minneapolis' ? 'Minneapolis' : 'Austin',
        };
      },
    },
  });
  t.after(ctx.close);

  const withCity = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'How is the weather in Austin?',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(withCity.status, 200);
  assert.deepEqual(
    await withCity.json(),
    telephonyReply('It is 34 degrees and cloudy in Austin right now.'),
  );
  assert.equal(weatherCalls[0].city, 'austin');
  assert.equal(weatherCalls[0].options.timeoutMs, PHONE_WEATHER_TIMEOUT_MS);

  const noCity = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: "What's the weather?", source: TELEPHONY_SOURCE }),
  );
  assert.equal(noCity.status, 200);
  assert.deepEqual(
    await noCity.json(),
    telephonyReply('It is 34 degrees and cloudy in Minneapolis right now.'),
  );
  assert.equal(weatherCalls[1].city, 'Minneapolis');

  const snowing = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'Is it snowing in Denver?',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(snowing.status, 200);
  assert.equal(weatherCalls.length, 3);

  // A temperature ask with no city answers for Minneapolis right away.
  const temp = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'yes i need to know the curretn temp',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(temp.status, 200);
  assert.deepEqual(
    await temp.json(),
    telephonyReply('It is 34 degrees and cloudy in Minneapolis right now.'),
  );
  // Both cities were warmed above, so the cache answers with no new fetch.
  assert.equal(weatherCalls.length, 3);

  const hot = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'how hot is it in Austin', source: TELEPHONY_SOURCE }),
  );
  assert.equal(hot.status, 200);
  assert.match((await hot.json()).fulfillmentText, /in Austin right now/);
  assert.equal(weatherCalls.length, 3);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
});

test('phone weather lookup failure speaks a short failure line', async (t) => {
  const ctx = await startTestServer({
    webhookOptions: {
      weatherLookup: async () => {
        throw new Error('mock weather outage');
      },
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'weather', source: TELEPHONY_SOURCE }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    await response.json(),
    telephonyReply(PHONE_WEATHER_FAILED_REPLY),
  );
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
});

test('phone weather falls back to the last good cached copy when a refresh fails', async (t) => {
  let current = 100_000_000;
  let fail = false;
  let calls = 0;
  const cache = createPreloadCache({
    now: () => current,
    weatherLookup: async () => {
      calls += 1;
      if (fail) {
        throw new Error('mock weather outage');
      }
      return { temperature: 34, phrase: 'cloudy', place: 'Minneapolis' };
    },
    logger: { error() {} },
  });
  const ctx = await startTestServer({ webhookOptions: { cache } });
  t.after(ctx.close);

  const fresh = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'what is the weather in minneapolis',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(fresh.status, 200);
  assert.deepEqual(
    await fresh.json(),
    telephonyReply('It is 34 degrees and cloudy in Minneapolis right now.'),
  );
  assert.equal(calls, 1);

  fail = true;
  current += 31 * 60 * 1000;
  const startedAt = Date.now();
  const stale = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'what is the weather in minneapolis',
      source: TELEPHONY_SOURCE,
    }),
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(stale.status, 200);
  assert.ok(elapsed < 1000, `stale weather reply took ${elapsed}ms`);
  assert.deepEqual(
    await stale.json(),
    telephonyReply('As of my last check, it is 34 degrees and cloudy in Minneapolis.'),
  );
  assert.equal(calls, 2);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone time check and is it morning use the Minneapolis clock', async (t) => {
  let current = new Date('2026-12-26T14:00:00Z'); // 8:00 AM Minneapolis
  const ctx = await startTestServer({
    webhookOptions: {
      now: () => current,
    },
  });
  t.after(ctx.close);

  const morning = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'Is it morning?', source: TELEPHONY_SOURCE }),
  );
  assert.equal(morning.status, 200);
  assert.deepEqual(
    await morning.json(),
    telephonyReply('Yes, it is morning in Minneapolis.'),
  );

  current = new Date('2026-12-26T20:05:00Z'); // 2:05 PM Minneapolis
  const afternoon = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'is it morning now', source: TELEPHONY_SOURCE }),
  );
  assert.equal(afternoon.status, 200);
  assert.deepEqual(
    await afternoon.json(),
    telephonyReply('No, it is not morning in Minneapolis.'),
  );

  const timeCheck = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'time check', source: TELEPHONY_SOURCE }),
  );
  assert.equal(timeCheck.status, 200);
  const spoken = (await timeCheck.json()).fulfillmentText;
  assert.match(spoken, /2:05 PM/);
  assert.match(spoken, /Minneapolis/);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
});

test('phone timeouts leave room inside the hard webhook deadline', () => {
  assert.equal(PHONE_GEMINI_TIMEOUT_MS, 4000);
  assert.equal(WEBHOOK_DEADLINE_MS, 4500);
  assert.equal(PHONE_WEATHER_TIMEOUT_MS, 2500);
  assert.ok(
    PHONE_WEATHER_TIMEOUT_MS < WEBHOOK_DEADLINE_MS,
    'phone weather timeout must fit inside the deadline',
  );
  assert.ok(
    PHONE_GEMINI_TIMEOUT_MS < WEBHOOK_DEADLINE_MS,
    'phone model timeout must fit inside the deadline',
  );
});

test('phone time and date questions answer in Minneapolis time without the model', async (t) => {
  const ctx = await startTestServer({
    webhookOptions: {
      now: () => new Date('2026-12-26T20:05:00Z'),
    },
  });
  t.after(ctx.close);

  const time = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'What time is it?', source: TELEPHONY_SOURCE }),
  );
  assert.equal(time.status, 200);
  const timeSpoken = (await time.json()).fulfillmentText;
  assert.match(timeSpoken, /2:05 PM/);
  assert.match(timeSpoken, /Minneapolis/);

  const date = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'What is the date?', source: TELEPHONY_SOURCE }),
  );
  assert.equal(date.status, 200);
  const dateSpoken = (await date.json()).fulfillmentText;
  assert.match(dateSpoken, /December 26, 2026/);
  assert.match(dateSpoken, /Minneapolis/);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone contact questions answer from Google Contacts without the model', async (t) => {
  const google = {
    configured: true,
    async listContactDirectory() {
      return [
        {
          names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
          phoneNumbers: [{ value: '+16306963304' }],
        },
      ];
    },
  };
  const ctx = await startTestServer({
    google,
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => {
      throw new Error('AI should not answer contact questions.');
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'whats jeff andrews phone number',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(response.status, 200);
  const spoken = (await response.json()).fulfillmentText;
  assert.match(spoken, /\+16306963304/);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone webhook returns a short 200 reply when the brain passes the deadline', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({ reply: 'Fallback.', isFallback: true }),
    ai: async () => new Promise(() => {}),
    webhookOptions: { deadlineMs: 60 },
  });
  t.after(ctx.close);

  const startedAt = Date.now();
  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'explain quantum physics',
      source: TELEPHONY_SOURCE,
    }),
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(response.status, 200);
  assert.ok(elapsed < 1000, `deadline reply took ${elapsed}ms`);
  const data = await response.json();
  assert.deepEqual(data, telephonyReply(WEBHOOK_TIMEOUT_REPLY));
  // Phone Gemini calls use shorter timeout and fewer tool rounds than Slack.
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].timeoutMs, PHONE_GEMINI_TIMEOUT_MS);
  assert.equal(ctx.calls.ai[0].maxToolRounds, PHONE_GEMINI_TOOL_ROUNDS);
});

test('phone order is unchanged: Dialogflow first, then the AI on a fallback intent', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI phone answer.',
  });
  t.after(ctx.close);

  // Fallback intent: Dialogflow gave no set answer, so the AI answers.
  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'what is the capital of France?',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), telephonyReply('AI phone answer.'));
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.events.at(-1).kind, 'call');
  assert.equal(ctx.events.at(-1).meta.path, 'ai');

  // Set answer: Dialogflow wins and the AI is not called.
  const setAnswer = await startTestServer({
    ai: async () => 'AI should not answer.',
  });
  t.after(setAnswer.close);
  const second = await postWebhook(
    setAnswer.baseUrl,
    webhookBody({
      text: 'what time do you open?',
      source: TELEPHONY_SOURCE,
      intent: 'Hours',
      fulfillmentText: 'Set answer.',
    }),
  );
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), telephonyReply('Set answer.'));
  assert.equal(setAnswer.calls.ai.length, 0);
  assert.equal(setAnswer.events.at(-1).meta.path, 'dialogflow');
});

test('phone webhook sends yes to the pending draft for the same call', async (t) => {
  const pending = [];
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Fallback.',
      isFallback: true,
      intentName: 'Default Fallback Intent',
    }),
    ai: async (input) => {
      pending.push(input.conversationKey);
      return 'I found 3 emails from Cash App. Say yes to move all 3 to Trash.';
    },
    handleConfirmation: async ({ conversationKey, text }) => {
      const index = pending.indexOf(conversationKey);
      if (index === -1 || !/^yes$/i.test(text)) {
        return null;
      }
      pending.splice(index, 1);
      return {
        handled: true,
        reply: 'Moved 3 of 3 emails to Trash. You can restore them from Trash.',
      };
    },
  });
  t.after(ctx.close);

  const draft = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'phone: delete all emails from cash app',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(draft.status, 200);
  assert.deepEqual(
    await draft.json(),
    telephonyReply('I found 3 emails from Cash App. Say yes to move all 3 to Trash.'),
  );
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.handleConfirmation.length, 1);
  assert.equal(pending.length, 1);

  // The same call says yes: the pending delete runs and the AI is not called.
  const confirmed = await postWebhook(
    ctx.baseUrl,
    webhookBody({ text: 'yes', source: TELEPHONY_SOURCE }),
  );
  assert.equal(confirmed.status, 200);
  assert.deepEqual(
    await confirmed.json(),
    telephonyReply('Moved 3 of 3 emails to Trash. You can restore them from Trash.'),
  );
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.handleConfirmation.length, 2);
  assert.equal(
    ctx.calls.handleConfirmation[1].conversationKey,
    ctx.calls.handleConfirmation[0].conversationKey,
  );
  assert.equal(ctx.events.at(-1).meta.path, 'confirmation');
});

test('Phone Drive picture reply stays text only with no image attachment', async (t) => {
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: 'Here is the newest picture in the "Hailey" folder: pic.jpg.',
        image: {
          filename: 'pic.jpg',
          contentType: 'image/jpeg',
          bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        },
      };
    },
  };
  const ctx = await startTestServer({ pictureService });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'i want a picture of hailey from my google drive',
      source: TELEPHONY_SOURCE,
    }),
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['fulfillmentText', 'fulfillmentMessages']);
  assert.match(data.fulfillmentText, /Here is the newest picture in the "Hailey" folder/);
  assert.deepEqual(data.fulfillmentMessages, [
    {
      platform: 'TELEPHONY',
      telephonySynthesizeSpeech: { text: data.fulfillmentText },
    },
  ]);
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

test('a Dialogflow fulfillment callback for our own Slack session skips the phone webhook path', async (t) => {
  const ctx = await startTestServer({
    isLocalSession: (session) =>
      session === 'projects/slack-bot-518722/agent/sessions/slack-session-1',
    ai: async () => {
      throw new Error('AI should not run for a local session callback.');
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      session: 'projects/slack-bot-518722/agent/sessions/slack-session-1',
      text: 'im sending it to you',
      fulfillmentText: 'Fallback.',
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.fulfillmentText, 'Fallback.');
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.events.length, 0);
});

test('phone webhook answers version questions without Dialogflow or the AI', async (t) => {
  const saved = process.env.RENDER_GIT_COMMIT;
  process.env.RENDER_GIT_COMMIT = '0ed9b6256890d03c134a2e6dc4bd509220b4f9d2';
  t.after(() => {
    if (saved === undefined) {
      delete process.env.RENDER_GIT_COMMIT;
    } else {
      process.env.RENDER_GIT_COMMIT = saved;
    }
  });
  const ctx = await startTestServer({
    detectIntentDetailed: async () => {
      throw new Error('Dialogflow should not be used for version');
    },
    ai: async () => {
      throw new Error('AI should not be used for version');
    },
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'what version are you',
      source: TELEPHONY_SOURCE,
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['fulfillmentText', 'fulfillmentMessages']);
  assert.match(data.fulfillmentText, /CASE11 bot v1\.20\.0\./);
  assert.match(data.fulfillmentText, /Live on Render, commit 0ed9b62\./);
  assert.match(data.fulfillmentText, /Latest change: Mike can now use Slack DM to open folders, launch apps, run simple commands, and get screenshots from his Windows PC through the PC bridge\./);
  assert.deepEqual(data.fulfillmentMessages, [
    {
      platform: 'TELEPHONY',
      telephonySynthesizeSpeech: { text: data.fulfillmentText },
    },
  ]);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone web picture request stays text only and skips Dialogflow and the AI', async (t) => {
  const thumb =
    'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/George_Clooney_2016.jpg/1000px-George_Clooney_2016.jpg';
  const sourcePage =
    'https://commons.wikimedia.org/wiki/File:George_Clooney_2016.jpg';
  const jpegBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const webPictureFetch = async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return new Response(
        JSON.stringify({
          query: {
            pages: [
              {
                title: 'George Clooney',
                index: 1,
                pageimage: 'George_Clooney_2016.jpg',
                thumbnail: { source: thumb },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (value.startsWith('https://commons.wikimedia.org/w/api.php')) {
      return new Response(
        JSON.stringify({
          query: {
            pages: [
              {
                imageinfo: [
                  { thumburl: thumb, url: thumb, descriptionurl: sourcePage },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (value === thumb) {
      return new Response(jpegBytes, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    if (value === sourcePage) {
      return new Response('<html>source</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
  const ctx = await startTestServer({
    webPictureFetch,
    detectIntentDetailed: async () => ({
      reply: 'Dialogflow should not be used.',
      isFallback: false,
    }),
    ai: async () => 'AI should not be used.',
  });
  t.after(ctx.close);

  const response = await postWebhook(
    ctx.baseUrl,
    webhookBody({
      text: 'i need a picture of george clooney',
      source: TELEPHONY_SOURCE,
    }),
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['fulfillmentText', 'fulfillmentMessages']);
  assert.equal(data.fulfillmentText, 'George Clooney, photo from Wikimedia Commons.');
  assert.deepEqual(data.fulfillmentMessages, [
    {
      platform: 'TELEPHONY',
      telephonySynthesizeSpeech: { text: data.fulfillmentText },
    },
  ]);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
});
