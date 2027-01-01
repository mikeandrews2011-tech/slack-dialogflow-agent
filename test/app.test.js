import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { DIALOGFLOW_ERROR_REPLY } from '../src/bot.js';
import { SMART_FALLBACK_REPLY } from '../src/brain.js';
import { HELP_REPLY } from '../src/help.js';
import { NO_REAL_SOURCE_REPLY } from '../src/reply-links.js';
import { AUDIO_FAILURE_REPLY, MAX_AUDIO_BYTES } from '../src/transcribe.js';

const SIGNING_SECRET = 'test-signing-secret';
const AGENT_REPLY = 'Hello from the mocked Dialogflow agent.';
const FALLBACK_REPLY =
  "I'm not sure how to help with that yet. Try saying hello or ask for help.";
const MODEL_REPLY = 'Here is a short answer from the model.';
const silentLogger = { error() {}, warn() {} };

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

async function startTestServer({
  detectIntent,
  detectIntentDetailed,
  ai,
  backupAi,
  handleConfirmation,
  postMessage,
  speech,
  uploadFile,
  transcribe,
  downloadFile,
  urlFetch,
  urlLookup,
  linkCheckTimeoutMs,
  pictureService,
  webPictureService,
  webPictureFetch,
} = {}) {
  const calls = {
    detectIntent: [],
    detectIntentDetailed: [],
    ai: [],
    backupAi: [],
    handleConfirmation: [],
    postMessage: [],
    uploadFile: [],
    transcribe: [],
    downloadFile: [],
    urlFetch: [],
  };

  const dialogflow = {
    async detectIntent(input) {
      calls.detectIntent.push(input);
      return detectIntent ? detectIntent(input) : AGENT_REPLY;
    },
  };
  if (detectIntentDetailed) {
    dialogflow.detectIntentDetailed = async (input) => {
      calls.detectIntentDetailed.push(input);
      return detectIntentDetailed(input);
    };
  } else {
    // Older tests mock only detectIntent. Give that mock a strong set-answer
    // shape so the Slack path can use it like a real Dialogflow match.
    dialogflow.detectIntentDetailed = async (input) => {
      const reply = await dialogflow.detectIntent(input);
      return {
        reply,
        isFallback: false,
        intentName: 'Greeting',
        confidence: 1,
      };
    };
  }

  let aiService;
  if (ai || handleConfirmation) {
    aiService = {
      async generateReply(input) {
        calls.ai.push(input);
        return ai ? ai(input) : MODEL_REPLY;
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
    downloadFile: downloadFile
      ? async (file) => {
          calls.downloadFile.push(file);
          return downloadFile(file);
        }
      : undefined,
    postMessage: async (message) => {
      calls.postMessage.push(message);
      if (postMessage) {
        return postMessage(message);
      }
    },
    speech,
    uploadFile: async (file) => {
      calls.uploadFile.push(file);
      if (uploadFile) {
        return uploadFile(file);
      }
    },
    ...(urlFetch
      ? {
          urlFetch: async (url, init) => {
            calls.urlFetch.push({ url, init });
            return urlFetch(url, init);
          },
        }
      : {}),
    ...(urlLookup ? { urlLookup } : {}),
    ...(linkCheckTimeoutMs ? { linkCheckTimeoutMs } : {}),
    ...(pictureService ? { pictureService } : {}),
    ...(webPictureService ? { webPictureService } : {}),
    ...(webPictureFetch ? { webPictureFetch } : {}),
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

function voicePayload({
  eventId = 'Ev-voice-clip-1',
  files = [
    {
      id: 'F1',
      name: 'audio-clip.webm',
      mimetype: 'audio/webm',
      size: 2048,
      mode: 'voice',
      url_private: 'https://files.slack.com/files-pri/T1-F1/audio-clip.webm',
    },
  ],
  subtype = 'file_share',
} = {}) {
  return {
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'message',
      subtype,
      channel_type: 'im',
      channel: 'D1',
      user: 'U1',
      text: '',
      ts: '1700000000.000300',
      files,
    },
  };
}

function mentionPayload({
  eventId = 'Ev-mention-1',
  text = '<@U0BOT> hello',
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
      text: `${AGENT_REPLY}`,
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
  assert.equal(ctx.calls.detectIntent[0].text, 'hello');
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'C1',
      text: `${AGENT_REPLY}`,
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
      text: `${DIALOGFLOW_ERROR_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('Slack uses a strong Dialogflow set answer before the AI', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: AGENT_REPLY,
      isFallback: false,
      intentName: 'Greeting',
      confidence: 1,
    }),
    ai: async () => MODEL_REPLY,
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload({ text: 'hello' }));
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${AGENT_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('Slack asks Dialogflow first, then the AI for a normal question', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => MODEL_REPLY,
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ text: 'how do I reset my password?' }),
  );
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'how do I reset my password?');
  assert.equal(ctx.calls.ai[0].userId, 'U1');
  assert.deepEqual(ctx.calls.ai[0].history, []);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${MODEL_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('does not post the Dialogflow fallback text when the model fails', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload({ text: 'something random' }));
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 2);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${SMART_FALLBACK_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('does not post the Dialogflow fallback text when no model key is set', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(ctx.baseUrl, dmPayload({ text: 'something random' }));
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${SMART_FALLBACK_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('a pending draft is handled before Dialogflow even when an intent matches', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    detectIntentDetailed: async () => ({
      reply: AGENT_REPLY,
      isFallback: false,
    }),
    ai: async () => MODEL_REPLY,
    handleConfirmation: async ({ text }) => {
      assert.equal(text, 'yes');
      return { handled: true, reply: 'Email sent to bob@example.com.' };
    },
  });
  t.after(ctx.close);

  const response = await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-confirm-1', text: 'yes' }),
  );
  assert.equal(response.status, 200);
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.handleConfirmation, [
    { conversationKey: 'D1', userId: 'U1', text: 'yes' },
  ]);
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Email sent to bob@example.com.',
      threadTs: undefined,
    },
  ]);

  // The next message goes to the smart model as usual once the draft is handled.
  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-confirm-2', text: 'hello' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.handleConfirmation.length, 2);
});

test('a reply that is not yes or no drops the draft and goes to the smart model', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: AGENT_REPLY,
      isFallback: false,
    }),
    ai: async () => MODEL_REPLY,
    handleConfirmation: async () => ({ handled: false }),
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-drop-1', text: 'how do I reset my password?' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.handleConfirmation.length, 1);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${MODEL_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('say that out loud uploads a voice clip in the same DM after a reply', async (t) => {
  const spoken = [];
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => MODEL_REPLY,
    speech: {
      async speak(text) {
        spoken.push(text);
        return {
          audio: Buffer.from('RIFF....WAVEaudio'),
          mimeType: 'audio/wav',
          filename: 'reply.wav',
          provider: 'gemini',
        };
      },
    },
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-voice-1', text: 'how do I reset my password?' }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-voice-2', text: 'say that out loud' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(spoken, [MODEL_REPLY]);
  assert.equal(ctx.calls.uploadFile.length, 1);
  assert.equal(ctx.calls.uploadFile[0].channel, 'D1');
  assert.equal(ctx.calls.uploadFile[0].threadTs, undefined);
  assert.equal(ctx.calls.uploadFile[0].filename, 'reply.wav');
  assert.equal(ctx.calls.uploadFile[0].contentType, 'audio/wav');
  assert.equal(
    ctx.calls.uploadFile[0].initialComment,
    'Voice clip of my last reply.',
  );
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${MODEL_REPLY}`,
  );
});

test('plain fallback questions use Gemini first and skip Groq', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => 'Gemini answer.',
    backupAi: async ({ text }) => `Groq answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-gemini-1', text: 'what is the capital of France?' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Gemini answer.',
      threadTs: undefined,
    },
  ]);
});

test('Gemini failures fall back to Groq', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
    backupAi: async ({ text }) => `Groq backup to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-gemini-fail-1', text: 'explain gravity in simple words' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'explain gravity in simple words');
  assert.equal(ctx.calls.backupAi.length, 1);
  assert.equal(ctx.calls.backupAi[0].text, 'explain gravity in simple words');
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Groq backup to: explain gravity in simple words',
      threadTs: undefined,
    },
  ]);
});

