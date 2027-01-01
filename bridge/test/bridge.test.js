import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridgeServer } from '../server.js';
import { isMessengerUrl, validateSendRequest } from '../lib.js';
import { createMessengerDriver } from '../drivers/messenger.js';
import { updateBridge } from '../update-bridge.js';
import {
  createTextNowDriver,
  NEW_MESSAGE_SELECTORS,
  RECIPIENT_SELECTORS,
} from '../drivers/textnow.js';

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

async function startBridge({
  drivers = {},
  token = TOKEN,
  fetchImpl,
  attachmentHosts = [],
} = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'case11-bridge-'));
  const bridge = createBridgeServer({
    token,
    drivers,
    dataDir,
    ...(fetchImpl ? { fetchImpl } : {}),
    attachmentHosts,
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
  assert.equal((await health.json()).version, '1.10.0');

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

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

function messengerPicturePayload(overrides = {}) {
  return payload({
    requestId: 'picture-12345678',
    channel: 'messenger',
    to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/t/12345' },
    body: '',
    attachment: {
      url: 'https://media.test/media/token/picture.png',
      filename: 'picture.png',
      contentType: 'image/png',
    },
    ...overrides,
  });
}

test('bridge accepts a Messenger picture by URL or local path and rejects bad attachments', () => {
  const okUrl = validateSendRequest(messengerPicturePayload());
  assert.equal(okUrl.ok, true);
  assert.equal(okUrl.value.attachment.url, 'https://media.test/media/token/picture.png');
  assert.equal(okUrl.value.body, undefined);

  const okPath = validateSendRequest(
    messengerPicturePayload({ attachment: { path: 'C:/case11-bridge/data/tmp/p.png' } }),
  );
  assert.equal(okPath.ok, true);

  assert.equal(
    validateSendRequest(
      messengerPicturePayload({
        attachment: { url: 'https://media.test/a.png', path: 'C:/x/a.png' },
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateSendRequest(
      messengerPicturePayload({ attachment: { path: 'C:/x/secret.txt' } }),
    ).ok,
    false,
  );
  assert.equal(
    validateSendRequest(
      messengerPicturePayload({
        channel: 'textnow',
        to: { name: 'Jeff', phone: '+16306963304' },
        body: 'hi',
        attachment: { path: 'C:/x/a.png' },
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateSendRequest(messengerPicturePayload({ attachment: { url: '' } })).ok,
    false,
  );
});

test('bridge downloads a picture URL to a temp file, gives it to the driver, and cleans up', async (t) => {
  let received = null;
  let receivedBytes = null;
  let existedDuringSend = false;
  const bridge = await startBridge({
    attachmentHosts: ['media.test'],
    fetchImpl: async (url) => {
      assert.equal(url, 'https://media.test/media/token/picture.png');
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => PNG_BYTES,
      };
    },
    drivers: {
      messenger: {
        async send(request) {
          received = request;
          existedDuringSend = existsSync(request.attachment.path);
          receivedBytes = readFileSync(request.attachment.path);
          return { verified: true, picture: true };
        },
      },
    },
  });
  t.after(bridge.close);

  const sent = await postSend(bridge.baseUrl, messengerPicturePayload());
  assert.equal(sent.status, 200);
  assert.equal(sent.data.ok, true);
  assert.equal(sent.data.sent, true);
  assert.equal(sent.data.picture, true);
  assert.equal(existedDuringSend, true);
  assert.equal(received.body, undefined);
  assert.equal(received.attachment.filename, 'picture.png');
  assert.equal(received.attachment.contentType, 'image/png');
  assert.deepEqual(receivedBytes, PNG_BYTES);
  assert.equal(existsSync(received.attachment.path), false);
  const tmp = join(bridge.dataDir, 'tmp');
  assert.ok(!existsSync(tmp) || readdirSync(tmp).length === 0);
  // One request id still sends once.
  const again = await postSend(bridge.baseUrl, messengerPicturePayload());
  assert.equal(again.data.duplicate, true);
});

test('bridge refuses a picture link from another host and a local path outside allowed folders', async (t) => {
  let calls = 0;
  const bridge = await startBridge({
    attachmentHosts: ['media.test'],
    drivers: {
      messenger: {
        async send() {
          calls += 1;
          return { verified: true };
        },
      },
    },
  });
  t.after(bridge.close);

  const badHost = await postSend(
    bridge.baseUrl,
    messengerPicturePayload({
      requestId: 'bad-host-12345678',
      attachment: { url: 'https://evil.example/a.png' },
    }),
  );
  assert.equal(badHost.data.ok, false);
  assert.equal(badHost.data.sent, false);
  assert.match(badHost.data.error, /not from the CASE11 server/);

  const outside = join(tmpdir(), `outside-${Date.now()}.png`);
  writeFileSync(outside, PNG_BYTES);
  t.after(() => rmSync(outside, { force: true }));
  const badPath = await postSend(
    bridge.baseUrl,
    messengerPicturePayload({
      requestId: 'bad-path-12345678',
      attachment: { path: outside },
    }),
  );
  assert.equal(badPath.data.ok, false);
  assert.equal(badPath.data.sent, false);
  assert.match(badPath.data.error, /outside the folders/);
  assert.equal(calls, 0);

  // A local path inside the bridge data folder is allowed.
  const inside = join(bridge.dataDir, 'local.png');
  writeFileSync(inside, PNG_BYTES);
  const okPath = await postSend(
    bridge.baseUrl,
    messengerPicturePayload({
      requestId: 'good-path-12345678',
      attachment: { path: inside },
    }),
  );
  assert.equal(okPath.data.ok, true);
  assert.equal(calls, 1);
});

test('Messenger driver attaches the picture in the open chat and sends it', async () => {
  const attached = [];
  const pressed = [];
  let typed = '';
  const composer = {
    first() {
      return this;
    },
    async isVisible() {
      return true;
    },
    async click() {},
    async innerText() {
      return '';
    },
  };
  const fileInput = {
    first() {
      return this;
    },
    async setInputFiles(path) {
      attached.push(path);
    },
    async evaluate() {
      return false;
    },
  };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    async waitForTimeout() {},
    url: () => 'https://www.messenger.com/t/12345',
    locator(selector) {
      if (selector.startsWith('input[type="file"]')) {
        return fileInput;
      }
      return composer;
    },
    keyboard: {
      async press(key) {
        pressed.push(key);
      },
      async insertText(value) {
        typed += value;
      },
    },
    getByText() {
      return { async count() { return 0; } };
    },
  };
  const driver = createMessengerDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
  });
  const result = await driver.send({
    to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/t/12345' },
    body: '',
    attachment: {
      path: '/tmp/picture.png',
      filename: 'picture.png',
      contentType: 'image/png',
    },
  });
  assert.equal(result.verified, true);
  assert.equal(result.picture, true);
  assert.deepEqual(attached, ['/tmp/picture.png']);
  assert.equal(typed, '');
  assert.ok(pressed.includes('Enter'));
});

test('bridge updater downloads changed files and skips unsafe paths', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'case11-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'lib.js'), 'old lib');
  const newLib = 'new lib\n';
  const newStart = '@echo off\ncall npm start\n';
  const sha = createHash('sha256').update(newLib).digest('hex');
  const startSha = createHash('sha256').update(newStart).digest('hex');
  const server = createServer((req, res) => {
    if (req.url === '/bridge/manifest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '9.9.9',
          files: [
            { path: 'lib.js', url: '/bridge/file?path=lib.js', sha256: sha },
            { path: 'start-bridge.cmd', url: '/bridge/file?path=start-bridge.cmd', sha256: startSha },
            { path: '../evil.js', url: '/bridge/file?path=evil.js', sha256: sha },
          ],
        }),
      );
      return;
    }
    if (req.url === '/bridge/file?path=lib.js') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(newLib);
      return;
    }
    if (req.url === '/bridge/file?path=start-bridge.cmd') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(newStart);
      return;
    }
    res.writeHead(404);
    res.end('no');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const result = await updateBridge({
    baseUrl,
    dir,
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(result.updated, true);
  assert.equal(result.version, '9.9.9');
  assert.deepEqual(result.files, ['lib.js', 'start-bridge.cmd']);
  assert.equal(readFileSync(join(dir, 'lib.js'), 'utf8'), newLib);
  // start-bridge.cmd is written before updateBridge returns, so the cmd file
  // can call it safely right after the updater exits.
  assert.equal(readFileSync(join(dir, 'start-bridge.cmd'), 'utf8'), newStart);
  assert.equal(existsSync(join(dir, '..', 'evil.js')), false);
});

test('TextNow driver looks for the New Text button and fails fast with a clear error', async () => {
  assert.ok(NEW_MESSAGE_SELECTORS.includes('button:has-text("New Text")'));
  assert.ok(NEW_MESSAGE_SELECTORS.includes('button[aria-label="New Text"]'));
  assert.ok(
    RECIPIENT_SELECTORS.includes('input[placeholder*="name or number" i]'),
  );

  const tried = [];
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://www.textnow.com/messaging',
    async waitForTimeout() {},
    locator(selector) {
      tried.push(selector);
      const locator = {
        first: () => locator,
        async isVisible() {
          return false;
        },
        async waitFor() {
          throw new Error('not visible');
        },
      };
      return locator;
    },
  };
  const driver = createTextNowDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
  });
  const started = Date.now();
  await assert.rejects(
    () =>
      driver.send({
        to: { name: 'Jeff', phone: '+16306963304' },
        body: 'hello there',
      }),
    /Could not find the TextNow New Text or new message button/,
  );
  assert.ok(Date.now() - started < 1000);
  assert.ok(tried.includes('button:has-text("New Text")'));
});

