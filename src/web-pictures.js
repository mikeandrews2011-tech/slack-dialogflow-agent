import { parseDrivePictureQuestion } from './drive-pictures.js';
import { isPictureSendRequest } from './picture-send.js';
import { BROWSER_USER_AGENT } from './web.js';

export const WEB_PICTURE_MAX_BYTES = 10 * 1024 * 1024;
export const WEB_PICTURE_TIMEOUT_MS = 6000;

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const OPENVERSE_API = 'https://api.openverse.org/v1/images/';

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function sniffImageMime(bytes) {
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
  return '';
}

function extensionForMime(mimeType) {
  if (mimeType === 'image/png') {
    return 'png';
  }
  if (mimeType === 'image/gif') {
    return 'gif';
  }
  if (mimeType === 'image/webp') {
    return 'webp';
  }
  return 'jpg';
}

function pictureFilename(title, mimeType) {
  const base =
    cleanText(title)
      .replace(/[^\w -]+/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 60) || 'photo';
  return `${base}.${extensionForMime(mimeType)}`;
}

function displayTitle(value) {
  return cleanText(value)
    .replace(/^[\"']|[\"']$/g, '')
    .replace(/[?!.,;:]+$/g, '')
    .trim();
}

/**
 * Parse a Slack request for a real web photo, such as "i need a picture of
 * george clooney", "get me a photo of X", "find a picture of X", or
 * "show me a picture of X". Explicit Drive requests stay with the Drive path.
 */
export function parseWebPictureQuestion(text) {
  const raw = cleanText(text);
  if (!raw || /\bdrive\b/i.test(raw)) {
    return { matched: false, name: '' };
  }
  // A request to send a picture to a contact is handled by the picture-send
  // path. Never swap in a stock web photo for it.
  if (isPictureSendRequest(raw)) {
    return { matched: false, name: '' };
  }
  const parsed = parseDrivePictureQuestion(raw);
  if (!parsed.matched || !parsed.name) {
    return { matched: false, name: '' };
  }
  return { matched: true, name: parsed.name };
}

async function fetchJson(url, { fetchImpl, timeoutMs }) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) {
    throw new Error(`HTTP ${response?.status ?? 'error'}`);
  }
  return response.json();
}

async function fetchImageBytes(url, { fetchImpl, timeoutMs, maxBytes }) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    throw new Error('Bad image URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Bad image URL scheme.');
  }
  const response = await fetchImpl(parsed.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'image/jpeg,image/png,image/gif,image/webp,*/*;q=0.5',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) {
    throw new Error(`HTTP ${response?.status ?? 'error'}`);
  }
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('Image is too large for Slack.');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new Error('Image is empty or too large for Slack.');
  }
  const mimeType = sniffImageMime(bytes);
  if (!mimeType) {
    throw new Error('The download is not a jpg, png, gif, or webp image.');
  }
  return { bytes, mimeType };
}

async function verifySourcePage(url, { fetchImpl, timeoutMs }) {
  if (!url) {
    return '';
  }
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    const response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ok = response?.ok === true;
    try {
      await response?.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    return ok ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function pagesFrom(data) {
  const pages = data?.query?.pages;
  if (Array.isArray(pages)) {
    return pages;
  }
  if (pages && typeof pages === 'object') {
    return Object.values(pages);
  }
  return [];
}

async function findWikipediaPhoto(name, { fetchImpl, timeoutMs, maxBytes }) {
  const searchParams = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    gsrsearch: name,
    gsrlimit: '3',
    gsrnamespace: '0',
    prop: 'pageimages',
    piprop: 'thumbnail|name',
    pithumbsize: '1000',
  });
  const data = await fetchJson(`${WIKIPEDIA_API}?${searchParams}`, {
    fetchImpl,
    timeoutMs,
  });
  const pages = pagesFrom(data)
    .filter((page) => page?.thumbnail?.source && page?.pageimage)
    .sort((left, right) => Number(left.index ?? 99) - Number(right.index ?? 99));
  for (const page of pages) {
    let imageUrl = cleanText(page.thumbnail.source);
    let sourcePage = '';
    let sourceLabel = 'Wikipedia';
    if (page.pageimage) {
      const commonsParams = new URLSearchParams({
        action: 'query',
        format: 'json',
        formatversion: '2',
        prop: 'imageinfo',
        iiprop: 'url|extmetadata',
        iiurlwidth: '1000',
        titles: `File:${page.pageimage}`,
      });
      try {
        const commons = await fetchJson(`${COMMONS_API}?${commonsParams}`, {
          fetchImpl,
          timeoutMs,
        });
        const info = pagesFrom(commons)[0]?.imageinfo?.[0];
        if (info) {
          imageUrl = cleanText(info.thumburl || info.url || imageUrl);
          sourcePage = cleanText(
            info.descriptionurl ||
              `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(page.pageimage)}`,
          );
          sourceLabel = 'Wikimedia Commons';
        }
      } catch {
        // Keep the Wikipedia page image if the Commons check fails.
      }
    }
    try {
      const downloaded = await fetchImageBytes(imageUrl, {
        fetchImpl,
        timeoutMs,
        maxBytes,
      });
      const verifiedSource = await verifySourcePage(sourcePage, {
        fetchImpl,
        timeoutMs,
      });
      const title = cleanText(page.title) || displayTitle(name);
      return {
        title,
        sourceLabel,
        sourcePage: verifiedSource || sourcePage,
        link: verifiedSource || imageUrl,
        ...downloaded,
      };
    } catch {
      // Try the next Wikipedia result or the next source.
    }
  }
  return null;
}