test('tool requests skip Groq when Gemini fails', async (t) => {
  const ctx = await startTestServer({
    ai: async () => {
      throw new Error('mock Gemini outage');
    },
    backupAi: async () => 'Groq should not answer this.',
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-tool-fail-1', text: 'check my email' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Sorry, I could not answer that right now. Please try again.',
      threadTs: undefined,
    },
  ]);
});

test('tool and Gmail fallback questions go straight to Gemini even with Groq', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => MODEL_REPLY,
    backupAi: async () => 'Groq should not answer this.',
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-tool-1', text: 'search the web for current news' }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-tool-2', text: 'check my email' }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-tool-3', text: "what's on my calendar?" }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.backupAi.length, 0);
  assert.equal(ctx.calls.ai.length, 3);
  assert.deepEqual(
    ctx.calls.ai.map((call) => call.text),
    [
      'search the web for current news',
      'check my email',
      "what's on my calendar?",
    ],
  );
});

test('a DM voice clip is transcribed and answered through the normal brain', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async () => 'Gemini answer.',
    backupAi: async () => 'Groq should not answer this.',
    transcribe: async () => 'what is the capital of France?',
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  await sendSlackRequest(ctx.baseUrl, voicePayload());
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.downloadFile.length, 1);
  assert.equal(ctx.calls.downloadFile[0].mimetype, 'audio/webm');
  assert.equal(ctx.calls.transcribe.length, 1);
  assert.equal(
    ctx.calls.transcribe[0].audio.toString(),
    'fake-audio-bytes',
  );
  assert.equal(ctx.calls.transcribe[0].mimeType, 'audio/webm');
  assert.equal(ctx.calls.transcribe[0].filename, 'audio-clip.webm');
  assert.equal(ctx.calls.detectIntentDetailed.length, 1);
  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(ctx.calls.ai[0].text, 'what is the capital of France?');
  assert.equal(ctx.calls.backupAi.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: 'Gemini answer.',
      threadTs: undefined,
    },
  ]);
});

