import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridgeServer } from '../server.js';
import { isMessengerUrl, validateSendRequest } from '../lib.js';

const TOKEN = 'test-bridge-token';

function payload(overrides = {}) {
  return {
    requestId: 'request-12345678',
    channel: 'textnow',
    to: { name: 'Jeff Andrews', phone: '+16306963304' },
    body: 'I am running late',
    ...overrides,
  };
}

async function startBridge({ drivers = {}, token = TOKEN } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'case11-bridge-'));
  const bridge = createBridgeServer({
    token,
    drivers,
    dataDir,
    logger: { log() {}, warn() {}, error() {} },
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const baseUrl = `http://127.0.0.1:${bridge.server.address().port}`;
  const close = async () => {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { ...bridge, baseUrl, dataDir, close };
}

async function postSend(baseUrl, body, token = TOKEN) {
  const response = await fetch(`${baseUrl}/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-bridge-token': token } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test('bridge checks validation, auth, and Messenger links', () => {
  assert.equal(isMessengerUrl('https://www.messenger.com/t/12345'), true);
  assert.equal(isMessengerUrl('https://m.me/jeffandrews'), true);
  assert.equal(isMessengerUrl('https://www.facebook.com/messages/t/12345'), true);
  assert.equal(isMessengerUrl('https://example.com/t/12345'), false);
  assert.equal(isMessengerUrl('https://www.messenger.com/'), false);
  assert.equal(validateSendRequest(payload()).ok, true);
  assert.equal(
    validateSendRequest(payload({ to: { name: 'Jeff', phone: 'abc' } })).ok,
    false,
  );
  assert.equal(
    validateSendRequest(
      payload({
        channel: 'messenger',
        to: { name: 'Jeff', chatUrl: 'https://example.com/chat' },
      }),
    ).ok,
    false,
  );
});

test('bridge rejects a missing token and sends one message once for one request id', async (t) => {
  let calls = 0;
  const bridge = await startBridge({
    drivers: {
      textnow: {
        async send() {
          calls += 1;
          return { verified: true };
        },
      },
    },
  });
  t.after(bridge.close);

  const health = await fetch(`${bridge.baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, '1.7.0');

  const denied = await postSend(bridge.baseUrl, payload(), '');
  assert.equal(denied.status, 401);

  const first = await postSend(bridge.baseUrl, payload());
  assert.equal(first.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.duplicate, false);
  assert.equal(calls, 1);

  const second = await postSend(bridge.baseUrl, payload());
  assert.equal(second.status, 200);
  assert.equal(second.data.ok, true);
  assert.equal(second.data.duplicate, true);
  assert.equal(calls, 1);

  const changed = await postSend(
    bridge.baseUrl,
    payload({ body: 'A different message' }),
  );
  assert.equal(changed.status, 409);
  assert.equal(calls, 1);
});

test('bridge runs concurrent duplicate requests only once', async (t) => {
  let calls = 0;
  const bridge = await startBridge({
    drivers: {
      textnow: {
        async send() {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 80));
          return { verified: true };
        },
      },
    },
  });
  t.after(bridge.close);

  const [first, second] = await Promise.all([
    postSend(bridge.baseUrl, payload()),
    postSend(bridge.baseUrl, payload()),
  ]);
  assert.equal(first.data.ok, true);
  assert.equal(second.data.ok, true);
  assert.equal(calls, 1);
  assert.equal([first.data, second.data].filter((item) => item.duplicate).length, 1);
});

test('bridge allows a retry after a plain failure and blocks a retry after an uncertain one', async (t) => {
  let calls = 0;
  const bridge = await startBridge({
    drivers: {
      textnow: {
        async send({ body }) {
          calls += 1;
          if (body === 'fail once' && calls === 1) {
            throw new Error('Not signed in to TextNow.');
          }
          if (body === 'maybe sent') {
            const error = new Error('Could not verify the send.');
            error.uncertain = true;
            throw error;
          }
          return { verified: true };
        },
      },
    },
  });
  t.after(bridge.close);

  const failed = await postSend(
    bridge.baseUrl,
    payload({ requestId: 'retry-12345678', body: 'fail once' }),
  );
  assert.equal(failed.data.ok, false);
  assert.equal(failed.data.sent, false);
  assert.equal(failed.data.uncertain, undefined);

  const retried = await postSend(
    bridge.baseUrl,
    payload({ requestId: 'retry-12345678', body: 'fail once' }),
  );
  assert.equal(retried.data.ok, true);
  assert.equal(calls, 2);

  const uncertain = await postSend(
    bridge.baseUrl,
    payload({
      requestId: 'unknown-12345678',
      body: 'maybe sent',
    }),
  );
  assert.equal(uncertain.data.ok, false);
  assert.equal(uncertain.data.uncertain, true);
  assert.equal(calls, 3);

  const blocked = await postSend(
    bridge.baseUrl,
    payload({
      requestId: 'unknown-12345678',
      body: 'maybe sent',
    }),
  );
  assert.equal(blocked.data.ok, false);
  assert.equal(blocked.data.uncertain, true);
  assert.equal(calls, 3);
});

test('bridge status reports sent and missing request ids', async (t) => {
  const bridge = await startBridge({
    drivers: {
      textnow: {
        async send() {
          return { verified: true };
        },
      },
    },
  });
  t.after(bridge.close);

  await postSend(bridge.baseUrl, payload());
  const sent = await fetch(
    `${bridge.baseUrl}/status/request-12345678`,
    { headers: { 'x-bridge-token': TOKEN } },
  );
  assert.equal((await sent.json()).sent, true);

  const missing = await fetch(`${bridge.baseUrl}/status/not-found-123`, {
    headers: { 'x-bridge-token': TOKEN },
  });
  assert.equal((await missing.json()).found, false);
});
