import { timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = '1.10.0';
export const MAX_BRIDGE_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_HOSTS = ['slack-bot-luu5.onrender.com'];

const ATTACHMENT_EXTENSIONS = /\.(?:jpe?g|png|gif|webp|bmp)$/i;

const MESSENGER_HOSTS = new Set([
  'messenger.com',
  'www.messenger.com',
  'm.me',
  'www.m.me',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
]);

export function tokenMatches(expected, actual) {
  const left = String(expected ?? '');
  const right = String(actual ?? '');
  if (!left || !right) {
    return false;
  }
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function isMessengerUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 500) {
    return false;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (!MESSENGER_HOSTS.has(host)) {
    return false;
  }
  const path = url.pathname.replace(/\/+$/g, '');
  if (!path) {
    return false;
  }
  if (
    (host === 'facebook.com' ||
      host === 'www.facebook.com' ||
      host === 'm.facebook.com') &&
    !/^\/messages(?:\/|$)/i.test(path)
  ) {
    return false;
  }
  if (
    (host === 'messenger.com' || host === 'www.messenger.com') &&
    !/^\/t(?:\/|$)/i.test(path) &&
    !/^\/e2ee(?:\/|$)/i.test(path)
  ) {
    return false;
  }
  return true;
}

export function validateSendRequest(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Send request must be a JSON object.' };
  }
  const requestId = String(payload.requestId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(requestId)) {
    return { ok: false, error: 'requestId is missing or not valid.' };
  }
  const channel = String(payload.channel ?? '').trim().toLowerCase();
  if (channel !== 'textnow' && channel !== 'messenger' && channel !== 'call') {
    return { ok: false, error: 'channel must be textnow, messenger, or call.' };
  }
  if (
    payload.attachment !== undefined &&
    payload.attachment !== null &&
    channel !== 'messenger'
  ) {
    return { ok: false, error: 'Pictures can only be sent on Messenger.' };
  }
  const to = payload.to && typeof payload.to === 'object' ? payload.to : {};
  const name = String(to.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (channel === 'call' || channel === 'textnow') {
    const phone = String(to.phone ?? '').replace(/\s+/g, ' ').trim();
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      return {
        ok: false,
        error: `A valid phone number is required for ${
          channel === 'call' ? 'a call' : 'TextNow'
        }.`,
      };
    }
    if (channel === 'call') {
      return {
        ok: true,
        value: {
          requestId,
          channel,
          to: { name, phone },
        },
      };
    }
    const body = String(payload.body ?? '').trim();
    if (!body) {
      return { ok: false, error: 'Message body is empty.' };
    }
    if (body.length > 2000) {
      return { ok: false, error: 'Message body is too long.' };
    }
    return {
      ok: true,
      value: {
        requestId,
        channel,
        to: { name, phone },
        body,
      },
    };
  }
  const body = String(payload.body ?? '').trim();
  if (body.length > 2000) {
    return { ok: false, error: 'Message body is too long.' };
  }
  let attachment = null;
  if (payload.attachment !== undefined && payload.attachment !== null) {
    if (channel !== 'messenger') {
      return { ok: false, error: 'Pictures can only be sent on Messenger.' };
    }
    if (
      typeof payload.attachment !== 'object' ||
      Array.isArray(payload.attachment)
    ) {
      return { ok: false, error: 'Attachment must be a JSON object.' };
    }
    const raw = payload.attachment;
    const url = String(raw.url ?? '').trim();
    const path = String(raw.path ?? '').trim();
    if ((!url && !path) || (url && path)) {
      return {
        ok: false,
        error: 'Attachment needs exactly one of url or path.',
      };
    }
    if (url) {
      if (url.length > 2000) {
        return { ok: false, error: 'Attachment URL is too long.' };
      }
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, error: 'Attachment URL is not valid.' };
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, error: 'Attachment URL must be http or https.' };
      }
    }
    if (path) {
      if (path.length > 1000 || path.includes('\0')) {
        return { ok: false, error: 'Attachment path is not valid.' };
      }
      if (!ATTACHMENT_EXTENSIONS.test(path)) {
        return {
          ok: false,
          error: 'Attachment path must be a jpg, png, gif, webp, or bmp picture.',
        };
      }
    }
    const filename = String(raw.filename ?? '')
      .replace(/[^\w.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 100);
    const contentType = String(raw.contentType ?? '').trim().slice(0, 80);
    attachment = url
      ? { url, ...(filename ? { filename } : {}), ...(contentType ? { contentType } : {}) }
      : { path, ...(filename ? { filename } : {}), ...(contentType ? { contentType } : {}) };
  }
  if (!body && !attachment) {
    return { ok: false, error: 'Message body is empty.' };
  }
  const chatUrl = String(to.chatUrl ?? '').trim();
  if (!isMessengerUrl(chatUrl)) {
    return { ok: false, error: 'A valid Messenger chat link is required.' };
  }
  return {
    ok: true,
    value: {
      requestId,
      channel,
      to: { name, chatUrl },
      ...(body ? { body } : {}),
      ...(attachment ? { attachment } : {}),
    },
  };
}

export function loadEnvFile(file) {
  if (!existsSync(file)) {
    return;
  }
  const text = readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = value;
    }
  }
}

export function readJsonFile(file, fallback) {
  if (!file || !existsSync(file)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonFile(file, value) {
  if (!file) {
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2));
  renameSync(temp, file);
}

export function bridgeDir() {
  return dirname(fileURLToPath(import.meta.url));
}

export function defaultDataDir() {
  return process.env.BRIDGE_DATA_DIR?.trim() || `${bridgeDir()}/data`;
}