test('a voice clip with no file_share subtype still works and keeps a thread', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    transcribe: async () => 'hello there',
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  const payload = voicePayload({ subtype: undefined });
  payload.event.thread_ts = '1700000000.000100';
  await sendSlackRequest(ctx.baseUrl, payload);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 1);
  assert.equal(ctx.calls.detectIntent[0].text, 'hello there');
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${AGENT_REPLY}`,
      threadTs: '1700000000.000100',
    },
  ]);
});

test('a transcription failure posts a short friendly line and skips Dialogflow', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    transcribe: async () => {
      throw new Error('mock Groq transcription outage');
    },
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  await sendSlackRequest(ctx.baseUrl, voicePayload());
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.transcribe.length, 1);
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(ctx.calls.postMessage[0].text, AUDIO_FAILURE_REPLY);
  assert.equal(ctx.calls.postMessage[0].channel, 'D1');
});

test('a voice clip with no transcription service or empty text gets the friendly line', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
  });
  t.after(ctx.close);

  await sendSlackRequest(ctx.baseUrl, voicePayload({ eventId: 'Ev-clip-2' }));
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: AUDIO_FAILURE_REPLY, threadTs: undefined },
  ]);
});

test('an oversized voice clip is skipped with the friendly line', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    transcribe: async () => 'should not run',
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  const payload = voicePayload({
    eventId: 'Ev-clip-big',
    files: [
      {
        id: 'F2',
        name: 'big.webm',
        mimetype: 'audio/webm',
        size: MAX_AUDIO_BYTES + 1,
        url_private: 'https://files.slack.com/files-pri/T1-F2/big.webm',
      },
    ],
  });
  await sendSlackRequest(ctx.baseUrl, payload);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.downloadFile.length, 0);
  assert.equal(ctx.calls.transcribe.length, 0);
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: AUDIO_FAILURE_REPLY, threadTs: undefined },
  ]);
});

test('an unsupported audio type gets the friendly line and other files are ignored', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    transcribe: async () => 'should not run',
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    voicePayload({
      eventId: 'Ev-clip-flac',
      files: [
        {
          id: 'F3',
          name: 'clip.flac',
          mimetype: 'audio/flac',
          size: 2048,
          url_private: 'https://files.slack.com/files-pri/T1-F3/clip.flac',
        },
      ],
    }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    voicePayload({
      eventId: 'Ev-image-1',
      files: [
        {
          id: 'F4',
          name: 'photo.png',
          mimetype: 'image/png',
          size: 2048,
          url_private: 'https://files.slack.com/files-pri/T1-F4/photo.png',
        },
      ],
    }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.downloadFile.length, 0);
  assert.equal(ctx.calls.transcribe.length, 0);
  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: AUDIO_FAILURE_REPLY, threadTs: undefined },
  ]);
});

test('bot messages with voice clips are still ignored', async (t) => {
  const ctx = await startTestServer({
    detectIntent: async () => AGENT_REPLY,
    transcribe: async () => 'hello',
    downloadFile: async () => Buffer.from('fake-audio-bytes'),
  });
  t.after(ctx.close);

  const payload = voicePayload({ eventId: 'Ev-bot-clip' });
  payload.event.bot_id = 'B1';
  await sendSlackRequest(ctx.baseUrl, payload);
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.downloadFile.length, 0);
  assert.equal(ctx.calls.transcribe.length, 0);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('Slack Drive picture uploads the real image file to the DM', async (t) => {
  const imageBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: 'Here is the newest picture in the "Hailey" folder: pic.jpg.',
        image: {
          filename: 'pic.jpg',
          title: 'pic.jpg',
          bytes: imageBytes,
          contentType: 'image/jpeg',
          link: 'https://drive.google.com/file/d/pic/view',
        },
      };
    },
  };
  const ctx = await startTestServer({ pictureService });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({
      eventId: 'Ev-pic-upload-1',
      text: 'i want a picture of hailey from my google drive',
    }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.uploadFile.length, 1);
  const upload = ctx.calls.uploadFile[0];
  assert.equal(upload.channel, 'D1');
  assert.equal(upload.threadTs, undefined);
  assert.equal(upload.filename, 'pic.jpg');
  assert.equal(upload.contentType, 'image/jpeg');
  assert.deepEqual(upload.content, imageBytes);
  assert.equal(
    upload.initialComment,
    'Here is the newest picture in the "Hailey" folder: pic.jpg.',
  );
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('Slack Drive picture upload failure falls back to the file link', async (t) => {
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: 'Here is the newest picture in the "Hailey" folder: pic.jpg.',
        image: {
          filename: 'pic.jpg',
          title: 'pic.jpg',
          bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          contentType: 'image/jpeg',
          link: 'https://drive.google.com/file/d/pic/view',
        },
      };
    },
  };
  const ctx = await startTestServer({
    pictureService,
    uploadFile: async () => {
      throw new Error('missing_scope');
    },
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({
      eventId: 'Ev-pic-upload-fail-1',
      text: 'i want a picture of hailey from my google drive',
    }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.uploadFile.length, 1);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.match(ctx.calls.postMessage[0].text, /I could not post the picture in Slack/);
  assert.match(
    ctx.calls.postMessage[0].text,
    /https:\/\/drive\.google\.com\/file\/d\/pic\/view/,
  );
});

test('Slack AI reply with a made-up URL is replaced by an honest line', async (t) => {
  const ctx = await startTestServer({
    ai: async () =>
      'Jeff Andrews is a director at Little Sprouts Child Care. See https://www.littlesproutsmn.com/team/jeff-andrews',
    urlFetch: async () => new Response('not found', { status: 404 }),
    urlLookup: async () => [{ address: '93.184.216.34' }],
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-fake-link-1', text: 'find a page about Jeff Andrews in Minnesota' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.urlFetch.length, 1);
  assert.equal(
    ctx.calls.urlFetch[0].url,
    'https://www.littlesproutsmn.com/team/jeff-andrews',
  );
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${NO_REAL_SOURCE_REPLY}`,
  );
  assert.doesNotMatch(ctx.calls.postMessage[0].text, /https?:\/\//);
});

