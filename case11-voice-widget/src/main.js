'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const HOST = '127.0.0.1';
const BASE_PORT = (() => {
  const value = Number(process.env.CASE11_WIDGET_PORT || 47832);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 47832;
})();
const MAX_PORT_TRIES = 10;
const BOT_BASE = String(
  process.env.CASE11_BOT_URL || 'https://slack-bot-luu5.onrender.com',
).replace(/\/+$/, '');

let activePort = BASE_PORT;
let listenCounter = 1;
let lastHeartbeat = 0;
let cachedToken = '';
let browserProcess = null;
let schemeRegistered = false;

const SCHEME = 'case11voice';

// Version comes from this app's package.json so the window label cannot drift
// from the built file name.
const WIDGET_VERSION = (() => {
  try {
    const value = require('../package.json').version;
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
})();

// Startup failures used to be invisible: a Windows GUI-subsystem exe has no
// console. Write every start, error, and exit to a log file Mike can find.
const LOG_PATH = (() => {
  const candidates = [];
  const override = String(process.env.CASE11_WIDGET_LOG || '').trim();
  if (override) candidates.push(path.resolve(override));
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'CASE11VoiceWidget', 'widget.log'));
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'CASE11VoiceWidget', 'widget.log'));
  }
  candidates.push(
    path.join(path.dirname(process.execPath), 'CASE11VoiceWidget', 'widget.log'),
  );
  candidates.push(path.join(os.tmpdir(), 'CASE11VoiceWidget', 'widget.log'));
  for (const candidate of candidates) {
    try {
      fs.mkdirSync(path.dirname(candidate), { recursive: true });
      try {
        const stat = fs.statSync(candidate);
        if (stat.size > 1024 * 1024) {
          fs.renameSync(candidate, `${candidate}.1`);
        }
      } catch {
        // The file does not exist yet.
      }
      fs.appendFileSync(candidate, '');
      return candidate;
    } catch {
      // Try the next place.
    }
  }
  return '';
})();

function log(message) {
  const line = `${new Date().toISOString()} [widget ${WIDGET_VERSION || 'unknown'}] ${String(
    message,
  ).replace(/\s+$/, '')}\n`;
  if (LOG_PATH) {
    try {
      fs.appendFileSync(LOG_PATH, line);
    } catch {
      // Never let logging stop the widget.
    }
  }
  if (process.env.CASE11_WIDGET_CONSOLE === '1') {
    try {
      process.stdout.write(line);
    } catch {
      // No console is normal for the packaged exe.
    }
  }
}

process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error?.stack || error}`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${reason?.stack || reason}`);
});
process.on('exit', (code) => {
  log(`exit code=${code}`);
});

// Register case11voice://talk for the current Windows user. No admin is needed.
function registerProtocol() {
  if (process.platform !== 'win32') return false;
  const exe = process.execPath;
  const key = `HKCU\\Software\\Classes\\${SCHEME}`;
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const fullReg = path.join(systemRoot, 'System32', 'reg.exe');
  const regExe = fs.existsSync(fullReg) ? fullReg : 'reg.exe';
  const run = (label, args) => {
    try {
      const result = spawnSync(regExe, args, {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      });
      if (result.error) {
        log(`protocol ${label} failed: ${result.error.message}`);
        return false;
      }
      if (result.status !== 0) {
        const detail = String(result.stderr || result.stdout || '').trim();
        log(`protocol ${label} failed: exit ${result.status}${detail ? ` ${detail}` : ''}`);
        return false;
      }
      log(`protocol ${label} ok`);
      return true;
    } catch (error) {
      log(`protocol ${label} threw: ${error?.message || error}`);
      return false;
    }
  };
  const ok1 = run('url', ['add', key, '/ve', '/d', 'URL:CASE11 Voice Protocol', '/f']);
  const ok2 = run('protocol', ['add', key, '/v', 'URL Protocol', '/d', '', '/f']);
  const ok3 = run('command', [
    'add',
    `${key}\\shell\\open\\command`,
    '/ve',
    '/d',
    `"${exe}" "%1"`,
    '/f',
  ]);
  log(`protocol ${SCHEME}:// registered=${ok1 && ok2 && ok3} exe=${exe}`);
  return ok1 && ok2 && ok3;
}

let widgetHtml = '';
let openHtml = '';

function loadAssets() {
  widgetHtml = fs
    .readFileSync(path.join(__dirname, 'widget.html'), 'utf8')
    .replace(/__WIDGET_VERSION__/g, WIDGET_VERSION || 'unknown');
  openHtml = fs.readFileSync(path.join(__dirname, 'open.html'), 'utf8');
}

