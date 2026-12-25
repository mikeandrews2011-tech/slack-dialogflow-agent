import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGeminiService,
  DEFAULT_GEMINI_MODEL,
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
  assert.doesNotMatch(requests[0].url, /test-gemini-key/);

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