test('TextNow driver clicks New Text, fills the recipient and composer, and sends', async () => {
  let clickedNewText = false;
  let filledRecipient = '';
  let filledBody = '';
  let clickedSend = false;
  const visible = new Set([
    'button:has-text("New Text")',
    'input[placeholder*="name or number" i]',
    'textarea[placeholder*="message" i]',
    'button[aria-label*="Send" i]',
  ]);
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    url: () => 'https://www.textnow.com/messaging',
    async waitForTimeout() {},
    locator(selector) {
      const locator = {
        first: () => locator,
        async isVisible() {
          return visible.has(selector);
        },
        async waitFor() {
          if (!visible.has(selector)) {
            throw new Error('not visible');
          }
        },
        async click() {
          if (selector === 'button:has-text("New Text")') {
            clickedNewText = true;
          }
          if (selector === 'button[aria-label*="Send" i]') {
            clickedSend = true;
          }
        },
        async fill(value) {
          if (selector.startsWith('input')) {
            filledRecipient = value;
          }
          if (selector.startsWith('textarea')) {
            filledBody = value;
          }
        },
        async evaluate() {
          return 'textarea';
        },
      };
      return locator;
    },
    keyboard: {
      async press() {},
      async insertText() {},
    },
    getByText() {
      return { async count() { return 1; } };
    },
  };
  const driver = createTextNowDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
  });
  const result = await driver.send({
    to: { name: 'Jeff', phone: '+16306963304' },
    body: 'hello there',
  });
  assert.equal(result.verified, true);
  assert.equal(clickedNewText, true);
  assert.equal(filledRecipient, '+16306963304');
  assert.equal(filledBody, 'hello there');
  assert.equal(clickedSend, true);
});

