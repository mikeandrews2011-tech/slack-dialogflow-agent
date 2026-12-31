import { randomBytes } from 'node:crypto';

export const DEFAULT_MEDIA_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MEDIA_MAX_TOTAL_BYTES = 40 * 1024 * 1024;

function safeFilename(value) {
  const raw = String(value ?? 'picture')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (raw || 'picture').slice(0, 80);
}

/**
 * Short-lived in-memory hosting for outbound pictures. The bot puts a picture
 * here and gives the PC bridge a random URL. The URL stops working after the
 * short TTL, and old items are dropped when the store grows too large.
 */
export function createMediaStore({
  ttlMs = DEFAULT_MEDIA_TTL_MS,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
  maxTotalBytes = DEFAULT_MEDIA_MAX_TOTAL_BYTES,
  now = () => Date.now(),
} = {}) {
  const items = new Map();

  function purge() {
    const current = now();
    for (const [token, entry] of items) {
      if (entry.expiresAt <= current) {
        items.delete(token);
      }
    }
  }

  function totalBytes() {
    let total = 0;
    for (const entry of items.values()) {
      total += entry.bytes.length;
    }
    return total;
  }

  function put({ bytes, filename, contentType } = {}) {
    purge();
    const buffer = Buffer.from(bytes ?? []);
    if (buffer.length === 0) {
      const error = new Error('The picture is empty.');
      error.code = 'empty';
      throw error;
    }
    if (buffer.length > maxBytes) {
      const error = new Error('The picture is too large.');
      error.code = 'too_large';
      throw error;
    }
    while (items.size > 0 && totalBytes() + buffer.length > maxTotalBytes) {
      items.delete(items.keys().next().value);
    }
    const token = randomBytes(24).toString('base64url');
    const name = safeFilename(filename);
    const entry = {
      token,
      name,
      filename: name,
      bytes: buffer,
      contentType: String(contentType ?? '').trim() || 'image/jpeg',
      createdAt: now(),
      expiresAt: now() + ttlMs,
    };
    items.set(token, entry);
    return {
      token,
      filename: entry.filename,
      contentType: entry.contentType,
      expiresAt: entry.expiresAt,
      path: `/media/${token}/${encodeURIComponent(entry.filename)}`,
    };
  }

  function get(token) {
    purge();
    if (!token) {
      return null;
    }
    return items.get(String(token)) ?? null;
  }

  return {
    put,
    get,
    purge,
    size() {
      purge();
      return items.size;
    },
  };
}