function widgetIsOpen() {
  return Date.now() - lastHeartbeat < 5000;
}

function findBrowser() {
  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    candidates.push(
      path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  }
  return candidates.find((item) => fs.existsSync(item)) || '';
}

function makeWindowTopmost() {
  if (process.platform !== 'win32') return;
  const script = [
    'Start-Sleep -Milliseconds 1600',
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class Case11Win {',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);',
    '}',
    '"@',
    "Get-Process msedge,chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*CASE11 Talk*' } | ForEach-Object { [Case11Win]::SetWindowPos($_.MainWindowHandle, [IntPtr]-1, 0, 0, 0, 0, 3) }",
  ].join('\n');
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } catch {
    // Topmost is a nice touch; the widget still works without it.
  }
}

function openWidgetWindow() {
  if (process.platform !== 'win32') return;
  if (widgetIsOpen() || (browserProcess && browserProcess.exitCode === null)) {
    return;
  }
  const url = `http://${HOST}:${activePort}/widget?listen=${listenCounter}`;
  const browser = findBrowser();
  if (!browser) {
    log('no Edge or Chrome found; opening the widget URL with the default browser');
    try {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch (error) {
      log(`default browser open failed: ${error?.message || error}`);
    }
    return;
  }
  const profile = path.join(os.homedir(), 'AppData', 'Local', 'CASE11VoiceWidget', 'browser');
  const args = [
    `--app=${url}`,
    '--window-size=400,680',
    '--window-position=40,60',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--disable-features=Translate',
  ];
  try {
    browserProcess = spawn(browser, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    browserProcess.unref();
    log(`opened widget window with ${browser}`);
    browserProcess.on('exit', () => {
      browserProcess = null;
    });
    makeWindowTopmost();
  } catch (error) {
    browserProcess = null;
    log(`widget window failed to open: ${error?.message || error}`);
  }
}

async function getToken(force = false) {
  if (cachedToken && !force) return cachedToken;
  const response = await fetch(`${BOT_BASE}/voice/config`);
  if (!response.ok) throw new Error('The bot is not reachable.');
  const data = await response.json();
  if (!data?.token) throw new Error('The bot did not send a voice key.');
  cachedToken = String(data.token);
  return cachedToken;
}

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Request is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function proxy(req, res, pathName) {
  try {
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    const forward = async (token) => {
      const headers = { ...(token ? { 'x-voice-token': token } : {}) };
      if (body) {
        headers['content-type'] = req.headers['content-type'] || 'application/octet-stream';
      }
      if (req.headers['x-audio-filename']) {
        headers['x-audio-filename'] = req.headers['x-audio-filename'];
      }
      return fetch(`${BOT_BASE}${pathName}`, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
      });
    };
    let token = await getToken();
    let response = await forward(token);
    if (response.status === 401) {
      token = await getToken(true);
      response = await forward(token);
    }
    const data = await response.text();
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch (error) {
    sendJson(res, 502, {
      error: String(error?.message || 'The bot is not reachable right now.'),
    });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${activePort}`);
  const route = url.pathname;

  if (req.method === 'GET' && route === '/ping') {
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end('ok');
    return;
  }

  if (req.method === 'GET' && route === '/open') {
    listenCounter += 1;
    if (!widgetIsOpen()) openWidgetWindow();
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(openHtml);
    return;
  }

  if (req.method === 'GET' && route === '/widget') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(widgetHtml);
    return;
  }

  if (req.method === 'GET' && route === '/api/heartbeat') {
    lastHeartbeat = Date.now();
    sendJson(res, 200, { listen: listenCounter, open: true });
    return;
  }

  if (req.method === 'GET' && route === '/api/status') {
    sendJson(res, 200, {
      ready: true,
      scheme: SCHEME,
      schemeRegistered,
      version: WIDGET_VERSION,
      port: activePort,
    });
    return;
  }

  if (req.method === 'POST' && route === '/api/register') {
    schemeRegistered = registerProtocol();
    sendJson(res, 200, { ready: true, scheme: SCHEME, schemeRegistered });
    return;
  }

  if (req.method === 'GET' && route === '/api/config') {
    proxy(req, res, '/voice/config');
    return;
  }

  if (req.method === 'POST' && route === '/api/answer') {
    proxy(req, res, '/voice/answer');
    return;
  }

  if (req.method === 'POST' && route === '/api/transcribe') {
    proxy(req, res, '/voice/transcribe');
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found.');
});

function probeWidget(port, timeoutMs = 1500) {
  return fetch(`http://${HOST}:${port}/api/status`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
    .then(async (response) => {
      if (!response.ok) return { state: 'other' };
      const data = await response.json().catch(() => null);
      if (data && data.ready === true && data.scheme === SCHEME) {
        return { state: 'widget', data };
      }
      return { state: 'other' };
    })
    .catch(() => ({ state: 'free' }));
}

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

async function askRunningWidget(port) {
  try {
    await fetch(`http://${HOST}:${port}/open`, {
      signal: AbortSignal.timeout(3000),
    });
    return true;
  } catch {
    return false;
  }
}

async function runDiagnose() {
  const lines = [];
  lines.push('CASE11 Voice Widget diagnostics');
  lines.push(`Version: ${WIDGET_VERSION || 'unknown'}`);
  lines.push(`Platform: ${process.platform} ${process.arch}`);
  lines.push(`Program: ${process.execPath}`);
  lines.push(`Node: ${process.version}`);
  lines.push(`Log file: ${LOG_PATH || 'unavailable'}`);
  schemeRegistered = registerProtocol();
  const protocolLine =
    process.platform === 'win32'
      ? schemeRegistered
        ? `registered for ${SCHEME}://`
        : `not registered for ${SCHEME}://`
      : `not needed (not Windows; ${SCHEME}:// is skipped)`;
  lines.push(`Talk live link: ${protocolLine}`);
  const probe = await probeWidget(BASE_PORT, 2500);
  if (probe.state === 'widget') {
    lines.push(
      `Port ${BASE_PORT}: this widget is already running (v${probe.data.version || 'unknown'})`,
    );
  } else if (probe.state === 'other') {
    lines.push(
      `Port ${BASE_PORT}: in use by another program (the widget will use the next free port)`,
    );
  } else {
    lines.push(`Port ${BASE_PORT}: free`);
  }
  let botLine = 'not checked';
  try {
    const response = await fetch(`${BOT_BASE}/voice/config`, {
      signal: AbortSignal.timeout(5000),
    });
    botLine = response.ok
      ? `reachable (HTTP ${response.status})`
      : `answered HTTP ${response.status}`;
  } catch (error) {
    botLine = `not reachable (${error?.name === 'TimeoutError' ? 'timeout' : 'network error'})`;
  }
  lines.push(`Bot ${BOT_BASE}/voice/config: ${botLine}`);
  const ok = process.platform !== 'win32' || schemeRegistered;
  lines.push(`Result: ${ok ? 'OK' : 'PROBLEM FOUND'}`);
  const report = lines.join('\n');
  log(`diagnose:\n${report}`);
  console.log(report);
  process.exit(ok ? 0 : 1);
}

async function main() {
  log(
    `start version=${WIDGET_VERSION || 'unknown'} platform=${process.platform} arch=${process.arch} node=${process.version} exe=${process.execPath} log=${LOG_PATH || 'none'} bot=${BOT_BASE}`,
  );

  if (process.argv.includes('--version')) {
    console.log(WIDGET_VERSION || 'unknown');
    process.exit(0);
  }
  if (process.argv.includes('--diagnose') || process.argv.includes('--check')) {
    await runDiagnose();
    return;
  }

  try {
    loadAssets();
  } catch (error) {
    log(`could not load widget files: ${error?.message || error}`);
    process.exit(1);
  }

  schemeRegistered = registerProtocol();

  let port = BASE_PORT;
  let listening = false;
  for (let attempt = 0; attempt < MAX_PORT_TRIES; attempt += 1, port += 1) {
    try {
      await listenOn(port);
      activePort = port;
      listening = true;
      if (port !== BASE_PORT) {
        log(`port ${BASE_PORT} was busy; listening on ${port}`);
      }
      break;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') {
        log(`could not listen on ${HOST}:${port}: ${error?.message || error}`);
        process.exit(1);
      }
      const probe = await probeWidget(port);
      if (probe.state === 'widget') {
        // A second launch (for example from case11voice://talk) tells the
        // running widget to open and listen, then exits.
        log(`another widget is already running on port ${port}; asking it to open`);
        await askRunningWidget(port);
        process.exit(0);
      }
      log(`port ${port} is in use by another program`);
    }
  }
  if (!listening) {
    log(`no free port found from ${BASE_PORT} to ${port - 1}`);
    process.exit(1);
  }

  log(`listening on http://${HOST}:${activePort}`);
  if (process.env.CASE11_WIDGET_NO_WINDOW !== '1') {
    openWidgetWindow();
  }
}

main().catch((error) => {
  log(`startup failed: ${error?.stack || error}`);
  process.exit(1);
});
