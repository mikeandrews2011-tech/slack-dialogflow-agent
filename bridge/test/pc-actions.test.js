import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridgeServer } from '../server.js';
import { createPcActions, validatePcRequest } from '../pc-actions.js';

const TOKEN = 'test-bridge-token';
const OWNER = 'UCPJ17CKW';
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

function fakeSpawn() {
  const calls = [];
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options });
    return {
      once(event, callback) {
        if (event === 'spawn') {
          setImmediate(callback);
        }
      },
      unref() {},
    };
  };
  return { calls, spawnImpl };
}

test('PC request validation allows only the owner and allowlisted actions', () => {
  assert.equal(validatePcRequest({}, { ownerSlackUserId: OWNER }).status, 403);
  assert.equal(
    validatePcRequest(
      { userId: 'UOTHER', action: 'screenshot' },
      { ownerSlackUserId: OWNER },
    ).status,
    403,
  );
  assert.equal(
    validatePcRequest(
      { userId: OWNER, action: 'open-folder', folder: 'downloads' },
      { ownerSlackUserId: OWNER },
    ).ok,
    true,
  );
  assert.equal(
    validatePcRequest(
      { userId: OWNER, action: 'open-folder', folder: '../Windows' },
      { ownerSlackUserId: OWNER },
    ).ok,
    false,
  );
  assert.equal(
    validatePcRequest(
      { userId: OWNER, action: 'open-app', app: 'powershell' },
      { ownerSlackUserId: OWNER },
    ).ok,
    false,
  );
  assert.equal(
    validatePcRequest(
      { userId: OWNER, action: 'run', command: 'del *' },
      { ownerSlackUserId: OWNER },
    ).ok,
    false,
  );
});

test('PC actions open known folders and apps, run simple commands, and take screenshots', async () => {
  const spawn = fakeSpawn();
  const execCalls = [];
  const actions = createPcActions({
    platform: 'win32',
    homeDir: 'C:\\Users\\mikea',
    spawnImpl: spawn.spawnImpl,
    execFileImpl: async (file, args, options) => {
      execCalls.push({ file, args, options });
      return { stdout: 'Windows IP Configuration\r\n' };
    },
    screenshotImpl: async () => PNG_BYTES,
    now: () => new Date('2027-01-01T16:30:00Z'),
  });

  const folder = await actions.run({ action: 'open-folder', folder: 'downloads' });
  assert.equal(folder.label, 'Downloads');
  assert.equal(spawn.calls[0].file, 'explorer.exe');
  assert.deepEqual(spawn.calls[0].args, ['C:\\Users\\mikea\\Downloads']);

  const app = await actions.run({ action: 'open-app', app: 'notepad' });
  assert.equal(app.label, 'Notepad');
  assert.equal(spawn.calls[1].file, 'cmd.exe');
  assert.deepEqual(spawn.calls[1].args, ['/c', 'start', '', 'notepad.exe']);

  const run = await actions.run({ action: 'run', command: 'ipconfig' });
  assert.equal(execCalls[0].file, 'ipconfig.exe');
  assert.match(run.output, /Windows IP Configuration/);

  const shot = await actions.run({ action: 'screenshot' });
  assert.equal(shot.image.contentType, 'image/png');
  assert.equal(
    Buffer.from(shot.image.base64, 'base64').equals(PNG_BYTES),
    true,
  );
  assert.match(shot.image.filename, /^screenshot-20270101T163000\.png$/);
});

test('bridge /pc needs the token and owner user id, then returns action results', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'case11-bridge-pc-'));
  const actions = createPcActions({
    platform: 'win32',
    homeDir: 'C:\\Users\\mikea',
    spawnImpl: fakeSpawn().spawnImpl,
    screenshotImpl: async () => PNG_BYTES,
  });
  const bridge = createBridgeServer({
    token: TOKEN,
    pcActions: actions,
    ownerSlackUserId: OWNER,
    dataDir,
    logger: { log() {}, warn() {}, error() {} },
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const baseUrl = `http://127.0.0.1:${bridge.server.address().port}`;
  t.after(async () => {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const post = async (body, token = TOKEN) => {
    const response = await fetch(`${baseUrl}/pc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-bridge-token': token } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };

  const denied = await post({ userId: OWNER, action: 'screenshot' }, '');
  assert.equal(denied.status, 401);

  const wrongUser = await post({ userId: 'UOTHER', action: 'screenshot' });
  assert.equal(wrongUser.status, 403);
  assert.equal(wrongUser.data.ok, false);

  const opened = await post({
    userId: OWNER,
    action: 'open-folder',
    folder: 'downloads',
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.data.ok, true);
  assert.equal(opened.data.label, 'Downloads');

  const shot = await post({ userId: OWNER, action: 'screenshot' });
  assert.equal(shot.status, 200);
  assert.equal(shot.data.ok, true);
  assert.equal(
    Buffer.from(shot.data.image.base64, 'base64').equals(PNG_BYTES),
    true,
  );
});