test('Slack AI reply with a made-up Markdown image URL is replaced', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'Here is his photo: ![Jeff Andrews](https://www.savagefitnessmn.com/team/jeff-andrews.jpg)',
    urlFetch: async () => {
      throw new Error('domain does not resolve');
    },
    urlLookup: async () => {
      throw new Error('domain does not resolve');
    },
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-fake-image-1', text: 'who is Jeff Andrews' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${NO_REAL_SOURCE_REPLY}`,
  );
  assert.doesNotMatch(ctx.calls.postMessage[0].text, /savagefitnessmn/);
});

test('Slack AI reply with a real verified URL passes through', async (t) => {
  const verifiedUrl = 'https://example.com/people/jeff-andrews';
  const ctx = await startTestServer({
    ai: async () => `Here is the page: ${verifiedUrl}`,
    urlFetch: async () => new Response('ok', { status: 200 }),
    urlLookup: async () => [{ address: '93.184.216.34' }],
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-real-link-1', text: 'find a page about Jeff Andrews' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.urlFetch.length, 1);
  assert.equal(ctx.calls.urlFetch[0].url, verifiedUrl);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `Here is the page: ${verifiedUrl}`,
  );
});

test('help and commands questions get the real command list before Dialogflow', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: 'Generic help text.',
      isFallback: false,
    }),
    ai: async () => MODEL_REPLY,
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-help-1', text: 'What are the commands to open website' }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-help-2', text: 'help' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'D1',
      text: `${HELP_REPLY}`,
      threadTs: undefined,
    },
    {
      channel: 'D1',
      text: `${HELP_REPLY}`,
      threadTs: undefined,
    },
  ]);
});

