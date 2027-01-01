import { execFile as execFileCallback, spawn as spawnCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, win32 as pathWin32 } from 'node:path';
import { promisify } from 'node:util';

export const DEFAULT_BRIDGE_OWNER_SLACK_USER_ID = 'UCPJ17CKW';

export const PC_FOLDERS = {
  downloads: 'Downloads',
  documents: 'Documents',
  desktop: 'Desktop',
  pictures: 'Pictures',
  music: 'Music',
  videos: 'Videos',
  home: '',
};

export const PC_APPS = {
  notepad: { label: 'Notepad', target: 'notepad.exe' },
  calculator: { label: 'Calculator', target: 'calc.exe' },
  calc: { label: 'Calculator', target: 'calc.exe' },
  paint: { label: 'Paint', target: 'mspaint.exe' },
  explorer: { label: 'File Explorer', target: 'explorer.exe' },
  'file explorer': { label: 'File Explorer', target: 'explorer.exe' },
  chrome: { label: 'Chrome', target: 'chrome.exe' },
  'google chrome': { label: 'Chrome', target: 'chrome.exe' },
  edge: { label: 'Edge', target: 'msedge.exe' },
  'microsoft edge': { label: 'Edge', target: 'msedge.exe' },
  wordpad: { label: 'WordPad', target: 'write.exe' },
  settings: { label: 'Settings', target: 'ms-settings:' },
};

export const PC_COMMANDS = {
  ipconfig: { executable: 'ipconfig.exe', args: [] },
  whoami: { executable: 'whoami.exe', args: [] },
  hostname: { executable: 'hostname.exe', args: [] },
  ver: { executable: 'cmd.exe', args: ['/c', 'ver'] },
  date: { executable: 'cmd.exe', args: ['/c', 'date', '/t'] },
  time: { executable: 'cmd.exe', args: ['/c', 'time', '/t'] },
};

const MAX_OUTPUT_CHARS = 4000;
const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;
const execFile = promisify(execFileCallback);

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function key(value) {
  return clean(value).toLowerCase();
}

/**
 * Validate one PC action request. The token is checked by the HTTP server;
 * this check covers the action shape and the owner Slack user id.
 */
export function validatePcRequest(
  payload,
  { ownerSlackUserId = DEFAULT_BRIDGE_OWNER_SLACK_USER_ID } = {},
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, error: 'PC request must be a JSON object.' };
  }
  const userId = clean(payload.userId);
  const owner = clean(ownerSlackUserId);
  if (!owner) {
    return {
      ok: false,
      status: 503,
      error: 'The bridge owner Slack user id is not set.',
    };
  }
  if (!userId || userId !== owner) {
    return {
      ok: false,
      status: 403,
      error: 'Only Mike can run PC actions.',
    };
  }
  const action = key(payload.action);
  if (action === 'screenshot') {
    return { ok: true, value: { userId, action } };
  }
  if (action === 'open-folder') {
    const folderKey = key(payload.folder);
    if (!Object.prototype.hasOwnProperty.call(PC_FOLDERS, folderKey)) {
      return {
        ok: false,
        status: 400,
        error:
          'Folder must be downloads, documents, desktop, pictures, music, videos, or home.',
      };
    }
    return {
      ok: true,
      value: { userId, action, folder: folderKey },
    };
  }
  if (action === 'open-app') {
    const appKey = key(payload.app);
    if (!Object.prototype.hasOwnProperty.call(PC_APPS, appKey)) {
      return {
        ok: false,
        status: 400,
        error: 'That app is not on the PC allowlist.',
      };
    }
    return {
      ok: true,
      value: { userId, action, app: appKey },
    };
  }
  if (action === 'run') {
    const command = key(payload.command);
    if (!Object.prototype.hasOwnProperty.call(PC_COMMANDS, command)) {
      return {
        ok: false,
        status: 400,
        error: 'That command is not on the PC allowlist.',
      };
    }
    return {
      ok: true,
      value: { userId, action, command },
    };
  }
  return {
    ok: false,
    status: 400,
    error: 'action must be screenshot, open-folder, open-app, or run.',
  };
}

