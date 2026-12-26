import assert from 'node:assert/strict';
import test from 'node:test';

import { downloadSlackFile, verifySlackSignature } from '../src/slack.js';
import {
  audioFilename,
  audioMimeType,
  AUDIO_FAILURE_REPLY,
  createTranscriptionService,
  DEFAULT_TRANSCRIPTION_MODEL,
  GROQ_TRANSCRIPTION_URL,
  isSupportedAudioFile,
  MAX_AUDIO_BYTES,
} from '../src/transcribe.js';

test('transcribe posts multipart audio to Groq Whisper with the key in a header', async () => {
  const requests = [];
  const service = createTranscriptionService({
    apiKey: 'test-groq-key',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ text: '  what time is it  ' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const text = await service.transcribe({
    audio: Buffer.from('fake-audio-bytes'),
    mimeType: 'audio/webm',
    filename: 'clip.webm',
  });

  assert.equal(text, 'what time is it');
  assert.equal(service.model, DEFAULT_TRANSCRIPTION_MODEL);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, GROQ_TRANSCRIPTION_URL);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(
    requests[0].init.headers.Authorization,
    'Bearer test-groq-key',
  );
  assert.equal(requests[0].init.headers['Content-Type'], undefined);
  assert.equal(requests[0].init.signal instanceof AbortSignal, true);

  const form = requests[0].init.body;
  assert.equal(form instanceof FormData, true);
  assert.equal(form.get('model'), DEFAULT_TRANSCRIPTION_MODEL);
  assert.equal(form.get('response_format'), 'json');
  const file = form.get('file');
  assert.equal(file.name, 'clip.webm');
  assert.equal(file.type, 'audio/webm');
  assert.equal(Buffer.from(await file.arrayBuffer()).toString(), 'fake-audio-bytes');
  assert.doesNotMatch(String(requests[0].url), /test-groq-key/);
});

test('transcribe rejects missing keys, empty audio, HTTP errors, and empty text', async () => {
  assert.throws(
    () => createTranscriptionService({ apiKey: '   ' }),
    /A Groq API key is required/,
  );

  const httpError = createTranscriptionService({
    apiKey: 'test-groq-key',
    fetchImpl: async () => new Response('denied', { status: 401 }),
  });
  await assert.rejects(
    httpError.transcribe({ audio: Buffer.from('x') }),
    /Groq transcription returned HTTP 401/,
  );

  const emptyText = createTranscriptionService({
    apiKey: 'test-groq-key',
    fetchImpl: async () =>
      new Response(JSON.stringify({ text: '   ' }), { status: 200 }),
  });
  await assert.rejects(
    emptyText.transcribe({ audio: Buffer.from('x') }),
    /Groq transcription returned no text/,
  );

  const service = createTranscriptionService({ apiKey: 'test-groq-key' });
  await assert.rejects(
    service.transcribe({ audio: Buffer.alloc(0) }),
    /Audio data must not be empty/,
  );
  await assert.rejects(
    service.transcribe({ audio: Buffer.alloc(MAX_AUDIO_BYTES + 1) }),
    /Audio file is too large/,
  );
});

test('audio file helpers detect Slack voice clips and unsupported files', () => {
  for (const mimetype of [
    'audio/mp4',
    'audio/webm',
    'audio/ogg',
    'audio/mpeg',
    'audio/wav',
  ]) {
    assert.equal(isSupportedAudioFile({ mimetype }), true, mimetype);
  }
  assert.equal(isSupportedAudioFile({ mode: 'voice', mimetype: '' }), true);
  assert.equal(isSupportedAudioFile({ mimetype: 'audio/flac' }), false);
  assert.equal(isSupportedAudioFile({ mimetype: 'image/png' }), false);
  assert.equal(isSupportedAudioFile(null), false);

  assert.equal(audioFilename({ mimetype: 'audio/mp4', name: 'clip one' }), 'clip_one');
  assert.equal(audioFilename({ mimetype: 'audio/webm' }), 'audio.webm');
  assert.equal(audioMimeType({ mimetype: 'audio/ogg' }), 'audio/ogg');
  assert.match(AUDIO_FAILURE_REPLY, /type/i);
});

test('downloadSlackFile uses the bot token and enforces host and size limits', async () => {
  const requests = [];
  const bytes = await downloadSlackFile({
    token: 'test-slack-token',
    url: 'https://files.slack.com/files-pri/T1-F1/audio.webm',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response('audio-bytes', {
        status: 200,
        headers: { 'content-length': '11' },
      });
    },
  });

  assert.equal(bytes.toString(), 'audio-bytes');
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].init.headers.Authorization,
    'Bearer test-slack-token',
  );
  assert.equal(requests[0].init.redirect, 'manual');
  assert.doesNotMatch(requests[0].url, /test-slack-token/);

  await assert.rejects(
    downloadSlackFile({
      token: 'test-slack-token',
      url: 'https://example.com/audio.webm',
      fetchImpl: async () => new Response('nope'),
    }),
    /unexpected file URL/,
  );

  await assert.rejects(
    downloadSlackFile({
      token: 'test-slack-token',
      url: 'https://files.slack.com/audio.webm',
      maxBytes: 4,
      fetchImpl: async () => new Response('too-big-audio'),
    }),
    /too large/,
  );

  await assert.rejects(
    downloadSlackFile({
      token: 'test-slack-token',
      url: 'https://files.slack.com/audio.webm',
      fetchImpl: async () => new Response('denied', { status: 403 }),
    }),
    /HTTP 403/,
  );

  // Existing signing helper is still exported from slack.js.
  assert.equal(typeof verifySlackSignature, 'function');
});
