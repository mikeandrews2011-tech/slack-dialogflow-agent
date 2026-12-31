import assert from 'node:assert/strict';
import test from 'node:test';

import { createGeminiService, createGroundedSearch } from '../src/gemini.js';
import { createMessagingService } from '../src/messaging.js';
import { createStateStore } from '../src/state-store.js';
import {
  createToolbox,
  createTodoStore,
  TODO_MEMORY_NOTICE,
} from '../src/tools.js';

const silentLogger = { error() {}, warn() {} };

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('generateReply runs the function-call loop and sends tool results back', async () => {
  const requests = [];
  const toolbox = createToolbox({
    now: () => new Date('2026-12-25T20:05:00Z'),
    logger: silentLogger,
  });

  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    if (requests.length === 1) {
      return jsonResponse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'get_current_time',
                    args: {},
                  },
                },
              ],
            },
          },
        ],
      });
    }
    return jsonResponse({
      candidates: [
        { content: { parts: [{ text: 'It is 2:05 PM in Chicago.' }] } },
      ],
    });
  };

  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    fetchImpl,
    toolbox,
    logger: silentLogger,
  });

  const reply = await service.generateReply({
    text: 'what time is it?',
    userId: 'U1',
  });

  assert.equal(reply, 'It is 2:05 PM in Chicago.');
  assert.equal(requests.length, 2);

  const firstBody = requests[0].body;
  assert.deepEqual(
    firstBody.tools[0].functionDeclarations.map((item) => item.name),
    [
      'web_lookup',
      'add_todo',
      'list_todos',
      'complete_todo',
      'get_current_time',
      'web_open',
      'web_back',
      'song_search',
      'iheart_station',
    ],
  );
  assert.match(firstBody.systemInstruction.parts[0].text, /You can use tools/);
  assert.match(
    firstBody.systemInstruction.parts[0].text,
    /Current date and time in Minneapolis: .*Use this for today, tomorrow, and calendar dates\./,
  );
  assert.equal(firstBody.tools[0].google_search, undefined);

  const secondBody = requests[1].body;
  const modelTurn = secondBody.contents.at(-2);
  const toolTurn = secondBody.contents.at(-1);
  assert.equal(modelTurn.role, 'model');
  assert.equal(modelTurn.parts[0].functionCall.name, 'get_current_time');
  assert.equal(toolTurn.role, 'user');
  assert.equal(toolTurn.parts[0].functionResponse.name, 'get_current_time');
  assert.match(
    toolTurn.parts[0].functionResponse.response.result,
    /2:05 PM CST/,
  );
});

test('message_send is offered and Mike in his Slack DM sends with no confirm step', async () => {
  const bridgeCalls = [];
  const google = {
    configured: true,
    async listContactDirectory() {
      return [
        {
          resourceName: 'people/maryrita',
          names: [{ displayName: 'Mary Rita', givenName: 'Mary' }],
          phoneNumbers: [{ value: '+17632094960' }],
        },
      ];
    },
  };
  const messaging = createMessagingService({
    google,
    contactAliases: async () => [],
    store: createStateStore(),
    ownerSlackUserId: 'UCPJ17CKW',
    bridge: {
      configured: true,
      async send(payload) {
        bridgeCalls.push(payload);
        return { ok: true, sent: true, duplicate: false };
      },
      async status() {
        return { found: true, status: 'sent', sent: true };
      },
    },
    logger: silentLogger,
  });
  const toolbox = createToolbox({
    google,
    contactAliases: async () => [],
    messaging,
    logger: silentLogger,
  });
  const requests = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'message_send',
                    args: {
                      contact: 'Mary Rita',
                      channel: 'textnow',
                      body: 'hello again',
                    },
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });

  const reply = await service.generateReply({
    text: 'message mary rita im sending hello again',
    userId: 'UCPJ17CKW',
    conversationKey: 'D-prompt',
    source: 'slack',
    isDm: true,
  });

  assert.equal(reply, 'Sent to Mary Rita on TextNow.');
  assert.doesNotMatch(reply, /confirm|reply yes/i);
  assert.equal(requests.length, 1);
  assert.ok(
    requests[0].tools[0].functionDeclarations.some(
      (item) => item.name === 'message_send',
    ),
  );
  assert.match(
    requests[0].systemInstruction.parts[0].text,
    /never ask the user to confirm a text, Messenger message, or picture/i,
  );
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].body, 'hello again');
});

test('generateReply adds the memory notice after a to-do tool call', async () => {
  const store = createTodoStore();
  const toolbox = createToolbox({ todoStore: store, logger: silentLogger });
  let callCount = 0;

  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'add_todo',
                      args: { task: 'buy milk' },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Added it.' }] } }],
      });
    },
  });

  const reply = await service.generateReply({
    text: 'add milk to my list',
    userId: 'U1',
  });

  assert.equal(reply, `Added it.\n${TODO_MEMORY_NOTICE}`);
  assert.deepEqual(store.list('U1'), [{ id: 1, text: 'buy milk' }]);
});

