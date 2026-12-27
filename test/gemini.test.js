import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGeminiService,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MODELS,
  GEMINI_SYSTEM_PROMPT,
} from '../src/gemini.js';

test('generateReply calls the Gemini REST API with the key header', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Short model answer.' }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl,
  });

  const reply = await service.generateReply({
    text: '  What is the weather?  ',
    history: [
      { role: 'user', text: 'hello' },
      { role: 'model', text: 'Hi there.' },
      { role: 'system', text: 'ignored' },
    ],
  });

  assert.equal(reply, 'Short model answer.');
  assert.equal(service.model, DEFAULT_GEMINI_MODEL);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`,
  );
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['x-goog-api-key'], 'test-gemini-key');
  assert.doesNotMatch(requests[0].init.url, /test-gemini-key/);

  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.systemInstruction.parts[0].text, GEMINI_SYSTEM_PROMPT);
  assert.deepEqual(body.contents, [
    { role: 'user', parts: [{ text: 'hello' }] },
    { role: 'model', parts: [{ text: 'Hi there.' }] },
    { role: 'user', parts: [{ text: 'What is the weather?' }] },
  ]);
});

test('generateReply uses a custom model and rejects HTTP errors', async () => {
  let requestedUrl = '';
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    model: 'models/custom-flash',
    fetchImpl: async (url) => {
      requestedUrl = url;
      return new Response('denied', { status: 403 });
    },
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Gemini API returned HTTP 403/,
  );
  assert.equal(
    requestedUrl,
    'https://generativelanguage.googleapis.com/v1beta/models/custom-flash:generateContent',
  );
});

test('generateReply switches models when Gemini returns HTTP 429', async () => {
  const urls = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes(`/${DEFAULT_GEMINI_MODEL}:`)) {
        return new Response('limit', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'From fallback.' }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  assert.equal(await service.generateReply({ text: '2 plus 2' }), 'From fallback.');
  assert.equal(urls.length, 2);
  assert.match(urls[1], new RegExp(`/models/${DEFAULT_GEMINI_MODELS[1]}:`));
  assert.equal(service.model, DEFAULT_GEMINI_MODEL);

  // The next call starts with the model that worked.
  await service.generateReply({ text: '3 plus 3' });
  assert.equal(urls.length, 3);
  assert.match(urls[2], new RegExp(`/models/${DEFAULT_GEMINI_MODELS[1]}:`));
});

test('generateReply reports every Gemini model when all return HTTP 429', async () => {
  const urls = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl: async (url) => {
      urls.push(url);
      return new Response('limit', { status: 429 });
    },
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Gemini API returned HTTP 429 \(models: gemini-3\.8-flash: 429, gemini-3\.5-flash-lite: 429, gemini-3\.6-flash: 429, gemini-3\.1-flash-lite: 429\)/,
  );
  assert.deepEqual(
    urls.map((url) => url.match(/\/models\/([^:]+):/)[1]),
    DEFAULT_GEMINI_MODELS,
  );
});

test('generateReply rejects an empty reply and a missing key', async () => {
  assert.throws(
    () => createGeminiService({ apiKey: '   ' }),
    /A Gemini API key is required/,
  );

  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl: async () =>
      new Response(JSON.stringify({ candidates: [] }), { status: 200 }),
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Gemini API returned no text/,
  );
});
