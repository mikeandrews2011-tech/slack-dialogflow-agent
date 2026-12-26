import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export const WEB_BLOCKED_REPLY =
  'I cannot open that address. Only public http and https pages work.';
export const WEB_NOT_PAGE_REPLY =
  'That link is not a web page, so I cannot show it.';
export const WEB_BAD_URL_REPLY =
  'Give me a web address, for example example.com.';
export const WEB_LOAD_FAILED_REPLY =
  'That page did not load. Check the address and try again.';

const FETCH_TIMEOUT_MS = 15000;
const MAX_PAGE_BYTES = 300 * 1024;
const MAX_HISTORY = 10;
const MAX_LINKS = 10;
const MAX_SESSIONS = 500;
const MAX_REDIRECTS = 3;
const MAX_SUMMARY_CHARS = 420;
const MAX_LINK_TEXT = 80;
const MAX_LINK_URL = 300;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const JUNK_LINK_TEXT = new Set([
  'home',
  'menu',
  'main menu',
  'open menu',
  'close menu',
  'skip to content',
  'skip to main content',
  'skip navigation',
  'sign in',
  'sign up',
  'log in',
  'login',
  'register',
  'subscribe',
  'newsletter',
  'privacy',
  'privacy policy',
  'terms',
  'terms of service',
  'cookie policy',
  'cookies',
  'contact',
  'about',
  'about us',
  'help',
  'faq',
  'search',
  'share',
  'back to top',
  'previous',
  'next',
  'more',
  'new',
  'past',
  'comments',
  'ask',
  'show',
  'jobs',
  'submit',
  'logout',
  'reply',
  'hide',
  'favorite',
  'flag',
  'discuss',
  'upvote',
  'threads',
  'archive',
]);

export class WebPageError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'WebPageError';
    this.kind = kind;
  }
}

/**
 * True for loopback, private, link-local (including cloud metadata), carrier
 * grade, multicast and unknown addresses. Non-IP input is treated as blocked.
 */
export function isBlockedIp(ip) {
  const raw = String(ip ?? '')
    .trim()
    .toLowerCase()
    .replace(/%.*$/, '');
  if (!raw) {
    return true;
  }

  if (net.isIPv4(raw)) {
    const p = raw.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) {
      return true;
    }
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) {
      return true;
    }
    if (p[0] === 192 && p[1] === 168) {
      return true;
    }
    if (p[0] === 169 && p[1] === 254) {
      return true;
    }
    if (p[0] === 100 && p[1] === 100 && p[2] === 100 && p[3] === 200) {
      return true;
    }
    if (raw === '168.63.129.16') {
      return true;
    }
    if (p[0] >= 224) {
      return true;
    }
    return false;
  }

  if (net.isIPv6(raw)) {
    if (raw === '::' || raw === '::1') {
      return true;
    }
    const mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) {
      return isBlockedIp(mapped[1]);
    }
    const mappedHex = raw.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isBlockedIp(
        `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`,
      );
    }
    if (raw === 'fd00:ec2::254') {
      return true;
    }
    if (raw.startsWith('fc') || raw.startsWith('fd')) {
      return true;
    }
    if (/^fe[89ab]/.test(raw)) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * Turn user text such as "example.com" into an http or https URL. Returns null
 * for other schemes and for text that is not a URL.
 */
export function normalizeUrl(input) {
  let text = String(input ?? '').trim();
  if (!text) {
    return null;
  }
  if (text.startsWith('//')) {
    text = `https:${text}`;
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    text = `https://${text}`;
  }

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  parsed.hash = '';
  return parsed;
}

function hostOf(url) {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

async function checkHost(url, lookupImpl) {
  const host = hostOf(url);
  if (!host) {
    throw new WebPageError('blocked', 'empty host');
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new WebPageError('blocked', `blocked host ${host}`);
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new WebPageError('blocked', `blocked address ${host}`);
    }
    return;
  }

  let result;
  try {
    result = await lookupImpl(host, { all: true, verbatim: true });
  } catch {
    throw new WebPageError('load', `could not look up ${host}`);
  }
  const addresses = Array.isArray(result) ? result : result ? [result] : [];
  if (addresses.length === 0) {
    throw new WebPageError('load', `no address for ${host}`);
  }
  for (const item of addresses) {
    const address = typeof item === 'string' ? item : item?.address;
    if (!address || isBlockedIp(address)) {
      throw new WebPageError('blocked', `blocked address for ${host}`);
    }
  }
}

