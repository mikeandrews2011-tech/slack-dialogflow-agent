import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';

import {
  DEFAULT_ATTACHMENT_HOSTS,
  MAX_BRIDGE_ATTACHMENT_BYTES,
} from './lib.js';

const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
]);

function extensionMime(ext) {
  switch (ext.toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.bmp':
      return 'image/bmp';
    default:
      return 'image/jpeg';
  }
}

/** Find the real image type from the first bytes. Returns '' when unknown. */
export function sniffAttachmentMime(bytes) {
  const buffer = Buffer.from(bytes ?? []);
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp';
  }
  return '';
}

function safeName(value, fallbackExt = '.jpg') {
  const base = basename(String(value ?? 'picture'))
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  if (!base) {
    return `picture${fallbackExt}`;
  }
  return IMAGE_EXTENSIONS.has(extname(base).toLowerCase())
    ? base
    : `${base}${fallbackExt}`;
}

export function allowedAttachmentHosts({ hosts = [], env = process.env } = {}) {
  const set = new Set(DEFAULT_ATTACHMENT_HOSTS);
  for (const host of hosts) {
    const value = String(host ?? '').trim().toLowerCase();
    if (value) {
      set.add(value);
    }
  }
  const raw = String(env.BRIDGE_ATTACHMENT_HOSTS ?? '');
  for (const host of raw.split(/[,\s]+/)) {
    const value = host.trim().toLowerCase();
    if (value) {
      set.add(value);
    }
  }
  return set;
}

/**
 * Allowed local folders for an attachment path. The bridge only reads image
 * files inside its own data folder or folders Mike allows on the PC.
 */
export function allowedAttachmentDirs({ dataDir, env = process.env } = {}) {
  const dirs = [];
  if (dataDir) {
    dirs.push(resolve(dataDir));
  }
  const raw = String(env.BRIDGE_ALLOWED_DIRS ?? '');
  for (const part of raw.split(/[;,]+/)) {
    const value = part.trim();
    if (value) {
      dirs.push(resolve(value));
    }
  }
  return dirs;
}

function insideDir(filePath, dir) {
  const root = resolve(dir);
  const target = resolve(filePath);
  if (target === root) {
    return false;
  }
  return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function validateImageBytes(bytes, fallbackExt) {
  if (bytes.length === 0) {
    throw new Error('The picture file is empty.');
  }
  if (bytes.length > MAX_BRIDGE_ATTACHMENT_BYTES) {
    throw new Error('The picture is too large. Use a picture under 8 MB.');
  }
  const mime = sniffAttachmentMime(bytes);
  if (!mime) {
    throw new Error('The file is not a jpg, png, gif, webp, or bmp picture.');
  }
  return mime || extensionMime(fallbackExt);
}

function checkLocalPath(attachment, { dataDir, env }) {
  const rawPath = String(attachment.path ?? '').trim();
  if (!rawPath) {
    throw new Error('Attachment path is empty.');
  }
  const filePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(rawPath);
  const ext = extname(filePath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error('Attachment path must be a jpg, png, gif, webp, or bmp picture.');
  }
  const dirs = allowedAttachmentDirs({ dataDir, env });
  if (dirs.length === 0 || !dirs.some((dir) => insideDir(filePath, dir))) {
    throw new Error(
      'That picture path is outside the folders the bridge may read. Put the picture in the bridge data folder or set BRIDGE_ALLOWED_DIRS.',
    );
  }
  if (!existsSync(filePath)) {
    throw new Error('The picture file was not found on this PC.');
  }
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new Error(`Could not read the picture file: ${error?.message ?? error}`);
  }
  if (bytes.length > MAX_BRIDGE_ATTACHMENT_BYTES) {
    throw new Error('The picture is too large. Use a picture under 8 MB.');
  }
  const mime = validateImageBytes(bytes, ext);
  return {
    path: filePath,
    filename: safeName(attachment.filename || basename(filePath), ext),
    contentType: mime,
    cleanup: () => {},
  };
}

async function downloadUrl(attachment, { requestId, dataDir, fetchImpl, env, hosts }) {
  const url = String(attachment.url ?? '').trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The picture link is not valid.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('The picture link must start with http or https.');
  }
  const allowed = allowedAttachmentHosts({ hosts, env });
  if (!allowed.has(parsed.hostname.toLowerCase())) {
    throw new Error('The picture link is not from the CASE11 server.');
  }
  let response;
  try {
    response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    throw new Error(`Could not download the picture: ${error?.message ?? error}`);
  }
  if (!response?.ok) {
    throw new Error(`Could not download the picture: the server returned HTTP ${response?.status ?? 'error'}.`);
  }
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BRIDGE_ATTACHMENT_BYTES) {
    throw new Error('The picture is too large. Use a picture under 8 MB.');
  }
  const type = String(response.headers?.get?.('content-type') ?? '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (type && !type.startsWith('image/') && type !== 'application/octet-stream') {
    throw new Error('The link does not point to a picture.');
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`Could not download the picture: ${error?.message ?? error}`);
  }
  const mime = validateImageBytes(bytes, extname(String(attachment.filename ?? '')));
  const fallbackExt =
    mime === 'image/png'
      ? '.png'
      : mime === 'image/gif'
        ? '.gif'
        : mime === 'image/webp'
          ? '.webp'
          : mime === 'image/bmp'
            ? '.bmp'
            : '.jpg';
  const name = safeName(attachment.filename || parsed.pathname.split('/').pop(), fallbackExt);
  const tmpDir = join(resolve(dataDir || '.'), 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const safeRequest = String(requestId ?? 'picture').replace(/[^\w-]+/g, '_');
  const tmpPath = join(tmpDir, `${safeRequest}-${Date.now()}-${name}`);
  writeFileSync(tmpPath, bytes);
  return {
    path: tmpPath,
    filename: name,
    contentType: mime,
    usedTemporaryFile: true,
    cleanup: () => {
      try {
        unlinkSync(tmpPath);
      } catch {
        // The temp file may already be gone.
      }
    },
  };
}

/**
 * Turn a validated attachment into a local picture file for the driver.
 * A URL is downloaded to a temp file under the bridge data folder. A local
 * path is only read inside folders the bridge is allowed to use. The caller
 * must call cleanup() after the send to remove any temp file.
 */
export async function resolveAttachment(
  attachment,
  {
    requestId = '',
    dataDir,
    fetchImpl = fetch,
    env = process.env,
    hosts = [],
  } = {},
) {
  if (!attachment || typeof attachment !== 'object') {
    return null;
  }
  if (attachment.url) {
    return downloadUrl(attachment, { requestId, dataDir, fetchImpl, env, hosts });
  }
  return checkLocalPath(attachment, { dataDir, env });
}
