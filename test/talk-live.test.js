import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import {
  createConversationMemory,
  DIALOGFLOW_ERROR_REPLY,
  processSlackEvent,
} from '../src/bot.js';
import { HELP_REPLY } from '../src/help.js';
import { postSlackMessage, uploadSlackFile } from '../src/slack.js';
import {
  buildTalkLiveUrl,
  TALK_LIVE_LABEL,
  talkLiveBlocks,
} from '../src/talk-live.js';
import {
  deriveVoiceToken,
  renderTalkHandoff,
  WIDGET_START_LINE,
} from '../src/voice-web.js';

const SIGNING_SECRET = 'test-signing-secret';
const VOICE_TOKEN = 'test-voice-token';
const OWNER = 'UCPJ17CKW';
const DM_CHANNEL = 'D0B2JMUH43B';
const BASE = 'https://slack-bot-luu5.onrender.com';
const TALK_LIVE_URL = 'case11voice://talk';
const silentLogger = { error() {}, warn() {}, log() {} };

function dmEvent(
  text,
  { channel = DM_CHANNEL, user = OWNER, threadTs, eventId = 'Ev-tl-1' } = {},
) {
  return {
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'message',
      channel_type: 'im',
      channel,
      user,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      text,
      ts: '1700000000.000100',
    },
  };
}

function channelEvent(text, { user = OWNER } = {}) {
  return {
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev-tl-channel',
    event: {
      type: 'app_mention',
      channel: 'C1',
      user,
      text: `<@U0BOT> ${text}`,
      ts: '1700000000.000100',
    },
  };
}

function makeContext(overrides = {}) {
  const calls = { postMessage: [], uploadFile: [], speech: [] };
  const dialogflow = overrides.dialogflow ?? {
    async detectIntentDetailed() {
      return {
        reply: 'It is 2:05 PM in Minneapolis.',
        isFallback: false,
        intentName: 'Time',
        confidence: 1,
      };
    },
    async detectIntent() {
      return 'It is 2:05 PM in Minneapolis.';
    },
    async synthesizeVoice() {
      return {
        audio: Buffer.from('ID3agent-mp3'),
        mimeType: 'audio/mpeg',
        filename: 'reply.mp3',
      };
    },
  };
  const context = {
    dialogflow,
    memory: createConversationMemory(),
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    uploadFile: async (file) => {
      calls.uploadFile.push(file);
    },
    speech: {
      async speak(text) {
        calls.speech.push(text);
        return {
          audio: Buffer.from('RIFF....WAVEaudio'),
          mimeType: 'audio/wav',
          filename: 'reply.wav',
        };
      },
    },
    talkLiveUrl: TALK_LIVE_URL,
    talkLiveUserId: OWNER,
    logger: silentLogger,
    ...overrides,
  };
  return { calls, context };
}

function signRequest(rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  return { timestamp: String(timestamp), signature };
}

test('Talk live URL is the one custom link for Windows and Android', () => {
  assert.equal(
    buildTalkLiveUrl({ baseUrl: `${BASE}/`, token: 'abc123' }),
    'case11voice://talk',
  );
  assert.equal(buildTalkLiveUrl({ token: '' }), 'case11voice://talk');
  assert.equal(buildTalkLiveUrl(), 'case11voice://talk');
});

test('talkLiveBlocks keeps the reply text and adds the Talk live URL button', () => {
  const blocks = talkLiveBlocks(TALK_LIVE_URL, { text: 'Hello Mike.' });
  assert.deepEqual(blocks, [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: 'Hello Mike.' },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'talk_live',
          text: { type: 'plain_text', text: TALK_LIVE_LABEL, emoji: false },
          url: TALK_LIVE_URL,
        },
      ],
    },
  ]);
  assert.equal(TALK_LIVE_LABEL, 'Talk live');
  assert.equal(talkLiveBlocks(''), undefined);
});