async function readLimited(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunk = Buffer.from(value);
        const room = maxBytes - total;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          total += room;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(chunk);
        total += chunk.length;
      }
    } catch (error) {
      throw new WebPageError('load', `read failed: ${error?.message ?? error}`);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  try {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.subarray(0, maxBytes).toString('utf8');
  } catch (error) {
    throw new WebPageError('load', `read failed: ${error?.message ?? error}`);
  }
}

async function fetchHtml(
  url,
  { fetchImpl, lookupImpl, timeoutMs, maxBytes },
) {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await checkHost(current, lookupImpl);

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
    } catch (error) {
      const reason =
        error?.name === 'TimeoutError' || error?.name === 'AbortError'
          ? 'timeout'
          : `request failed: ${error?.message ?? error}`;
      throw new WebPageError('load', reason);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      try {
        await response.body?.cancel?.();
      } catch {
        // The body is not needed.
      }
      if (!location) {
        throw new WebPageError('load', `HTTP ${response.status}`);
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new WebPageError('load', 'bad redirect');
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new WebPageError('blocked', 'bad redirect scheme');
      }
      if (hop === MAX_REDIRECTS) {
        throw new WebPageError('load', 'too many redirects');
      }
      current = next;
      continue;
    }

    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch {
        // The body is not needed.
      }
      throw new WebPageError('load', `HTTP ${response.status}`);
    }

    const contentType = String(
      response.headers.get('content-type') ?? '',
    ).toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/html') &&
      !contentType.includes('application/xhtml+xml')
    ) {
      try {
        await response.body?.cancel?.();
      } catch {
        // The body is not needed.
      }
      throw new WebPageError('notPage', `content type ${contentType}`);
    }

    const html = await readLimited(response, maxBytes);
    return { url: current.toString(), html };
  }

  throw new WebPageError('load', 'too many redirects');
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
};

