import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

import { BROWSER_USER_AGENT, isBlockedIp, normalizeUrl } from './web.js';

export const NO_REAL_SOURCE_REPLY =
  'I could not find a real source for that link, so I will not send it.';
export const REPLY_LINK_TIMEOUT_MS = 3000;
export const REPLY_LINK_MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

/**
 * Collect every http(s) URL in a reply, including bare URLs, autolinks, Slack
 * links, Markdown links, and Markdown image links.
 */
export function extractHttpUrls(text) {
  const raw = String(text ?? '');
  const seen = new Set();
  const urls = [];
  const pattern = /https?:\/\/[^\s<>"'`|\]]+/gi;
  let match;
  while ((match = pattern.exec(raw))) {
    let url = match[0].replace(/[.,;:!?]+$/g, '');
    while (
      url.endsWith(')') &&
      (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0)
    ) {
      url = url.slice(0, -1);
    }
    if (!url || seen.has(url)) {
      continue;
    }
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function urlKey(value) {
  const parsed = normalizeUrl(value);
  return parsed ? parsed.toString() : '';
}

function blockedHostname(host) {
  return (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
}

async function isPublicHost(url, lookupImpl) {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || blockedHostname(host)) {
    return false;
  }
  if (net.isIP(host)) {
    return !isBlockedIp(host);
  }
  let result;
  try {
    result = await lookupImpl(host, { all: true, verbatim: true });
  } catch {
    return false;
  }
  const addresses = Array.isArray(result) ? result : result ? [result] : [];
  if (addresses.length === 0) {
    return false;
  }
  return addresses.every((item) => {
    const address = typeof item === 'string' ? item : item?.address;
    return Boolean(address) && !isBlockedIp(address);
  });
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // The body is not needed.
  }
}

async function checkUrl(
  rawUrl,
  {
    fetchImpl = fetch,
    lookupImpl = dnsLookup,
    timeoutMs = REPLY_LINK_TIMEOUT_MS,
  } = {},
) {
  let current = normalizeUrl(rawUrl);
  if (!current) {
    return false;
  }
  for (let hop = 0; hop <= REPLY_LINK_MAX_REDIRECTS; hop += 1) {
    if (!(await isPublicHost(current, lookupImpl))) {
      return false;
    }
    let response;
    try {
      response = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return false;
    }

    const status = Number(response?.status);
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response?.headers?.get?.('location');
      await cancelBody(response);
      if (!location || hop === REPLY_LINK_MAX_REDIRECTS) {
        return false;
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        return false;
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return false;
      }
      current = next;
      continue;
    }

    await cancelBody(response);
    return response?.ok === true;
  }
  return false;
}

/**
 * Verify all http(s) URLs in an AI reply. URLs that came from a real tool
 * result in this turn pass through. Other URLs must resolve and fetch OK.
 * When any URL cannot be confirmed, the whole reply becomes one short honest
 * line with no URL.
 */
export async function verifyReplyLinks(
  replyText,
  {
    sourceUrls = [],
    fetchImpl = fetch,
    lookupImpl = dnsLookup,
    timeoutMs = REPLY_LINK_TIMEOUT_MS,
    logger,
  } = {},
) {
  const text = String(replyText ?? '');
  const urls = extractHttpUrls(text);
  if (urls.length === 0) {
    return { reply: text, ok: true, urls: [], failedUrls: [] };
  }

  const trusted = new Set(
    (Array.isArray(sourceUrls) ? sourceUrls : [])
      .map((value) => urlKey(value))
      .filter(Boolean),
  );
  const unchecked = urls.filter((url) => {
    const key = urlKey(url);
    return !key || !trusted.has(key);
  });
  const results = await Promise.all(
    unchecked.map(async (url) => ({
      url,
      ok: await checkUrl(url, { fetchImpl, lookupImpl, timeoutMs }),
    })),
  );
  const failedUrls = results.filter((item) => !item.ok).map((item) => item.url);
  if (failedUrls.length > 0) {
    logger?.warn?.(
      'Slack reply link check failed for: %s',
      failedUrls.join(', '),
    );
    return {
      reply: NO_REAL_SOURCE_REPLY,
      ok: false,
      urls,
      failedUrls,
    };
  }
  return { reply: text, ok: true, urls, failedUrls: [] };
}