function launchDetached(spawnImpl, file, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(file, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (!child || typeof child.once !== 'function') {
      child?.unref?.();
      resolve();
      return;
    }
    let settled = false;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
        return;
      }
      child.unref?.();
      resolve();
    };
    const timer = setTimeout(() => finish(), 1000);
    timer.unref?.();
    child.once('error', (error) => finish(error));
    child.once('spawn', () => finish());
  });
}

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function captureScreenshotDefault(execFileImpl) {
  const dir = join(tmpdir(), 'case11-pc');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `screenshot-${randomUUID()}.png`);
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    'Add-Type -AssemblyName System.Drawing;',
    '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;',
    '$img = New-Object System.Drawing.Bitmap $b.Width, $b.Height;',
    '$g = [System.Drawing.Graphics]::FromImage($img);',
    '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size);',
    `$img.Save(${powershellQuote(file)}, [System.Drawing.Imaging.ImageFormat]::Png);`,
    '$g.Dispose(); $img.Dispose();',
  ].join(' ');
  try {
    await execFileImpl(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        script,
      ],
      { timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const bytes = readFileSync(file);
    if (bytes.length === 0) {
      throw new Error('The screenshot was empty.');
    }
    if (bytes.length > MAX_SCREENSHOT_BYTES) {
      throw new Error('The screenshot is too large.');
    }
    return bytes;
  } finally {
    try {
      unlinkSync(file);
    } catch {
      // The temp file may not exist when PowerShell failed early.
    }
  }
}

/**
 * Run allowlisted actions on Mike's Windows PC. Folder and app names are
 * checked before anything starts, and no shell string comes from the request.
 */
export function createPcActions({
  platform = process.platform,
  env = process.env,
  homeDir = env.USERPROFILE || env.HOME || homedir(),
  spawnImpl = spawnCallback,
  execFileImpl = execFile,
  screenshotImpl,
  now = () => new Date(),
} = {}) {
  const home = clean(homeDir);

  function requireWindows() {
    if (platform !== 'win32') {
      throw new Error('PC actions only run on Windows.');
    }
  }

  async function capture() {
    if (typeof screenshotImpl === 'function') {
      return screenshotImpl();
    }
    requireWindows();
    return captureScreenshotDefault(execFileImpl);
  }

  return {
    async run(request) {
      if (request.action === 'open-folder') {
        requireWindows();
        const label = PC_FOLDERS[request.folder];
        const target = label
          ? pathWin32.join(home, label)
          : home;
        await launchDetached(spawnImpl, 'explorer.exe', [target]);
        return {
          action: 'open-folder',
          folder: request.folder,
          label: label || 'Home',
        };
      }
      if (request.action === 'open-app') {
        requireWindows();
        const app = PC_APPS[request.app];
        await launchDetached(spawnImpl, 'cmd.exe', [
          '/c',
          'start',
          '',
          app.target,
        ]);
        return {
          action: 'open-app',
          app: request.app,
          label: app.label,
        };
      }
      if (request.action === 'run') {
        requireWindows();
        const command = PC_COMMANDS[request.command];
        const { stdout } = await execFileImpl(
          command.executable,
          command.args,
          {
            timeout: 15000,
            windowsHide: true,
            maxBuffer: 256 * 1024,
          },
        );
        return {
          action: 'run',
          command: request.command,
          output: clean(stdout).slice(0, MAX_OUTPUT_CHARS),
        };
      }
      if (request.action === 'screenshot') {
        const bytes = await capture();
        if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
          throw new Error('The screenshot was empty.');
        }
        if (bytes.length > MAX_SCREENSHOT_BYTES) {
          throw new Error('The screenshot is too large.');
        }
        const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
        return {
          action: 'screenshot',
          image: {
            base64: bytes.toString('base64'),
            filename: `screenshot-${stamp}.png`,
            contentType: 'image/png',
          },
        };
      }
      throw new Error('That PC action is not ready on this PC.');
    },
  };
}