function messengerPageFixture({
  photoVisible = true,
  menuVisible = false,
  inputNeedsClick = false,
  inputNeedsMenu = false,
  inputNeverAppears = false,
} = {}) {
  const state = {
    clicked: false,
    menuClicked: false,
    attached: [],
    pressed: [],
    typed: '',
  };
  const locatorFor = (selector) => {
    const isInput = selector.includes('input[type="file"]');
    const isPhotoButton = selector === 'button[aria-label*="Attach a photo" i]';
    const isMenuPhoto = selector === '[role="menuitem"]:has-text("Photo")';
    const isComposer = selector.includes('contenteditable="true"');
    const locator = {
      first() {
        return this;
      },
      async isVisible() {
        if (isComposer) {
          return true;
        }
        if (isPhotoButton) {
          return photoVisible;
        }
        if (isMenuPhoto) {
          return menuVisible && state.clicked;
        }
        return false;
      },
      async waitFor() {
        if (!isInput) {
          throw new Error('not attached');
        }
        const ready =
          !inputNeverAppears &&
          (!inputNeedsClick ||
            (inputNeedsMenu ? state.menuClicked : state.clicked));
        if (!ready) {
          throw new Error('file input not created yet');
        }
      },
      async count() {
        if (!isInput) {
          return 0;
        }
        const ready =
          !inputNeverAppears &&
          (!inputNeedsClick ||
            (inputNeedsMenu ? state.menuClicked : state.clicked));
        return ready ? 1 : 0;
      },
      async click() {
        if (isPhotoButton) {
          state.clicked = true;
        }
        if (isMenuPhoto) {
          state.menuClicked = true;
        }
      },
      async setInputFiles(path) {
        if (!isInput) {
          throw new Error('not a file input');
        }
        state.attached.push(path);
      },
      async innerText() {
        return '';
      },
      async evaluate() {
        return false;
      },
    };
    return locator;
  };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    async waitForTimeout() {},
    url: () => 'https://www.messenger.com/e2ee/t/12345',
    locator: (selector) => locatorFor(selector),
    keyboard: {
      async press(key) {
        state.pressed.push(key);
      },
      async insertText(value) {
        state.typed += value;
      },
    },
    getByText() {
      return { async count() { return 0; } };
    },
  };
  return { page, state };
}