function decodeEntities(text) {
  return String(text ?? '').replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, body) => {
      const lower = body.toLowerCase();
      if (lower.startsWith('#x')) {
        const code = parseInt(lower.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (lower.startsWith('#')) {
        const code = parseInt(lower.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[lower] ?? match;
    },
  );
}

function collapseText(text, max = Infinity) {
  const clean = String(text ?? '')
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
  if (clean.length <= max) {
    return clean;
  }
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.trimEnd()}…`;
}

function stripBlockTags(html, tags) {
  let result = String(html ?? '');
  for (const tag of tags) {
    const re = new RegExp(
      `<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`,
      'gi',
    );
    result = result.replace(re, ' ');
  }
  return result;
}

function htmlToText(html, max = Infinity) {
  const withoutTags = String(html ?? '').replace(/<[^>]*>/g, ' ');
  return collapseText(decodeEntities(withoutTags), max);
}

function extractSummary(textScope) {
  const cleanScope = stripBlockTags(textScope, [
    'script',
    'style',
    'noscript',
    'svg',
    'template',
    'nav',
    'header',
    'footer',
    'aside',
  ]);

  // Prefer real paragraphs so article text wins over menus and link lists.
  const paragraphs = [];
  const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRe.exec(cleanScope)) && paragraphs.length < 6) {
    const text = htmlToText(
      stripBlockTags(match[1], ['script', 'style']),
    );
    if (text.length >= 20) {
      paragraphs.push(text);
    }
  }
  if (paragraphs.length > 0) {
    return collapseText(paragraphs.join(' '), MAX_SUMMARY_CHARS);
  }

  // Pages with no paragraphs: leave out link labels and empty table marks.
  const text = htmlToText(stripBlockTags(cleanScope, ['a']))
    .replace(/(\s*\|\s*)+/g, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return collapseText(text, MAX_SUMMARY_CHARS);
}

function tagScope(source, tag) {
  const open = new RegExp(`<${tag}\\b[^>]*>`, 'i').exec(source);
  if (!open) {
    return null;
  }
  const start = open.index + open[0].length;
  const close = new RegExp(`<\\/${tag}>`, 'i').exec(source.slice(start));
  const end = close ? start + close.index : source.length;
  return source.slice(start, end);
}

/**
 * Read the title, main text summary, and a short numbered link list from one
 * HTML page. Navigation, header, and footer links are skipped. A page cut off
 * by the size limit still works: an unclosed main or body tag runs to the end.
 */
export function extractPage(html, pageUrl) {
  const source = String(html ?? '');
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const fallbackTitle = (() => {
    try {
      return new URL(pageUrl).hostname;
    } catch {
      return 'Untitled page';
    }
  })();
  const title =
    htmlToText(titleMatch?.[1] ?? '', 120) || fallbackTitle || 'Untitled page';

  const mainScope = tagScope(source, 'main');
  const articleScope = tagScope(source, 'article');
  const bodyScope = tagScope(source, 'body');
  const textScope = mainScope ?? articleScope ?? bodyScope ?? source;
  const summary = extractSummary(textScope);

  const linkScope = stripBlockTags(
    mainScope ??
      articleScope ??
      stripBlockTags(bodyScope ?? source, ['nav', 'header', 'footer', 'aside']),
    ['script', 'style', 'noscript', 'svg', 'template'],
  );

  const links = [];
  const seen = new Set();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(linkScope)) && links.length < MAX_LINKS) {
    const attrs = match[1];
    const hrefAttr = attrs.match(
      /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
    );
    const rawHref = decodeEntities(
      hrefAttr?.[1] ?? hrefAttr?.[2] ?? hrefAttr?.[3] ?? '',
    ).trim();
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      /^(javascript|mailto|tel|data|blob):/i.test(rawHref)
    ) {
      continue;
    }

    let resolved;
    try {
      resolved = new URL(rawHref, pageUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      continue;
    }
    if (resolved.hash) {
      resolved.hash = '';
    }
    const url = resolved.toString();
    if (url.length > MAX_LINK_URL) {
      continue;
    }

    const text = htmlToText(match[2], MAX_LINK_TEXT);
    if (text.length < 2 || JUNK_LINK_TEXT.has(text.toLowerCase())) {
      continue;
    }
    if (seen.has(url)) {
      continue;
    }
    seen.add(url);
    links.push({ text, url });
  }

  return { title, summary, links };
}

/** Longer plain page text kept for follow-up questions after a link summary. */
export function extractReadableText(html, max = 8000) {
  const source = String(html ?? '');
  const mainScope = tagScope(source, 'main');
  const articleScope = tagScope(source, 'article');
  const bodyScope = tagScope(source, 'body');
  const scope = mainScope ?? articleScope ?? bodyScope ?? source;
  const cleaned = stripBlockTags(scope, [
    'script',
    'style',
    'noscript',
    'svg',
    'template',
    'nav',
    'header',
    'footer',
    'aside',
  ]);
  return htmlToText(cleaned, max);
}

export function formatPage(entry) {
  const lines = [
    `Title: ${entry.title}`,
    `URL: ${entry.url}`,
    `Summary: ${entry.summary || 'There is no main text on this page.'}`,
    '',
  ];
  if (entry.links.length === 0) {
    lines.push('Links: none.');
  } else {
    lines.push('Links:');
    entry.links.forEach((link, index) => {
      lines.push(`${index + 1}. ${link.text} — ${link.url}`);
    });
  }
  return lines.join('\n');
}

function failureReply(error) {
  if (error instanceof WebPageError) {
    if (error.kind === 'blocked') {
      return WEB_BLOCKED_REPLY;
    }
    if (error.kind === 'notPage') {
      return WEB_NOT_PAGE_REPLY;
    }
    if (error.kind === 'badUrl') {
      return WEB_BAD_URL_REPLY;
    }
  }
  return WEB_LOAD_FAILED_REPLY;
}

/**
 * Open web pages for the bot. It keeps the last 10 pages per Slack
 * conversation in memory (the session key is built by the caller from the
 * Slack user and conversation), so "open link 3" and "back" work. The history
 * is lost when the process restarts.
 */
export function createWebBrowser({
  fetchImpl = fetch,
  lookupImpl = dnsLookup,
  timeoutMs = FETCH_TIMEOUT_MS,
  maxBytes = MAX_PAGE_BYTES,
  maxHistory = MAX_HISTORY,
  maxSessions = MAX_SESSIONS,
} = {}) {
  const sessions = new Map();
  const summaries = new Map();

  function getSession(key, create = false) {
    let session = sessions.get(key);
    if (!session) {
      if (!create) {
        return null;
      }
      session = [];
      sessions.set(key, session);
      while (sessions.size > maxSessions) {
        sessions.delete(sessions.keys().next().value);
      }
      return session;
    }
    sessions.delete(key);
    sessions.set(key, session);
    return session;
  }

  async function loadEntry(urlInput) {
    const parsed = normalizeUrl(urlInput);
    if (!parsed) {
      throw new WebPageError('badUrl', 'not a web address');
    }
    const { url, html } = await fetchHtml(parsed, {
      fetchImpl,
      lookupImpl,
      timeoutMs,
      maxBytes,
    });
    return { url, ...extractPage(html, url) };
  }

  return {
    async open({ key, url, link } = {}) {
      const sessionKey = key || 'default';
      const session = getSession(sessionKey, true);
      let target = typeof url === 'string' ? url.trim() : '';

      if (!target) {
        const current = session.at(-1);
        if (!current) {
          return 'Open a web page first, then say which link number.';
        }
        const number = Number(link);
        if (
          !Number.isInteger(number) ||
          number < 1 ||
          number > current.links.length
        ) {
          return `I do not have a link ${collapseText(link, 20) || 'number'} on this page.`;
        }
        target = current.links[number - 1].url;
      }

      try {
        const entry = await loadEntry(target);
        const last = session.at(-1);
        if (!last || last.url !== entry.url) {
          session.push(entry);
          while (session.length > maxHistory) {
            session.shift();
          }
        } else {
          session[session.length - 1] = entry;
        }
        return formatPage(entry);
      } catch (error) {
        return failureReply(error);
      }
    },

    async summarize({ key, url } = {}) {
      const sessionKey = key || 'default';
      const parsed = normalizeUrl(url);
      if (!parsed) {
        return { ok: false, reply: WEB_BAD_URL_REPLY };
      }
      try {
        const { url: finalUrl, html } = await fetchHtml(parsed, {
          fetchImpl,
          lookupImpl,
          timeoutMs,
          maxBytes,
        });
        const entry = { url: finalUrl, ...extractPage(html, finalUrl) };
        const session = getSession(sessionKey, true);
        const last = session.at(-1);
        if (!last || last.url !== entry.url) {
          session.push(entry);
          while (session.length > maxHistory) {
            session.shift();
          }
        } else {
          session[session.length - 1] = entry;
        }
        const full = {
          ...entry,
          text: extractReadableText(html),
        };
        summaries.delete(sessionKey);
        summaries.set(sessionKey, full);
        while (summaries.size > maxSessions) {
          summaries.delete(summaries.keys().next().value);
        }
        return { ok: true, ...full };
      } catch (error) {
        return { ok: false, reply: failureReply(error) };
      }
    },

    summaryFor(key) {
      const entry = summaries.get(key || 'default');
      return entry ? { ...entry } : null;
    },

    async back({ key } = {}) {
      const session = sessions.get(key || 'default');
      if (!session || session.length <= 1) {
        return 'There is no earlier page in this chat.';
      }
      session.pop();
      return formatPage(session.at(-1));
    },

    history(key) {
      const session = sessions.get(key || 'default') ?? [];
      return session.map((entry) => ({
        ...entry,
        links: entry.links.map((link) => ({ ...link })),
      }));
    },
  };
}
