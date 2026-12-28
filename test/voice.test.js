import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createConversationMemory,
  extractSlackMessage,
  processSlackEvent,
} from '../src/bot.js';
import { uploadSlackFile } from '../src/slack.js';
import { SPEECH_UNAVAILABLE_REPLY } from '../src/speech.js';
import {
  parseVoiceRequest,
  sendVoiceClip,
  stripVoiceSuffix,
  VOICE_NO_REPLY_TO_READ,
  VOICE_UPLOAD_FAILED_REPLY,
} from '../src/voice.js';

const silentLogger = { error() {}, warn() {}, log() {} };

function dmEvent(text, { channel = 'D1', eventId = 'Ev-1' } = {}) {
  return {
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'message',
      channel_type: 'im',
      channel,
      user: 'U1',
      text,
      ts: '1700000000.000100',
    },
  };
}

function fakeSpeech(overrides = {}) {
  const calls = [];
  return {
    calls,
    async speak(text) {
      calls.push(text);
      if (overrides.fail) {
        throw new Error('mock speech outage');
      }
      return {
        audio: Buffer.from('RIFF....WAVEfake-audio'),
        mimeType: 'audio/wav',
        filename: 'reply.wav',
        provider: 'gemini',
      };
    },
  };
}

test('parseVoiceRequest finds read-aloud commands and text to say', () => {
  for (const phrase of [
    'say that out loud',
    'Say that out loud!',
    'read that out loud',
    'say it aloud',
    'read this out loud',
    'say out loud',
    'read that',
    'say that',
    'send a voice clip',
    'voice reply',
  ]) {
    assert.deepEqual(parseVoiceRequest(phrase), { mode: 'last' }, phrase);
  }

  assert.deepEqual(parseVoiceRequest('say hello out loud'), {
    mode: 'text',
    text: 'hello',
  });
  assert.deepEqual(parseVoiceRequest('read this out loud: good morning'), {
    mode: 'text',
    text: 'good morning',
  });
  assert.deepEqual(parseVoiceRequest('say "the train is late"'), {
    mode: 'text',
    text: 'the train is late',
  });

  for (const phrase of [
    'play z100 chicago',
    'iheart z100',
    'open example.com',
    'what time is it',
    'say hello',
    'hello',
  ]) {
    assert.equal(parseVoiceRequest(phrase), null, phrase);
  }
});

test('stripVoiceSuffix turns a trailing out loud into a voice request', () => {
  assert.deepEqual(stripVoiceSuffix('what time is it out loud'), {
    text: 'what time is it',
    voice: true,
  });
  assert.deepEqual(stripVoiceSuffix('open example.com aloud'), {
    text: 'open example.com',
    voice: true,
  });
  assert.deepEqual(stripVoiceSuffix('hello'), { text: 'hello', voice: false });
  assert.deepEqual(stripVoiceSuffix('out loud'), { text: 'out loud', voice: false });
});

