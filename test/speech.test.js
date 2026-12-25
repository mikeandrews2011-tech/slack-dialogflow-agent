import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildGeminiTtsRequest,
  buildTranslateTtsRequests,
  createSpeech,
  prepareSpeechText,
  SPEECH_MAX_CHARS,
  SPEECH_UNAVAILABLE_REPLY,
  SpeechError,
  wrapPcmAsWav,
} from '../src/speech.js';

const silentLogger = { error() {}, warn() {}, log() {} };

function wavBytes(size = 64) {
  const buffer = Buffer.alloc(size);
  buffer.write('RIFF', 0, 'ascii');
  buffer.write('WAVE', 8, 'ascii');
  return buffer;
}

function geminiAudioResponse(audio, mimeType = 'audio/wav') {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: Buffer.from(audio).toString('base64'),
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('prepareSpeechText cleans Slack markup and caps the text at 600 chars', () => {
  const cleaned = prepareSpeechText(
    'Try <https://www.iheart.com/live/z100-1469/|Z100> and see https://example.com/secret <@U123> &amp; more.',
  );
  assert.equal(cleaned, 'Try Z100 and see & more.');

  const long = `Word ${'word '.repeat(200)}`;
  const spoken = prepareSpeechText(long);
  assert.ok(spoken.length <= SPEECH_MAX_CHARS);
  assert.match(spoken, /^Word word word/);
  assert.ok(!spoken.endsWith(' '));
  assert.equal(prepareSpeechText('   '), '');
});

test('buildGeminiTtsRequest sends text and asks for audio with the key in a header', () => {
  const request = buildGeminiTtsRequest({
    apiKey: 'test-gemini-key',
    model: 'gemini-3.8-flash-lite-tts',
    text: 'Hello there.',
    voice: 'Kore',
  });

  assert.equal(
    request.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent',
  );
  assert.equal(request.headers['x-goog-api-key'], 'test-gemini-key');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.deepEqual(request.body.contents, [
    { role: 'user', parts: [{ text: 'Hello there.' }] },
  ]);
  assert.deepEqual(request.body.generationConfig, {
    responseModalities: ['AUDIO'],
    speechConfig: { voiceConfig: { voice: 'Kore' } },
  });
  assert.ok(!request.url.includes('test-gemini-key'));

  assert.throws(
    () => buildGeminiTtsRequest({ apiKey: '   ', text: 'hi' }),
    /Gemini API key is required/,
  );
});

test('createSpeech uses Gemini TTS first and returns a WAV clip', async () => {
  const requests = [];
  const speech = createSpeech({
    geminiApiKey: 'test-gemini-key',
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, init });
      return geminiAudioResponse(wavBytes());
    },
    logger: silentLogger,
  });

  const clip = await speech.speak('Hello from the bot.');

  assert.equal(clip.provider, 'gemini');
  assert.equal(clip.mimeType, 'audio/wav');
  assert.equal(clip.filename, 'reply.wav');
  assert.equal(clip.audio.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(
    requests[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent',
  );
  assert.equal(
    requests[0].init.headers['x-goog-api-key'],
    'test-gemini-key',
  );
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.contents[0].parts[0].text, 'Hello from the bot.');
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
});

