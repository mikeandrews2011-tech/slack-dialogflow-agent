'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAIN_PATH = require.resolve('../src/main.js');
const PACKAGE_VERSION = require('../package.json').version;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function tempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'case11-widget-'));
  return { dir, file: path.join(dir, 'widget.log') };
}

function startWidget(port, { logFile, botUrl = 'http://127.0.0.1:1', args = [] } = {}) {
  const child = spawn(process.execPath, [MAIN_PATH, ...args], {
    env: {
      ...process.env,
      CASE11_WIDGET_PORT: String(port),
      CASE11_WIDGET_LOG: logFile,
      CASE11_WIDGET_NO_WINDOW: '1',
      CASE11_BOT_URL: botUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  return {
    child,
    output: () => output,
    exited: new Promise((resolve) => child.once('exit', (code) => resolve(code))),
  };
}

async function waitForWidget(port, timeoutMs = 8000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return await response.json();
    } catch {
      // The server is not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`widget did not answer on port ${port}`);
}

function stop(child) {
  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
}

function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

test('widget serves the local API, closes the handoff page, and writes a log', async (t) => {
  const port = await freePort();
  const { dir, file } = tempLog();
  const widget = startWidget(port, { logFile: file });
  t.after(() => {
    stop(widget.child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const status = await waitForWidget(port);
  assert.equal(status.ready, true);
  assert.equal(status.scheme, 'case11voice');
  assert.equal(status.version, PACKAGE_VERSION);
  assert.equal(status.port, port);

  const ping = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal(await ping.text(), 'ok');

  const widgetPage = await fetch(`http://127.0.0.1:${port}/widget`);
  const widgetHtml = await widgetPage.text();
  assert.ok(widgetHtml.includes(`v${PACKAGE_VERSION}`));
  assert.doesNotMatch(widgetHtml, /__WIDGET_VERSION__/);

  const open = await fetch(`http://127.0.0.1:${port}/open`);
  assert.equal(open.status, 200);
  const openHtml = await open.text();
  assert.ok(openHtml.includes('window.close();'));

  const heartbeat = await fetch(`http://127.0.0.1:${port}/api/heartbeat`);
  assert.deepEqual(await heartbeat.json(), { listen: 2, open: true });

  const log = readLog(file);
  assert.ok(log.includes('start version=1.2.0'));
  assert.ok(log.includes(`listening on http://127.0.0.1:${port}`));
  assert.doesNotMatch(log, /token|secret/i);
});

test('a second launch asks the running widget to open and exits 0', async (t) => {
  const port = await freePort();
  const first = tempLog();
  const second = tempLog();
  const running = startWidget(port, { logFile: first.file });
  t.after(() => {
    stop(running.child);
    fs.rmSync(first.dir, { recursive: true, force: true });
    fs.rmSync(second.dir, { recursive: true, force: true });
  });
  await waitForWidget(port);

  const again = startWidget(port, { logFile: second.file });
  const code = await again.exited;
  assert.equal(code, 0);
  assert.match(readLog(second.file), /already running/);
  const status = await waitForWidget(port);
  assert.equal(status.ready, true);
});

test('a busy port held by another program moves the widget to the next port', async (t) => {
  const base = await freePort();
  const other = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('not the widget');
  });
  await new Promise((resolve) => other.listen(base, '127.0.0.1', resolve));
  const { dir, file } = tempLog();
  const widget = startWidget(base, { logFile: file });
  t.after(() => {
    stop(widget.child);
    other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const status = await waitForWidget(base + 1);
  assert.equal(status.ready, true);
  assert.equal(status.port, base + 1);
  assert.ok(readLog(file).includes(`port ${base} is in use by another program`));
});

test('--diagnose prints a report, hides the voice key, and leaves no server', async (t) => {
  const port = await freePort();
  const { dir, file } = tempLog();
  const bot = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: 'do-not-print-this-key' }));
  });
  await new Promise((resolve) => bot.listen(0, '127.0.0.1', resolve));
  const botUrl = `http://127.0.0.1:${bot.address().port}`;
  const check = startWidget(port, { logFile: file, botUrl, args: ['--diagnose'] });
  t.after(() => {
    stop(check.child);
    bot.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const code = await check.exited;
  assert.equal(code, 0);
  const output = check.output();
  assert.match(output, /CASE11 Voice Widget diagnostics/);
  assert.ok(output.includes(`Version: ${PACKAGE_VERSION}`));
  assert.match(output, /Talk live link:/);
  assert.ok(output.includes(`Port ${port}: free`));
  assert.ok(output.includes('reachable (HTTP 200)'));
  assert.ok(output.includes('Result: OK'));
  assert.doesNotMatch(output, /do-not-print-this-key/);
  assert.match(readLog(file), /diagnose:/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/status`));
});

test('--diagnose reports a running widget and an unreachable bot without failing', async (t) => {
  const port = await freePort();
  const first = tempLog();
  const second = tempLog();
  const running = startWidget(port, { logFile: first.file });
  t.after(() => {
    stop(running.child);
    fs.rmSync(first.dir, { recursive: true, force: true });
    fs.rmSync(second.dir, { recursive: true, force: true });
  });
  await waitForWidget(port);

  const check = startWidget(port, { logFile: second.file, args: ['--diagnose'] });
  const code = await check.exited;
  assert.equal(code, 0);
  const output = check.output();
  assert.ok(output.includes(`Port ${port}: this widget is already running`));
  assert.ok(output.includes('not reachable'));
  assert.ok(output.includes('Result: OK'));
});
