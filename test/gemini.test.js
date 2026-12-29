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
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-4-hydrogen');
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
  assert.equal(body.generationConfig.maxOutputTokens, 1200);
  assert.deepEqual(body.generationConfig.thinkingConfig, {
    thinkingLevel: 'low',
  });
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
    /Gemini API returned HTTP 429 \(models: gemini-4-hydrogen: 429, gemini-3\.5-flash-lite: 429, gemini-3\.6-flash: 429, gemini-3\.1-flash-lite: 429\)/,
  );
  assert.deepEqual(
    urls.map((url) => url.match(/\/models\/([^:]+):/)[1]),
    DEFAULT_GEMINI_MODELS,
  );
});

test('AI instructions forbid invented links, made-up files, and extra news details', () => {
  assert.match(
    GEMINI_SYSTEM_PROMPT,
    /Never write a URL or link that did not come from a tool result/,
  );
  assert.match(
    GEMINI_SYSTEM_PROMPT,
    /Never invent or guess URLs, links, image links, people, jobs, profiles, photos, staff pages, articles, or quotes/,
  );
  assert.match(
    GEMINI_SYSTEM_PROMPT,
    /If you have no real source, say plainly that you could not find a real source/,
  );
  assert.match(
    GEMINI_SYSTEM_PROMPT,
    /Never say a picture, GIF, image, video, or file was made or created unless a tool made it\./,
  );
  assert.match(GEMINI_SYSTEM_PROMPT, /If you cannot do it, say so plainly\./);
  assert.match(GEMINI_SYSTEM_PROMPT, /For news, use only the cached or fetched feed items\./);
  assert.match(
    GEMINI_SYSTEM_PROMPT,
    /Never add names, street addresses, phone numbers, victim details, or quotes that are not in the feed\./,
  );
  assert.match(GEMINI_SYSTEM_PROMPT, /If the feed has nothing, say that\./);
  assert.match(GEMINI_SYSTEM_PROMPT, /Never start with Sure, Of course, Certainly/);
  assert.match(GEMINI_SYSTEM_PROMPT, /Never end with a sign-off such as Let me know if you need anything else/);
  assert.match(GEMINI_SYSTEM_PROMPT, /Never say you cannot reach Freebuff/);
  // The old line told the model to never refuse pictures. That line let it
  // claim a fake GIF was made, so it must stay out.
  assert.doesNotMatch(
    GEMINI_SYSTEM_PROMPT,
    /Never say you cannot send images or make pictures/,
  );
});

test('generateReply retries once when the reply has no text', async () => {
  const bodies = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ candidates: [] }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Answer after retry.' }] } }],
        }),
        { status: 200 },
      );
    },
  });

  assert.equal(await service.generateReply({ text: 'hello' }), 'Answer after retry.');
  assert.equal(bodies.length, 2);
  assert.match(bodies[1].systemInstruction.parts[0].text, /Use the tools when needed/);
  assert.equal(bodies[1].generationConfig.maxOutputTokens, 1200);
  assert.deepEqual(bodies[1].generationConfig.thinkingConfig, {
    thinkingLevel: 'low',
  });
});

test('generateReply stops at the total AI deadline', async () => {
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    timeoutMs: 40,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
  });

  const started = Date.now();
  await assert.rejects(service.generateReply({ text: 'hello' }), /Gemini API timed out/);
  assert.ok(Date.now() - started < 1000);
});

test('generateReply rejects an empty reply after one retry and a missing key', async () => {
  assert.throws(
    () => createGeminiService({ apiKey: '   ' }),
    /A Gemini API key is required/,
  );

  let calls = 0;
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ candidates: [] }), { status: 200 });
    },
  });

  await assert.rejects(
    service.generateReply({ text: 'hello' }),
    /Gemini API returned no text/,
  );
  assert.equal(calls, 2);
});
