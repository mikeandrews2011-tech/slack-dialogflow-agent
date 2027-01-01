#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BRIDGE_VERSION } from './lib.js';

export const DEFAULT_UPDATE_URL = 'https://slack-bot-luu5.onrender.com';

// Only these files can be written by the updater. .env, data, and node_modules
// are never touched.
export const BRIDGE_UPDATE_FILES = [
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

function normalizeBase(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

/**
 * Ask the Render server for the newest bridge files and replace the local
 * copies that differ. It is best effort: a missing network or old server
 * never stops the bridge from starting.
 */
export async function updateBridge({
  baseUrl = process.env.BRIDGE_UPDATE_URL || DEFAULT_UPDATE_URL,
  fetchImpl = fetch,
  dir = dirname(fileURLToPath(import.meta.url)),
  logger = console,
  timeoutMs = 12000,
  force = false,
} = {}) {
  const base = normalizeBase(baseUrl);
  const root = resolve(dir);
  if (!base) {
    return { updated: false, reason: 'no-url', version: BRIDGE_VERSION, files: [] };
  }
  let manifest;
  try {
    const response = await fetchImpl(`${base}/bridge/manifest`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response?.ok) {
      throw new Error(`HTTP ${response?.status ?? 'error'}`);
    }
    manifest = await response.json();
  } catch (error) {
    logger?.warn?.(
      `Bridge update check skipped: ${error?.message ?? error}`,
    );
    return {
      updated: false,
      reason: 'no-answer',
      version: BRIDGE_VERSION,
      files: [],
    };
  }
  const remoteVersion = String(manifest?.version ?? '').trim();
  if (!remoteVersion || !Array.isArray(manifest?.files)) {
    return {
      updated: false,
      reason: 'bad-manifest',
      version: BRIDGE_VERSION,
      files: [],
    };
  }
  if (!force && remoteVersion === BRIDGE_VERSION) {
    return {
      updated: false,
      reason: 'current',
      version: BRIDGE_VERSION,
      files: [],
    };
  }
  const updatedFiles = [];
  for (const item of manifest.files) {
    const rel = String(item?.path ?? '').trim();
    if (!BRIDGE_UPDATE_FILES.includes(rel)) {
      continue;
    }
    const url = String(item?.url ?? '').trim();
    if (!url) {
      continue;
    }
    const absoluteUrl = /^https?:\/\//i.test(url)
      ? url
      : `${base}${url.startsWith('/') ? '' : '/'}${url}`;
    const target = join(root, rel);
    let current = null;
    try {
      if (existsSync(target)) {
        current = readFileSync(target, 'utf8');
      }
    } catch {
      current = null;
    }
    const expected = String(item?.sha256 ?? '');
    if (!force && current !== null && expected && sha256(current) === expected) {
      continue;
    }
    try {
      const response = await fetchImpl(absoluteUrl, {
        headers: { accept: 'text/plain, */*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response?.ok) {
        throw new Error(`HTTP ${response?.status ?? 'error'}`);
      }
      const text = await response.text();
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error('empty file');
      }
      if (expected && sha256(text) !== expected) {
        throw new Error('checksum mismatch');
      }
      mkdirSync(dirname(target), { recursive: true });
      const temp = `${target}.update.tmp`;
      writeFileSync(temp, text, 'utf8');
      renameSync(temp, target);
      updatedFiles.push(rel);
    } catch (error) {
      logger?.warn?.(`Bridge could not update ${rel}: ${error?.message ?? error}`);
    }
  }
  const updated = updatedFiles.length > 0;
  if (updated) {
    logger?.log?.(
      `Bridge updated to ${remoteVersion}: ${updatedFiles.join(', ')}`,
    );
  }
  return {
    updated,
    reason: updated ? 'updated' : 'nothing-changed',
    version: remoteVersion,
    fromVersion: BRIDGE_VERSION,
    files: updatedFiles,
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const result = await updateBridge();
  if (result.updated) {
    console.log(
      `The bridge files were updated to ${result.version}. The bridge will start the new version now.`,
    );
  }
  process.exit(0);
}
