import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge');

// Public bridge files that the PC updater may download. .env, data, and
// node_modules are never listed.
export const BRIDGE_DIST_FILES = [
  'lib.js',
  'attachment.js',
  'pc-actions.js',
  'server.js',
  'browser.js',
  'update-bridge.js',
  'drivers/messenger.js',
  'drivers/textnow.js',
  'drivers/textnow-call.js',
  'package.json',
  'start-bridge.cmd',
  'UPDATE-BRIDGE.cmd',
  'README.md',
];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function readBridgeText(rel) {
  try {
    return readFileSync(join(BRIDGE_DIR, rel), 'utf8');
  } catch {
    return null;
  }
}

export function getBridgeVersion() {
  try {
    const parsed = JSON.parse(readBridgeText('package.json') ?? '{}');
    return String(parsed?.version ?? '').trim();
  } catch {
    return '';
  }
}

export function getBridgeManifest({ basePath = '/bridge' } = {}) {
  const version = getBridgeVersion();
  const files = [];
  for (const rel of BRIDGE_DIST_FILES) {
    const text = readBridgeText(rel);
    if (text === null) {
      continue;
    }
    files.push({
      path: rel,
      url: `${basePath}/file?path=${encodeURIComponent(rel)}`,
      sha256: sha256(text),
    });
  }
  return { version, files };
}

export function getBridgeFile(rel) {
  const path = String(rel ?? '').trim();
  if (!BRIDGE_DIST_FILES.includes(path)) {
    return null;
  }
  return readBridgeText(path);
}