test('Talk live handoff checks the local widget and never shows the big voice page', () => {
  const html = renderTalkHandoff('meta-key');
  assert.equal(WIDGET_START_LINE, 'Start the CASE11 voice widget on your PC, then tap Talk live again.');
  assert.match(html, /Start the CASE11 voice widget on your PC, then tap Talk live again\./);
  assert.match(html, /127\.0\.0\.1/);
  assert.match(html, /47832/);
  assert.match(html, /\/ping/);
  assert.match(html, /\/open/);
  assert.match(html, /window\.location\.replace/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.doesNotMatch(html, /id="micBtn"/);
  assert.doesNotMatch(html, /\/voice\?/);
  assert.doesNotMatch(html, /SpeechRecognition|MediaRecorder/);
});

test('deriveVoiceToken is stable for one signing secret and differs for another', () => {
  const first = deriveVoiceToken('secret-one');
  const again = deriveVoiceToken('secret-one');
  const other = deriveVoiceToken('secret-two');
  assert.equal(first, again);
  assert.notEqual(first, other);
  assert.match(first, /^[a-f0-9]{64}$/);
});

test('postSlackMessage sends Block Kit blocks with the plain text fallback', async () => {
  const requests = [];
  const blocks = talkLiveBlocks(TALK_LIVE_URL, { text: 'Hello Mike.' });
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ ok: true, channel: DM_CHANNEL, ts: '1.2' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  await postSlackMessage({
    token: 'xoxb-test-token',
    channel: DM_CHANNEL,
    text: 'Hello Mike.',
    blocks,
    fetchImpl,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://slack.com/api/chat.postMessage');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    channel: DM_CHANNEL,
    text: 'Hello Mike.',
    blocks,
  });
});

test('uploadSlackFile sends blocks instead of initial_comment for voice clips', async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    if (url === 'https://slack.com/api/files.getUploadURLExternal') {
      return new Response(
        JSON.stringify({
          ok: true,
          upload_url: 'https://files.slack.com/upload/v1/abc',
          file_id: 'F123',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://files.slack.com/upload/v1/abc') {
      return new Response('', { status: 200 });
    }
    if (url === 'https://slack.com/api/files.completeUploadExternal') {
      return new Response(
        JSON.stringify({ ok: true, files: [{ id: 'F123' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('unexpected', { status: 500 });
  };
  const blocks = talkLiveBlocks(TALK_LIVE_URL, { text: 'Voice clip of my last reply.' });
  await uploadSlackFile({
    token: 'xoxb-test-token',
    channel: DM_CHANNEL,
    filename: 'reply.mp3',
    title: 'Voice reply',
    content: Buffer.from('ID3fake'),
    contentType: 'audio/mpeg',
    initialComment: 'Voice clip of my last reply.',
    blocks,
    fetchImpl,
  });
  const complete = JSON.parse(requests[2].init.body);
  assert.deepEqual(complete.files, [{ id: 'F123', title: 'Voice reply' }]);
  assert.equal(complete.channel_id, DM_CHANNEL);
  assert.deepEqual(complete.blocks, blocks);
  assert.equal(complete.initial_comment, undefined);
});

test('a Mike DM text reply gets the Talk live button with the voice key', async () => {
  const { calls, context } = makeContext();
  await processSlackEvent(dmEvent('what time is it'), context);

  assert.equal(calls.postMessage.length, 1);
  const message = calls.postMessage[0];
  assert.equal(message.channel, DM_CHANNEL);
  assert.equal(message.text, 'It is 2:05 PM in Minneapolis.');
  assert.equal(message.blocks[0].type, 'section');
  assert.equal(message.blocks[0].text.text, message.text);
  const actions = message.blocks[1];
  assert.equal(actions.type, 'actions');
  const button = actions.elements[0];
  assert.equal(button.type, 'button');
  assert.equal(button.text.text, 'Talk live');
  assert.equal(button.url, TALK_LIVE_URL);
  assert.equal(button.url, 'case11voice://talk');
});

test('the Talk live button stays off channels, threads, other users, help, and errors', async () => {
  const cases = [];

  let entry = makeContext();
  await processSlackEvent(channelEvent('what time is it'), entry.context);
  cases.push(['channel', entry.calls.postMessage[0]]);

  entry = makeContext();
  await processSlackEvent(
    dmEvent('what time is it', { threadTs: '1700000000.000001' }),
    entry.context,
  );
  cases.push(['thread', entry.calls.postMessage[0]]);

  entry = makeContext();
  await processSlackEvent(dmEvent('what time is it', { user: 'UOTHER' }), entry.context);
  cases.push(['other user', entry.calls.postMessage[0]]);

  entry = makeContext();
  await processSlackEvent(dmEvent('help'), entry.context);
  assert.equal(
    entry.calls.postMessage[0].text,
    `${HELP_REPLY}`,
  );
  cases.push(['help', entry.calls.postMessage[0]]);

  entry = makeContext({
    dialogflow: {
      async detectIntentDetailed() {
        throw new Error('mock Dialogflow outage');
      },
    },
  });
  await processSlackEvent(dmEvent('what time is it'), entry.context);
  assert.equal(
    entry.calls.postMessage[0].text,
    `${DIALOGFLOW_ERROR_REPLY}`,
  );
  cases.push(['error', entry.calls.postMessage[0]]);

  for (const [label, message] of cases) {
    assert.equal(message.blocks, undefined, label);
  }
});

test('voice clip replies to Mike keep the Talk live button on the uploaded file', async () => {
  const { calls, context } = makeContext();
  await processSlackEvent(dmEvent('what time is it'), context);
  await processSlackEvent(dmEvent('say that out loud'), context);
  await processSlackEvent(dmEvent('say hello out loud'), context);
  await processSlackEvent(dmEvent('what time is it out loud'), context);

  assert.equal(calls.uploadFile.length, 3);
  for (const [index, expectedText] of [
    'Voice clip of my last reply.',
    'Voice clip.',
    'It is 2:05 PM in Minneapolis.',
  ].entries()) {
    const upload = calls.uploadFile[index];
    assert.equal(upload.channel, DM_CHANNEL);
    assert.equal(upload.initialComment, undefined);
    assert.equal(upload.blocks[0].type, 'section');
    assert.equal(upload.blocks[0].text.text, expectedText);
    assert.equal(upload.blocks[1].type, 'actions');
    assert.equal(upload.blocks[1].elements[0].text.text, 'Talk live');
    assert.equal(upload.blocks[1].elements[0].url, TALK_LIVE_URL);
  }
});

test('the signed Slack webhook path builds the live button from the voice token', async (t) => {
  const posted = [];
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: {
      async detectIntent() {
        return 'Hello Mike.';
      },
      async detectIntentDetailed() {
        return { reply: 'Hello Mike.', isFallback: false, intentName: 'Greeting', confidence: 1 };
      },
    },
    postMessage: async (message) => {
      posted.push(message);
    },
    voiceToken: VOICE_TOKEN,
    talkLive: { baseUrl: BASE, ownerSlackUserId: OWNER },
    webhookOptions: {
      weatherLookup: async () => {
        throw new Error('weather is offline in this test');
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

  const rawBody = JSON.stringify(dmEvent('hello'));
  const { timestamp, signature } = signRequest(rawBody);
  const response = await fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': signature,
    },
    body: rawBody,
  });
  assert.equal(response.status, 200);
  await app.locals.waitForIdle();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, 'Hello Mike.');
  const button = posted[0].blocks[1].elements[0];
  assert.equal(button.text.text, 'Talk live');
  assert.equal(button.url, 'case11voice://talk');

  const launcher = await fetch(`${baseUrl}/voice/open`);
  assert.equal(launcher.status, 200);
  const launcherHtml = await launcher.text();
  assert.match(launcherHtml, /Start the CASE11 voice widget on your PC, then tap Talk live again\./);
  assert.match(launcherHtml, /127\.0\.0\.1/);
  assert.match(launcherHtml, /\/ping/);
  assert.doesNotMatch(launcherHtml, /\/voice\?/);
  assert.doesNotMatch(launcherHtml, /id="micBtn"/);

  const alias = await fetch(`${baseUrl}/talk/live`);
  assert.equal(alias.status, 200);
  assert.match(await alias.text(), /127\.0\.0\.1/);

  const voice = await fetch(`${baseUrl}/voice`);
  assert.equal(voice.status, 410);
  const voiceHtml = await voice.text();
  assert.match(voiceHtml, /Use the Talk live button in Slack\./);
  assert.doesNotMatch(voiceHtml, /id="micBtn"/);
});