test('generateReply gives a plain answer when a tool fails', async () => {
  const toolbox = createToolbox({ logger: silentLogger });
  toolbox.run = async () => {
    throw new Error('mock tool crash');
  };
  const requests = [];
  let callCount = 0;

  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'web_lookup',
                      args: { query: 'today news' },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: 'I could not look that up right now.' }],
            },
          },
        ],
      });
    },
  });

  const reply = await service.generateReply({ text: 'any news?', userId: 'U1' });

  assert.equal(reply, 'I could not look that up right now.');
  assert.equal(requests.length, 2);
  assert.match(
    requests[1].contents.at(-1).parts[0].functionResponse.response.result,
    /tool failed/i,
  );
});

test('createGroundedSearch uses google_search and names sources without URLs', async () => {
  const requests = [];
  const lookup = createGroundedSearch({
    apiKey: 'test-gemini-key',
    model: 'gemini-3.5-flash-lite',
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body), init });
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text:
                    'The BBC says rain is likely today. See https://example.com/rain and [the forecast](https://example.com/forecast).',
                },
              ],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { title: 'BBC Weather', uri: 'https://bbc.example/1' } },
                { web: { title: 'BBC Weather', uri: 'https://bbc.example/2' } },
                { web: { title: 'Met Office', uri: 'https://met.example/3' } },
              ],
            },
          },
        ],
      });
    },
  });

  const reply = await lookup('Will it rain in Chicago today?');

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
  );
  assert.equal(requests[0].init.headers['x-goog-api-key'], 'test-gemini-key');
  assert.deepEqual(requests[0].body.tools, [{ google_search: {} }]);
  assert.equal(requests[0].body.tools[0].functionDeclarations, undefined);
  assert.equal(requests[0].body.generationConfig.maxOutputTokens, 1200);
  assert.deepEqual(requests[0].body.contents, [
    { role: 'user', parts: [{ text: 'Will it rain in Chicago today?' }] },
  ]);
  assert.doesNotMatch(reply, /https?:\/\//);
  assert.match(reply, /The BBC says rain is likely today\./);
  assert.match(reply, /the forecast\./);
  assert.match(reply, /Sources: BBC Weather, Met Office\./);
});

test('createGroundedSearch rejects HTTP errors and empty results', async () => {
  const lookup = createGroundedSearch({
    apiKey: 'test-gemini-key',
    fetchImpl: async () => new Response('denied', { status: 429 }),
    fallback: null,
  });
  await assert.rejects(lookup('news'), /Gemini search returned HTTP 429/);

  let emptyCalls = 0;
  const empty = createGroundedSearch({
    apiKey: 'test-gemini-key',
    fetchImpl: async () => {
      emptyCalls += 1;
      return jsonResponse({ candidates: [] });
    },
    fallback: null,
  });
  await assert.rejects(empty('news'), /Gemini search returned no text/);
  assert.equal(emptyCalls, 2);

  // A default model search sets the low thinking level and the larger budget.
  const bodies = [];
  const hydrogen = createGroundedSearch({
    apiKey: 'test-gemini-key',
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Search answer.' }] } }],
      });
    },
    fallback: null,
  });
  assert.equal(await hydrogen('news'), 'Search answer.');
  assert.equal(bodies[0].generationConfig.maxOutputTokens, 1200);
  assert.deepEqual(bodies[0].generationConfig.thinkingConfig, {
    thinkingLevel: 'low',
  });

  assert.throws(
    () => createGroundedSearch({ apiKey: '  ' }),
    /A Gemini API key is required/,
  );
});

test('createGroundedSearch falls back to keyless search when Gemini fails', async () => {
  const warnings = [];
  const fallbackCalls = [];
  const lookup = createGroundedSearch({
    apiKey: 'test-gemini-key',
    fetchImpl: async () => new Response('denied', { status: 400 }),
    logger: {
      warn(message, detail) {
        warnings.push({ message, detail });
      },
    },
    fallback: async (query) => {
      fallbackCalls.push(query);
      return 'Headlines: one, two.';
    },
  });

  const reply = await lookup('Can you search internet tell me current news');

  assert.equal(reply, 'Headlines: one, two.');
  assert.deepEqual(fallbackCalls, [
    'Can you search internet tell me current news',
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Using keyless web search/);
});

test('createGroundedSearch reports when both grounded and keyless search fail', async () => {
  const lookup = createGroundedSearch({
    apiKey: 'test-gemini-key',
    fetchImpl: async () => new Response('denied', { status: 429 }),
    logger: silentLogger,
    fallback: async () => {
      throw new Error('news feed down');
    },
  });

  await assert.rejects(
    lookup('current news'),
    /Web search failed\. Grounded: Gemini search returned HTTP 429\. Keyless: news feed down/,
  );
});
