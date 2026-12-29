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

test('Groq logs the HTTP 400 body and retries without the failing option', async () => {
  const bodies = [];
  const logs = [];
  const service = createGroqService({
    apiKey: 'test-groq-key',
    logger: { error: (...args) => logs.push(args.join(' ')) },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.max_tokens !== undefined) {
        return jsonResponse(
          { error: { message: 'max_tokens is too large for this model' } },
          400,
        );
      }
      return jsonResponse({
        choices: [{ message: { content: 'Short answer.' } }],
      });
    },
  });

  assert.equal(await service.generateReply({ text: 'hello' }), 'Short answer.');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].model, DEFAULT_GROQ_MODEL);
  assert.equal(bodies[1].model, DEFAULT_GROQ_MODEL);
  assert.equal('max_tokens' in bodies[1], false);
  assert.equal('temperature' in bodies[1], false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Groq API rejected request: HTTP 400/);
  assert.match(logs[0], /max_tokens is too large/);
});

test('Groq moves to the next model when the first model is rejected', async () => {
  const models = [];
  const service = createGroqService({
    apiKey: 'test-groq-key',
    logger: { error() {} },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      models.push(body.model);
      if (body.model === DEFAULT_GROQ_MODEL) {
        return jsonResponse(
          { error: { message: 'The model does not exist.' } },
          400,
        );
      }
      return jsonResponse({
        choices: [{ message: { content: 'Next model.' } }],
      });
    },
  });

  assert.equal(await service.generateReply({ text: 'hello' }), 'Next model.');
  assert.deepEqual(models, [DEFAULT_GROQ_MODEL, DEFAULT_GROQ_MODELS[1]]);
});

test('Groq stops at the total AI deadline', async () => {
  const service = createGroqService({
    apiKey: 'test-groq-key',
    timeoutMs: 40,
    logger: { error() {} },
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
  });

  const started = Date.now();
  await assert.rejects(service.generateReply({ text: 'hello' }), /Groq API timed out/);
  assert.ok(Date.now() - started < 1000);
});
