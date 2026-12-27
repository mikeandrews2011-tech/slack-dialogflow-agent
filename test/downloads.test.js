import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { APP_VERSIONS, DOWNLOAD_FILES } from '../src/app-versions.js';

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

test('/downloads is a public small page with both app buttons and versions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'case11-downloads-'));
  fs.writeFileSync(path.join(dir, APP_VERSIONS.windows.filename), Buffer.from('MZ-test-exe'));
  fs.writeFileSync(path.join(dir, APP_VERSIONS.windows.checkFilename), Buffer.from('@echo off\n'));
  fs.writeFileSync(path.join(dir, APP_VERSIONS.android.filename), Buffer.from('PK-test-apk'));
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
  assert.match(html, new RegExp(`href="/downloads/${APP_VERSIONS.windows.filename.replace(/\./g, '\\.')}"`));
  assert.match(html, new RegExp(`href="/downloads/${APP_VERSIONS.android.filename.replace(/\./g, '\\.')}"`));
  assert.match(html, /Download for Windows[\s\S]*v1\.2\.0/);
  assert.match(html, /Download for Android[\s\S]*v1\.0\.0/);
  assert.match(html, /CASE11-Voice-Widget-v1\.2\.0\.exe/);
  assert.match(html, /CASE11-Voice-Widget-v1\.2\.0-Check\.cmd/);
  assert.match(html, /CASE11-Voice-Android-v1\.0\.0\.apk/);
  assert.doesNotMatch(html, /xoxb|token|secret|VOICE_TOKEN/i);

  const exe = await fetch(`${ctx.baseUrl}${APP_VERSIONS.windows.route}`);
  assert.equal(exe.status, 200);
  assert.equal(exe.headers.get('content-type'), 'application/vnd.microsoft.portable-executable');
  assert.match(exe.headers.get('content-disposition') ?? '', /attachment; filename="?CASE11-Voice-Widget-v1\.2\.0\.exe"?/);
  assert.equal(await exe.text(), 'MZ-test-exe');

  const check = await fetch(`${ctx.baseUrl}${APP_VERSIONS.windows.checkRoute}`);
  assert.equal(check.status, 200);
  assert.equal(check.headers.get('content-type'), 'application/octet-stream');
  assert.match(check.headers.get('content-disposition') ?? '', /attachment; filename="?CASE11-Voice-Widget-v1\.2\.0-Check\.cmd"?/);
  assert.equal(await check.text(), '@echo off\n');

  const apk = await fetch(`${ctx.baseUrl}${APP_VERSIONS.android.route}`);
  assert.equal(apk.status, 200);
  assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.match(apk.headers.get('content-disposition') ?? '', /attachment; filename="?CASE11-Voice-Android-v1\.0\.0\.apk"?/);
  assert.equal(await apk.text(), 'PK-test-apk');

  const missing = await fetch(`${ctx.baseUrl}/downloads/not-a-file`);
  assert.equal(missing.status, 404);
});

test('backend download versions match the app versions', () => {
  const widgetPackage = JSON.parse(
    fs.readFileSync(new URL('../case11-voice-widget/package.json', import.meta.url), 'utf8'),
  );
  assert.equal(APP_VERSIONS.windows.version, widgetPackage.version);
  assert.equal(
    APP_VERSIONS.windows.filename,
    `CASE11-Voice-Widget-v${widgetPackage.version}.exe`,
  );
  assert.equal(
    APP_VERSIONS.windows.checkFilename,
    `CASE11-Voice-Widget-v${widgetPackage.version}-Check.cmd`,
  );
  assert.equal(
    APP_VERSIONS.windows.checkRoute,
    `/downloads/${APP_VERSIONS.windows.checkFilename}`,
  );
  assert.equal(DOWNLOAD_FILES.windowsCheck.filename, APP_VERSIONS.windows.checkFilename);
  assert.equal(APP_VERSIONS.android.version, '1.0.0');
  assert.equal(
    APP_VERSIONS.android.filename,
    `CASE11-Voice-Android-v${APP_VERSIONS.android.version}.apk`,
  );
});