test('passes recent thread messages to the model for follow-ups', async (t) => {
  const ctx = await startTestServer({
    detectIntentDetailed: async () => ({
      reply: FALLBACK_REPLY,
      isFallback: true,
    }),
    ai: async ({ text }) => `Answer to: ${text}`,
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    mentionPayload({ eventId: 'Ev-thread-1', text: '<@U0BOT> what is Docker?' }),
  );
  await sendSlackRequest(
    ctx.baseUrl,
    mentionPayload({ eventId: 'Ev-thread-2', text: '<@U0BOT> give an example' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 2);
  assert.deepEqual(ctx.calls.ai[1].history, [
    { role: 'user', text: 'what is Docker?' },
    { role: 'model', text: 'Answer to: what is Docker?' },
  ]);
  assert.deepEqual(ctx.calls.postMessage, [
    {
      channel: 'C1',
      text: 'Answer to: what is Docker?',
      threadTs: '1700000000.000200',
    },
    {
      channel: 'C1',
      text: 'Answer to: give an example',
      threadTs: '1700000000.000200',
    },
  ]);
});

test('Slack version questions answer from the running build before Dialogflow', async (t) => {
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
    detectIntentDetailed: async () => ({
      reply: 'I do not have information about the current update version.',
      isFallback: false,
    }),
    ai: async () => 'AI answer should not be used.',
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-version-1', text: 'what version are you' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'CASE11 bot v1.19.3.\nLive on Render, commit 0ed9b62.\nLatest change: The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
  );
});

test('Slack plural show pictures uploads up to three real images with one caption', async (t) => {
  const imageBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const caption =
    'Here are the newest pictures in the "Hailey" folder: a.jpg, b.jpg, c.jpg. More are in the folder.';
  const makeImage = (name) => ({
    filename: name,
    title: name,
    bytes: imageBytes,
    contentType: 'image/jpeg',
    link: `https://drive.google.com/file/d/${name}/view`,
  });
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: caption,
        images: [makeImage('a.jpg'), makeImage('b.jpg'), makeImage('c.jpg')],
      };
    },
  };
  const ctx = await startTestServer({ pictureService });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-pic-plural-1', text: 'show me pictures of hailey]' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntent.length, 0);
  assert.equal(ctx.calls.uploadFile.length, 3);
  assert.deepEqual(
    ctx.calls.uploadFile.map((upload) => upload.filename),
    ['a.jpg', 'b.jpg', 'c.jpg'],
  );
  for (const upload of ctx.calls.uploadFile) {
    assert.equal(upload.channel, 'D1');
    assert.deepEqual(upload.content, imageBytes);
  }
  assert.equal(ctx.calls.uploadFile[0].initialComment, caption);
  assert.equal(ctx.calls.uploadFile[1].initialComment, undefined);
  assert.equal(ctx.calls.uploadFile[2].initialComment, undefined);
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('Slack plural picture upload failure falls back to the file links', async (t) => {
  const caption =
    'Here are the newest pictures in the "Hailey" folder: a.jpg, b.jpg. More are in the folder.';
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: caption,
        images: [
          {
            filename: 'a.jpg',
            title: 'a.jpg',
            bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            contentType: 'image/jpeg',
            link: 'https://drive.google.com/file/d/a/view',
          },
          {
            filename: 'b.jpg',
            title: 'b.jpg',
            bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            contentType: 'image/jpeg',
            link: 'https://drive.google.com/file/d/b/view',
          },
        ],
      };
    },
  };
  const ctx = await startTestServer({
    pictureService,
    uploadFile: async () => {
      throw new Error('missing_scope');
    },
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-pic-plural-fail-1', text: 'show me pictures of hailey' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.uploadFile.length, 2);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.match(ctx.calls.postMessage[0].text, /I could not post the pictures in Slack/);
  assert.match(
    ctx.calls.postMessage[0].text,
    /https:\/\/drive\.google\.com\/file\/d\/a\/view/,
  );
  assert.match(
    ctx.calls.postMessage[0].text,
    /https:\/\/drive\.google\.com\/file\/d\/b\/view/,
  );
});