test('Messenger driver clicks the photo button and waits for a hidden input created after the click', async () => {
  const { page, state } = messengerPageFixture({
    inputNeedsClick: true,
  });
  const driver = createMessengerDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
    uploadInputWaitMs: 50,
  });
  const result = await driver.send({
    to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/e2ee/t/12345' },
    body: '',
    attachment: {
      path: '/tmp/beebop_manly.png',
      filename: 'beebop_manly.png',
      contentType: 'image/png',
    },
  });
  assert.equal(result.verified, true);
  assert.equal(result.picture, true);
  assert.equal(state.clicked, true);
  assert.deepEqual(state.attached, ['/tmp/beebop_manly.png']);
});

test('Messenger driver opens the photo menu and then waits for the file input', async () => {
  const { page, state } = messengerPageFixture({
    menuVisible: true,
    inputNeedsClick: true,
    inputNeedsMenu: true,
  });
  const driver = createMessengerDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
    uploadInputWaitMs: 50,
  });
  const result = await driver.send({
    to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/e2ee/t/12345' },
    body: '',
    attachment: {
      path: '/tmp/beebop_manly.png',
      filename: 'beebop_manly.png',
      contentType: 'image/png',
    },
  });
  assert.equal(result.picture, true);
  assert.equal(state.clicked, true);
  assert.equal(state.menuClicked, true);
  assert.deepEqual(state.attached, ['/tmp/beebop_manly.png']);
});

test('Messenger driver fails with the missing photo button step and sends nothing', async () => {
  const { page, state } = messengerPageFixture({
    photoVisible: false,
    inputNeedsClick: true,
  });
  const driver = createMessengerDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
    uploadInputWaitMs: 50,
  });
  await assert.rejects(
    () =>
      driver.send({
        to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/e2ee/t/12345' },
        body: '',
        attachment: {
          path: '/tmp/beebop_manly.png',
          filename: 'beebop_manly.png',
          contentType: 'image/png',
        },
      }),
    /Could not find the Messenger photo button\. The picture was not sent\./,
  );
  assert.deepEqual(state.attached, []);
  assert.equal(state.pressed.includes('Enter'), false);
});

test('Messenger driver fails with the upload input step when the input never appears', async () => {
  const { page, state } = messengerPageFixture({
    photoVisible: true,
    inputNeedsClick: true,
    inputNeverAppears: true,
  });
  const driver = createMessengerDriver({
    dataDir: '/tmp/unused',
    getPageImpl: async () => page,
    uploadInputWaitMs: 20,
  });
  await assert.rejects(
    () =>
      driver.send({
        to: { name: 'Jeff Andrews', chatUrl: 'https://www.messenger.com/e2ee/t/12345' },
        body: '',
        attachment: {
          path: '/tmp/beebop_manly.png',
          filename: 'beebop_manly.png',
          contentType: 'image/png',
        },
      }),
    /Could not find the Messenger picture upload input after opening the Messenger photo button\. The picture was not sent\./,
  );
  assert.deepEqual(state.attached, []);
});
