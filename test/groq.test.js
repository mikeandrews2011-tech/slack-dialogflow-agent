import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGroqService,
  DEFAULT_GROQ_MODEL,
  DEFAULT_GROQ_MODELS,
  GROQ_API_URL,
  GROQ_SYSTEM_PROMPT,
  needsTools,
} from '../src/groq.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('generateReply calls the Groq chat API with the key in a header', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({
      choices: [{ message: { content: '**Paris** is the capital of France.' } }],
    });
  };

  const service = createGroqService({
    apiKey: 'test-groq-key',
    fetchImpl,
  });

  const reply = await service.generateReply({
    text: '  What is the capital of France?  ',
    history: [
      { role: 'user', text: 'hello' },
      { role: 'model', text: 'Hi there.' },
      { role: 'system', text: 'ignored' },
    ],
  });

  assert.equal(reply, 'Paris is the capital of France.');
  assert.equal(service.model, DEFAULT_GROQ_MODEL);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, GROQ_API_URL);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer test-groq-key');
  assert.doesNotMatch(requests[0].init.url ?? requests[0].url, /test-groq-key/);

  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, DEFAULT_GROQ_MODEL);
  assert.equal(body.max_tokens, 300);
  assert.deepEqual(body.messages, [
    { role: 'system', content: GROQ_SYSTEM_PROMPT },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'Hi there.' },
    { role: 'user', content: 'What is the capital of France?' },
  ]);
});

test('generateReply uses a custom model, timeout, and rejects HTTP errors', async () => {
  let requestedUrl = '';
  let requestedTimeout = null;
  const service = createGroqService({
    apiKey: 'test-groq-key',
    model: 'openai/gpt-oss-20b',
    timeoutMs: 5000,
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      requestedTimeout = init.signal instanceof AbortSignal;
      return new Response('denied', { status: 401 });
    },
  });

  await assert.rejects(
    service.generateReply({ text: 'hello', timeoutMs: 3000 }),
    /Groq API returned HTTP 401/,
  );
  assert.equal(requestedUrl, GROQ_API_URL);
  assert.equal(requestedTimeout, true);
  assert.equal(service.model, 'openai/gpt-oss-20b');
});

test('generateReply rejects an empty reply and a missing key', async () => {
  assert.throws(
    () => createGroqService({ apiKey: '   ' }),
    /A Groq API key is required/,
  );

  const service = createGroqService({
    apiKey: 'test-groq-key',
    fetchImpl: async () => jsonResponse({ choices: [] }),
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Groq API returned no text/,
  );
});

test('generateReply switches models when Groq returns HTTP 429', async () => {
  const models = [];
  const service = createGroqService({
    apiKey: 'test-groq-key',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      models.push(body.model);
      if (body.model === DEFAULT_GROQ_MODEL) {
        return new Response('limit', { status: 429 });
      }
      return jsonResponse({ choices: [{ message: { content: 'From fallback.' } }] });
    },
  });

  assert.equal(await service.generateReply({ text: '2 plus 2' }), 'From fallback.');
  assert.deepEqual(models, [DEFAULT_GROQ_MODEL, DEFAULT_GROQ_MODELS[1]]);
  assert.equal(service.model, DEFAULT_GROQ_MODEL);

  // The next call starts with the model that worked.
  await service.generateReply({ text: '3 plus 3' });
  assert.deepEqual(models.slice(2), [DEFAULT_GROQ_MODELS[1]]);
});

test('generateReply reports every Groq model when all return HTTP 429', async () => {
  const models = [];
  const service = createGroqService({
    apiKey: 'test-groq-key',
    fetchImpl: async (_url, init) => {
      models.push(JSON.parse(init.body).model);
      return new Response('limit', { status: 429 });
    },
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Groq API returned HTTP 429 \(models: openai\/gpt-oss-120b: 429, openai\/gpt-oss-20b: 429, qwen\/qwen3\.8-27b: 429\)/,
  );
  assert.deepEqual(models, DEFAULT_GROQ_MODELS);
});

test('needsTools keeps tool questions on the Gemini path', () => {
  assert.equal(needsTools('what is the capital of France?'), false);
  assert.equal(needsTools('tell me a short joke'), false);
  assert.equal(needsTools('explain gravity in simple words'), false);
  assert.equal(needsTools('search the web for current news'), true);
  assert.equal(needsTools('current news'), true);
  assert.equal(needsTools('open website'), true);
  assert.equal(needsTools('check my email'), true);
  assert.equal(needsTools('what is on my calendar?'), true);
  assert.equal(needsTools('play music'), true);
  assert.equal(needsTools('list my todos'), true);
  assert.equal(needsTools('what time is it?'), true);
  assert.equal(needsTools('find a file in Google Drive'), true);
});