async function findOpenversePhoto(name, { fetchImpl, timeoutMs, maxBytes }) {
  const params = new URLSearchParams({
    q: name,
    page_size: '5',
    license_type: 'commercial,modification',
  });
  const data = await fetchJson(`${OPENVERSE_API}?${params}`, {
    fetchImpl,
    timeoutMs,
  });
  const results = Array.isArray(data?.results) ? data.results : [];
  for (const result of results) {
    const candidates = [result?.thumbnail, result?.url].filter(Boolean);
    for (const imageUrl of candidates) {
      try {
        const downloaded = await fetchImageBytes(imageUrl, {
          fetchImpl,
          timeoutMs,
          maxBytes,
        });
        const license = cleanText(
          result?.license
            ? `${result.license}${result.license_version ? ` ${result.license_version}` : ''}`
            : '',
        );
        const sourceLabel = license
          ? `Openverse (${license})`
          : 'Openverse';
        const title = displayTitle(result?.title) || displayTitle(name);
        const verifiedSource = await verifySourcePage(
          result?.foreign_landing_url,
          { fetchImpl, timeoutMs },
        );
        return {
          title,
          sourceLabel,
          sourcePage: verifiedSource || cleanText(result?.foreign_landing_url),
          link: verifiedSource || imageUrl,
          ...downloaded,
        };
      } catch {
        // Try the next Openverse result.
      }
    }
  }
  return null;
}

/**
 * Find and download one real, openly licensed photo for a named person or
 * thing. Wikipedia/Commons is tried first, then Openverse. It only returns
 * bytes that pass the jpg/png/gif/webp check. It never makes an image.
 */
export function createWebPictureService({
  fetchImpl = fetch,
  logger = console,
  timeoutMs = WEB_PICTURE_TIMEOUT_MS,
  maxBytes = WEB_PICTURE_MAX_BYTES,
} = {}) {
  async function handle(text) {
    const parsed = parseWebPictureQuestion(text);
    if (!parsed.matched) {
      return { handled: false, reply: '' };
    }
    const name = parsed.name;
    let photo = null;
    try {
      photo = await findWikipediaPhoto(cleanText(name), {
        fetchImpl,
        timeoutMs,
        maxBytes,
      });
    } catch (error) {
      logger?.warn?.(
        'Wikipedia picture lookup failed for %s: %s',
        name,
        error?.message ?? error,
      );
    }
    if (!photo) {
      try {
        photo = await findOpenversePhoto(cleanText(name), {
          fetchImpl,
          timeoutMs,
          maxBytes,
        });
      } catch (error) {
        logger?.warn?.(
          'Openverse picture lookup failed for %s: %s',
          name,
          error?.message ?? error,
        );
      }
    }
    if (!photo) {
      return {
        handled: true,
        reply:
          `I could not find a real photo of ${cleanText(name)}. ` +
          'I can check your Google Drive photos or make an AI picture instead.',
      };
    }
    const title = cleanText(photo.title) || displayTitle(name);
    const caption = `${title}, photo from ${photo.sourceLabel}.`;
    return {
      handled: true,
      reply: caption,
      image: {
        filename: pictureFilename(title, photo.mimeType),
        title,
        bytes: photo.bytes,
        contentType: photo.mimeType,
        usedThumbnail: false,
        link: photo.link || photo.sourcePage || '',
      },
    };
  }

  return { handle };
}