test('createSpeech falls back to Google Translate TTS when Gemini TTS is unavailable', async () => {
  const requests = [];
  const speech = createSpeech({
    geminiApiKey: 'test-gemini-key',
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, init });
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response('model not found', { status: 404 });
      }
      const q = new URL(url).searchParams.get('q');
      const audio = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0, 0, 0, 0, 0, 0, 0]),
        Buffer.from(`MP3:${q}`),
      ]);
      return new Response(audio, {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    },
    logger: silentLogger,
  });

  const longText = `${'This is a sentence for the voice clip. '.repeat(8)}End.`;
  const clip = await speech.speak(longText);

  assert.equal(clip.provider, 'translate');
  assert.equal(clip.mimeType, 'audio/mpeg');
  assert.equal(clip.filename, 'reply.mp3');

  const geminiCalls = requests.filter((req) =>
    req.url.includes('generativelanguage.googleapis.com'),
  );
  assert.equal(geminiCalls.length, 1);

  const translateCalls = requests.filter((req) =>
    req.url.includes('translate.google.com/translate_tts'),
  );
  assert.ok(translateCalls.length >= 2);
  for (const call of translateCalls) {
    const url = new URL(call.url);
    assert.equal(url.searchParams.get('client'), 'tw-ob');
    assert.equal(url.searchParams.get('tl'), 'en');
    assert.equal(url.searchParams.get('ie'), 'UTF-8');
    assert.ok((url.searchParams.get('q') ?? '').length <= 170);
    assert.equal(call.init.method, 'GET');
    assert.ok(!call.url.includes('test-gemini-key'));
  }
  const spoken = translateCalls
    .map((call) => new URL(call.url).searchParams.get('q'))
    .join(' ');
  assert.match(spoken, /^This is a sentence for the voice clip\./);
  assert.match(spoken, /End\.$/);

  const text = clip.audio.toString('utf8');
  assert.ok(text.includes('MP3:'));
  assert.ok(!text.startsWith('ID3'));
});

test('createSpeech skips Gemini TTS with no key and uses the free fallback', async () => {
  const requests = [];
  const speech = createSpeech({
    fetchImpl: async (url) => {
      requests.push(url);
      return new Response(Buffer.from('mp3-bytes'), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    },
    logger: silentLogger,
  });

  assert.equal(speech.geminiTtsModel, null);
  const clip = await speech.speak('Hello.');

  assert.equal(clip.provider, 'translate');
  assert.equal(requests.length, 1);
  assert.match(requests[0], /translate\.google\.com\/translate_tts/);

  const requestsForChunks = buildTranslateTtsRequests({ text: 'One. Two.' });
  assert.equal(requestsForChunks.length, 1);
  assert.equal(
    new URL(requestsForChunks[0].url).searchParams.get('q'),
    'One. Two.',
  );
});

test('createSpeech reports plainly when every speech option fails', async () => {
  const speech = createSpeech({
    geminiApiKey: 'test-gemini-key',
    fetchImpl: async (url) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        throw new Error('network down');
      }
      return new Response('blocked', { status: 403 });
    },
    logger: silentLogger,
  });

  await assert.rejects(
    speech.speak('Hello.'),
    (error) =>
      error instanceof SpeechError &&
      error.userMessage === SPEECH_UNAVAILABLE_REPLY,
  );
  assert.equal(
    SPEECH_UNAVAILABLE_REPLY,
    'I cannot make a voice clip right now. Text to speech is not available.',
  );

  const empty = createSpeech({ fetchImpl: async () => new Response('x'), logger: silentLogger });
  await assert.rejects(empty.speak('   '), /no text to read/i);
});

test('Gemini audio without a WAV header is wrapped as WAV, and other formats pass through', async () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0]);
  const wav = wrapPcmAsWav(pcm, 24000);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), pcm.length);

  const speech = createSpeech({
    geminiApiKey: 'test-gemini-key',
    fetchImpl: async () =>
      geminiAudioResponse(pcm, 'audio/L16;codec=pcm;rate=24000'),
    logger: silentLogger,
  });
  const pcmClip = await speech.speak('Hello.');
  assert.equal(pcmClip.mimeType, 'audio/wav');
  assert.equal(pcmClip.audio.readUInt32LE(40), pcm.length);

  const mp3Speech = createSpeech({
    geminiApiKey: 'test-gemini-key',
    fetchImpl: async () =>
      geminiAudioResponse(Buffer.from('ID3mp3data'), 'audio/mpeg'),
    logger: silentLogger,
  });
  const mp3Clip = await mp3Speech.speak('Hello.');
  assert.equal(mp3Clip.mimeType, 'audio/mpeg');
  assert.equal(mp3Clip.filename, 'reply.mp3');
});