function webPictureFetchMock({ jpegBytes }) {
  const thumb =
    'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/George_Clooney_2016.jpg/1000px-George_Clooney_2016.jpg';
  const sourcePage =
    'https://commons.wikimedia.org/wiki/File:George_Clooney_2016.jpg';
  return async (url) => {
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
                  {
                    thumburl: thumb,
                    url: thumb,
                    descriptionurl: sourcePage,
                  },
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
}

test('Slack web picture request downloads and uploads a real image with a source caption', async (t) => {
  const jpegBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const ctx = await startTestServer({
    webPictureFetch: webPictureFetchMock({ jpegBytes }),
    detectIntentDetailed: async () => ({
      reply: 'Dialogflow should not be used.',
      isFallback: false,
    }),
    ai: async () => 'AI should not be used.',
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-web-pic-1', text: 'i need a picture of george clooney' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.uploadFile.length, 1);
  const upload = ctx.calls.uploadFile[0];
  assert.equal(upload.channel, 'D1');
  assert.equal(upload.filename, 'George_Clooney.jpg');
  assert.equal(upload.contentType, 'image/jpeg');
  assert.deepEqual(upload.content, jpegBytes);
  assert.equal(upload.initialComment, 'George Clooney, photo from Wikimedia Commons.');
  assert.equal(ctx.calls.postMessage.length, 0);
});

test('Slack web picture not found replies with an honest offer, not the project relay', async (t) => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return new Response(JSON.stringify({ query: { pages: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (value.startsWith('https://api.openverse.org/v1/images/')) {
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
  const ctx = await startTestServer({
    webPictureFetch: fetchImpl,
    detectIntentDetailed: async () => ({
      reply: 'Dialogflow should not be used.',
      isFallback: false,
    }),
    ai: async () => 'AI should not be used.',
  });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-web-pic-none-1', text: 'i need a picture of george clooney' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.uploadFile.length, 0);
  assert.equal(ctx.calls.detectIntentDetailed.length, 0);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.postMessage.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'I could not find a real photo of george clooney. I can check your Google Drive photos or make an AI picture instead.',
  );
  assert.doesNotMatch(ctx.calls.postMessage[0].text, /PROJECT REQUEST/);
});

test('Drive and contact picture path still runs before web photo search', async (t) => {
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a]);
  let webCalls = 0;
  const pictureService = {
    isPending: () => false,
    async handle() {
      return {
        handled: true,
        reply: 'Here is the newest picture in the "Hailey" folder: drive.jpg.',
        image: {
          filename: 'drive.jpg',
          title: 'drive.jpg',
          bytes: jpegBytes,
          contentType: 'image/jpeg',
          link: 'https://drive.google.com/file/d/drive/view',
        },
      };
    },
  };
  const webPictureService = {
    async handle() {
      webCalls += 1;
      return { handled: false, reply: '' };
    },
  };
  const ctx = await startTestServer({ pictureService, webPictureService });
  t.after(ctx.close);

  await sendSlackRequest(
    ctx.baseUrl,
    dmPayload({ eventId: 'Ev-web-pic-order-1', text: 'i need a picture of hailey' }),
  );
  await ctx.app.locals.waitForIdle();

  assert.equal(webCalls, 0);
  assert.equal(ctx.calls.uploadFile.length, 1);
  assert.equal(ctx.calls.uploadFile[0].filename, 'drive.jpg');
  assert.equal(ctx.calls.postMessage.length, 0);
});