test('uploadSlackFile uses the three-step Slack upload and shares in the channel', async () => {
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
        JSON.stringify({ ok: true, files: [{ id: 'F123', title: 'Voice reply' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('unexpected', { status: 500 });
  };

  const audio = Buffer.from('ID3fake-mp3-bytes');
  const result = await uploadSlackFile({
    token: 'xoxb-test-token',
    channel: 'D1',
    threadTs: '1700000000.000200',
    filename: 'reply.mp3',
    title: 'Voice reply',
    content: audio,
    contentType: 'audio/mpeg',
    initialComment: 'Here is your clip.',
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(requests.length, 3);

  const [start, upload, complete] = requests;
  assert.equal(start.url, 'https://slack.com/api/files.getUploadURLExternal');
  assert.equal(start.init.method, 'POST');
  assert.equal(start.init.headers.Authorization, 'Bearer xoxb-test-token');
  const params = new URLSearchParams(start.init.body);
  assert.equal(params.get('filename'), 'reply.mp3');
  assert.equal(params.get('length'), String(audio.length));

  assert.equal(upload.url, 'https://files.slack.com/upload/v1/abc');
  assert.equal(upload.init.method, 'POST');
  assert.equal(upload.init.headers['Content-Type'], 'audio/mpeg');
  assert.deepEqual(Buffer.from(upload.init.body), audio);
  assert.equal(upload.init.headers.Authorization, undefined);

  assert.equal(complete.url, 'https://slack.com/api/files.completeUploadExternal');
  assert.equal(complete.init.headers.Authorization, 'Bearer xoxb-test-token');
  assert.deepEqual(JSON.parse(complete.init.body), {
    files: [{ id: 'F123', title: 'Voice reply' }],
    channel_id: 'D1',
    thread_ts: '1700000000.000200',
    initial_comment: 'Here is your clip.',
  });
});

test('uploadSlackFile rejects bad responses and non-Slack upload URLs', async () => {
  const noOk = async () =>
    new Response(JSON.stringify({ ok: false, error: 'missing_scope' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  await assert.rejects(
    uploadSlackFile({
      token: 't',
      channel: 'D1',
      filename: 'a.mp3',
      content: Buffer.from('x'),
      fetchImpl: noOk,
    }),
    /files\.getUploadURLExternal failed: missing_scope/,
  );

  const evilUrl = async () =>
    new Response(
      JSON.stringify({ ok: true, upload_url: 'https://evil.example/upload', file_id: 'F1' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  await assert.rejects(
    uploadSlackFile({
      token: 't',
      channel: 'D1',
      filename: 'a.mp3',
      content: Buffer.from('x'),
      fetchImpl: evilUrl,
    }),
    /unexpected upload URL/,
  );

  await assert.rejects(
    uploadSlackFile({
      token: 't',
      channel: 'D1',
      filename: 'a.mp3',
      content: Buffer.alloc(0),
      fetchImpl: noOk,
    }),
    /at least one byte/,
  );
});

test('sendVoiceClip posts the clip, or plain text when speech or upload fails', async () => {
  const posted = [];
  const uploads = [];
  const postMessage = async (message) => {
    posted.push(message);
  };
  const uploadFile = async (file) => {
    uploads.push(file);
  };
  const speech = fakeSpeech();

  const sent = await sendVoiceClip({
    speech,
    uploadFile,
    postMessage,
    channel: 'D1',
    threadTs: 'T1',
    text: 'Hello there.',
    comment: 'Voice clip.',
    logger: silentLogger,
  });
  assert.equal(sent, 'file');
  assert.equal(posted.length, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].channel, 'D1');
  assert.equal(uploads[0].threadTs, 'T1');
  assert.equal(uploads[0].filename, 'reply.wav');
  assert.equal(uploads[0].contentType, 'audio/wav');
  assert.equal(uploads[0].initialComment, 'Voice clip.');
  assert.equal(uploads[0].title, 'Voice reply');
  assert.ok(Buffer.isBuffer(uploads[0].content));

  const failingSpeech = fakeSpeech({ fail: true });
  const unavailable = await sendVoiceClip({
    speech: failingSpeech,
    uploadFile,
    postMessage,
    channel: 'D1',
    threadTs: undefined,
    text: 'Hello there.',
    logger: silentLogger,
  });
  assert.equal(unavailable, 'unavailable');
  assert.equal(uploads.length, 1);
  assert.equal(
    posted[0].text,
    `${SPEECH_UNAVAILABLE_REPLY}\n\nHello there.`,
  );

  const failingUpload = async () => {
    throw new Error('missing_scope');
  };
  const uploadFailed = await sendVoiceClip({
    speech,
    uploadFile: failingUpload,
    postMessage,
    channel: 'D1',
    threadTs: undefined,
    text: 'Hello there.',
    logger: silentLogger,
  });
  assert.equal(uploadFailed, 'uploadFailed');
  assert.equal(
    posted[1].text,
    `${VOICE_UPLOAD_FAILED_REPLY}\n\nHello there.`,
  );
});

test('sendVoiceClip uses the Dialogflow agent voice first and falls back to speech', async () => {
  const uploads = [];
  const posted = [];
  const spoken = [];
  const agentAudio = Buffer.from('ID3agent-mp3');
  const calls = [];
  const synthesizeVoice = async (text) => {
    calls.push(text);
    return { audio: agentAudio, mimeType: 'audio/mpeg', filename: 'reply.mp3' };
  };
  const speech = {
    async speak(text) {
      spoken.push(text);
      return { audio: Buffer.from('wav'), mimeType: 'audio/wav', filename: 'reply.wav' };
    },
  };

  const sent = await sendVoiceClip({
    speech,
    synthesizeVoice,
    uploadFile: async (file) => {
      uploads.push(file);
    },
    postMessage: async (message) => {
      posted.push(message);
    },
    channel: 'D1',
    threadTs: 'T1',
    text: 'Hello there.',
    comment: 'Voice clip.',
    logger: silentLogger,
  });
  assert.equal(sent, 'file');
  assert.deepEqual(calls, ['Hello there.']);
  assert.equal(spoken.length, 0);
  assert.equal(posted.length, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].filename, 'reply.mp3');
  assert.equal(uploads[0].contentType, 'audio/mpeg');
  assert.deepEqual(uploads[0].content, agentAudio);

  // When Dialogflow fails, the old speech path still makes the clip.
  const fallback = await sendVoiceClip({
    speech,
    synthesizeVoice: async () => null,
    uploadFile: async (file) => {
      uploads.push(file);
    },
    postMessage: async (message) => {
      posted.push(message);
    },
    channel: 'D1',
    text: 'Second line.',
    logger: silentLogger,
  });
  assert.equal(fallback, 'file');
  assert.deepEqual(spoken, ['Second line.']);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].filename, 'reply.wav');
  assert.equal(uploads[1].contentType, 'audio/wav');
});

test('processSlackEvent uses the Dialogflow agent voice for Slack voice replies', async () => {
  const uploads = [];
  const posted = [];
  const spoken = [];
  const synthCalls = [];
  const memory = createConversationMemory();
  const shared = {
    dialogflow: {
      async detectIntentDetailed() {
        return { reply: 'Hello from the model.', isFallback: true };
      },
      async synthesizeVoice(text) {
        synthCalls.push(text);
        return {
          audio: Buffer.from('ID3agent-mp3'),
          mimeType: 'audio/mpeg',
          filename: 'reply.mp3',
        };
      },
    },
    ai: {
      async generateReply() {
        return 'It is 2:05 PM in Minneapolis.';
      },
    },
    memory,
    postMessage: async (message) => {
      posted.push(message);
    },
    uploadFile: async (file) => {
      uploads.push(file);
    },
    speech: {
      async speak(text) {
        spoken.push(text);
        return { audio: Buffer.from('wav'), mimeType: 'audio/wav', filename: 'reply.wav' };
      },
    },
    logger: silentLogger,
  };

  await processSlackEvent(dmEvent('what time is it?'), shared);
  await processSlackEvent(dmEvent('say that out loud'), shared);

  assert.equal(posted.length, 1);
  assert.equal(
    posted[0].text,
    'It is 2:05 PM in Minneapolis.',
  );
  assert.deepEqual(synthCalls, ['It is 2:05 PM in Minneapolis.']);
  assert.equal(spoken.length, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].filename, 'reply.mp3');
  assert.equal(uploads[0].contentType, 'audio/mpeg');
  assert.deepEqual(uploads[0].content, Buffer.from('ID3agent-mp3'));
  assert.equal(uploads[0].initialComment, 'Voice clip of my last reply.');
});

test('processSlackEvent reads the last reply out loud as an audio file in the same conversation', async () => {
  const posted = [];
  const uploads = [];
  const spoken = [];
  const memory = createConversationMemory();
  const shared = {
    dialogflow: {
      async detectIntentDetailed() {
        return { reply: 'I am a fallback.', isFallback: true };
      },
    },
    ai: {
      async generateReply() {
        return 'It is 2:05 PM in Chicago.';
      },
    },
    memory,
    postMessage: async (message) => {
      posted.push(message);
    },
    uploadFile: async (file) => {
      uploads.push(file);
    },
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
    logger: silentLogger,
  };

  await processSlackEvent(dmEvent('what time is it?'), shared);
  assert.equal(posted.length, 1);
  assert.equal(
    posted[0].text,
    'It is 2:05 PM in Chicago.',
  );

  await processSlackEvent(dmEvent('say that out loud'), shared);
  assert.equal(posted.length, 1);
  assert.equal(spoken.at(-1), 'It is 2:05 PM in Chicago.');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].channel, 'D1');
  assert.equal(uploads[0].threadTs, undefined);
  assert.equal(uploads[0].filename, 'reply.wav');
  assert.equal(uploads[0].initialComment, 'Voice clip of my last reply.');

  // A channel thread keeps the clip in the same thread.
  await processSlackEvent(
    {
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'Ev-2',
      event: {
        type: 'app_mention',
        channel: 'C1',
        user: 'U1',
        text: '<@U0BOT> what time is it out loud',
        ts: '1700000001.000100',
      },
    },
    shared,
  );
  assert.equal(posted.length, 1);
  assert.equal(spoken.at(-1), 'It is 2:05 PM in Chicago.');
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].channel, 'C1');
  assert.equal(uploads[1].threadTs, '1700000001.000100');
  assert.equal(
    uploads[1].initialComment,
    'It is 2:05 PM in Chicago.',
  );
});

test('voice commands ask for a reply first and fall back to text when speech is off', async () => {
  const posted = [];
  const uploads = [];
  const memory = createConversationMemory();
  const dialogflow = {
    async detectIntent() {
      return 'Agent reply.';
    },
  };
  const postMessage = async (message) => {
    posted.push(message);
  };
  const uploadFile = async (file) => {
    uploads.push(file);
  };

  // Nothing has been said yet in this DM.
  await processSlackEvent(dmEvent('say that out loud'), {
    dialogflow,
    memory,
    postMessage,
    uploadFile,
    logger: silentLogger,
  });
  assert.equal(posted[0].text, VOICE_NO_REPLY_TO_READ);
  assert.equal(uploads.length, 0);

  // Speech service missing: say so plainly and still show the words.
  await processSlackEvent(dmEvent('say hello out loud'), {
    dialogflow,
    memory,
    postMessage,
    uploadFile,
    logger: silentLogger,
  });
  assert.equal(uploads.length, 0);
  assert.equal(
    posted[1].text,
    `${SPEECH_UNAVAILABLE_REPLY}\n\nhello`,
  );
});

test('extractSlackMessage still returns the voice phrase as plain text for the handler', () => {
  const message = extractSlackMessage(dmEvent('say that out loud'));
  assert.equal(message.text, 'say that out loud');
  assert.equal(message.channel, 'D1');
});
