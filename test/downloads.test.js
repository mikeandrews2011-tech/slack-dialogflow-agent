import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../src/app.js';

const silentLogger = { error() {}, warn() {} };

async function startTestServer(downloadsDir) {
  const app = createApp({
    signingSecret: 'test-signing-secret',
    dialogflow: { async detectIntent() { return 'Agent reply.'; } },
    postMessage: async () => {},
    downloadsDir,
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { baseUrl, close };
}

test('/downloads is a public small page with both app buttons', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'case11-downloads-'));
  fs.writeFileSync(path.join(dir, 'CASE11-Voice-Widget.exe'), Buffer.from('MZ-test-exe'));
  fs.writeFileSync(path.join(dir, 'CASE11-Voice-Android.apk'), Buffer.from('PK-test-apk'));
  const ctx = await startTestServer(dir);
  t.after(async () => {
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const page = await fetch(`${ctx.baseUrl}/downloads`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  const html = await page.text();
  assert.match(html, /CASE11 Voice/);
  assert.match(html, /Install the app, allow the warning or unknown apps, then tap Talk live in Slack\./);
  assert.match(html, /href="\/downloads\/CASE11-Voice-Widget\.exe"/);
  assert.match(html, /href="\/downloads\/CASE11-Voice-Android\.apk"/);
  assert.doesNotMatch(html, /xoxb|token|secret|VOICE_TOKEN/i);

  const exe = await fetch(`${ctx.baseUrl}/downloads/CASE11-Voice-Widget.exe`);
  assert.equal(exe.status, 200);
  assert.equal(exe.headers.get('content-type'), 'application/vnd.microsoft.portable-executable');
  assert.match(exe.headers.get('content-disposition') ?? '', /attachment; filename="?CASE11-Voice-Widget\.exe"?/);
  assert.equal(await exe.text(), 'MZ-test-exe');

  const apk = await fetch(`${ctx.baseUrl}/downloads/CASE11-Voice-Android.apk`);
  assert.equal(apk.status, 200);
  assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.match(apk.headers.get('content-disposition') ?? '', /attachment; filename="?CASE11-Voice-Android\.apk"?/);
  assert.equal(await apk.text(), 'PK-test-apk');

  const missing = await fetch(`${ctx.baseUrl}/downloads/not-a-file`);
  assert.equal(missing.status, 404);
});
