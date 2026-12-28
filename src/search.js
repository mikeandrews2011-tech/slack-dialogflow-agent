import { BROWSER_USER_AGENT } from './web.js';

const SEARCH_TIMEOUT_MS = 12000;
const MAX_SEARCH_ITEMS = 5;
const NEWS_HINT =
  /\b(news|headline|headlines|latest|breaking|today|current events|current news)\b/i;

export class SearchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SearchError';
  }
}

function clean(value, max = 200) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function decodeXml(value) {
  return String(value ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body) => {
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
      switch (lower) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          return match;
      }
    });
}

function tagText(block, tag) {
  const match = new RegExp(
    `<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`,
    'i',
  ).exec(block);
  return match ? clean(decodeXml(match[1]), 200) : '';
}

function formatPublished(value) {
  if (!value) {
    return '';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function buildGoogleNewsRssUrl(query) {
  const url = new URL('https://news.google.com/rss/search');
  url.searchParams.set('q', String(query ?? '').trim());
  url.searchParams.set('hl', 'en-US');
  url.searchParams.set('gl', 'US');
  url.searchParams.set('ceid', 'US:en');
  return url.toString();
}

/**
 * Read headlines from a news RSS feed. The feed needs no key or account.
 */
export function parseNewsRss(xml, max = MAX_SEARCH_ITEMS) {
  const source = String(xml ?? '');
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRe.exec(source)) && items.length < max) {
    const block = match[1];
    const sourceName = tagText(block, 'source');
    let title = tagText(block, 'title');
    if (!title) {
      continue;
    }
    if (sourceName && title.endsWith(` - ${sourceName}`)) {
      title = title.slice(0, -(sourceName.length + 3)).trim();
    }
    items.push({
      title,
      source: sourceName,
      published: formatPublished(tagText(block, 'pubDate')),
    });
  }
  return items;
}

export function formatNewsResults(query, items) {
  const lines = [`News results for "${clean(query, 100)}":`];
  items.forEach((item, index) => {
    const meta = [item.source, item.published].filter(Boolean).join(' — ');
    lines.push(`${index + 1}. ${item.title}${meta ? ` (${meta})` : ''}`);
  });
  return lines.join('\n');
}

async function getText(url, fetchImpl, timeoutMs, accept) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: accept,
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new SearchError(`request failed: ${error?.message ?? error}`);
  }
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new SearchError(`HTTP ${response.status}`);
  }
  return response;
}

export const NPR_NEWS_RSS_URL = 'https://feeds.npr.org/1001/rss.xml';
export const BBC_NEWS_RSS_URL = 'https://feeds.bbci.co.uk/news/rss.xml';

const NEWS_ACCEPT = 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5';

// News feeds in fallback order: Google News first, then NPR, then BBC. Use the
// first feed that returns items so news does not depend on one source.
export function buildNewsFeeds(query) {
  return [
    { name: 'Google News', url: buildGoogleNewsRssUrl(query) },
    { name: 'NPR', url: NPR_NEWS_RSS_URL },
    { name: 'BBC', url: BBC_NEWS_RSS_URL },
  ];
}

/**
 * Free, keyless news search. It tries Google News RSS first, then NPR, then
 * BBC, and returns the items from the first feed that has any. It returns the
 * raw headline items so callers can format them for Slack or for speech.
 */
export async function searchNewsItems(
  query,
  { fetchImpl = fetch, timeoutMs = SEARCH_TIMEOUT_MS, feeds } = {},
) {
  const question = String(query ?? '').trim();
  if (!question) {
    throw new SearchError('Search text must not be empty.');
  }
  const feedList =
    Array.isArray(feeds) && feeds.length > 0 ? feeds : buildNewsFeeds(question);
  const errors = [];
  for (const feed of feedList) {
    try {
      const response = await getText(feed.url, fetchImpl, timeoutMs, NEWS_ACCEPT);
      const xml = await response.text();
      const items = parseNewsRss(xml);
      if (items.length > 0) {
        return items;
      }
      errors.push(`${feed.name}: returned no items`);
    } catch (error) {
      errors.push(`${feed.name}: ${error?.message ?? error}`);
    }
  }
  throw new SearchError(
    `News lookup failed on every source. ${errors.join('; ')}`,
  );
}

/**
 * Free, keyless news search with Google News RSS, then NPR, then BBC.
 */
export async function searchNews(query, options = {}) {
  const question = String(query ?? '').trim();
  const items = await searchNewsItems(question, options);
  return formatNewsResults(question, items);
}

export function buildDuckDuckGoUrl(query) {
  const url = new URL('https://api.duckduckgo.com/');
  url.searchParams.set('q', String(query ?? '').trim());
  url.searchParams.set('format', 'json');
  url.searchParams.set('no_html', '1');
  url.searchParams.set('skip_disambig', '1');
  return url.toString();
}

export function parseDuckDuckGo(data, max = MAX_SEARCH_ITEMS) {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const lines = [];
  const heading = clean(data.Heading, 80);
  const abstract = clean(data.AbstractText, 400);
  if (abstract) {
    const sourceName = clean(data.AbstractSource, 60);
    lines.push(
      `${heading ? `${heading}: ` : ''}${abstract}${sourceName ? ` (${sourceName})` : ''}`,
    );
  }
  const answer = clean(data.Answer, 300);
  if (answer && !lines.some((line) => line.includes(answer))) {
    lines.push(`Answer: ${answer}`);
  }
  const topics = Array.isArray(data.RelatedTopics) ? data.RelatedTopics : [];
  for (const topic of topics) {
    if (lines.length >= max) {
      break;
    }
    const text = clean(topic?.Text, 240);
    if (text && !lines.includes(text)) {
      lines.push(text);
    }
  }
  return lines.slice(0, max);
}

/**
 * Free, keyless general lookup with DuckDuckGo's instant answer API.
 */
export async function searchDuckDuckGo(
  query,
  { fetchImpl = fetch, timeoutMs = SEARCH_TIMEOUT_MS } = {},
) {
  const question = String(query ?? '').trim();
  if (!question) {
    throw new SearchError('Search text must not be empty.');
  }
  const response = await getText(
    buildDuckDuckGoUrl(question),
    fetchImpl,
    timeoutMs,
    'application/json,text/plain;q=0.9,*/*;q=0.5',
  );
  const data = await response.json().catch(() => null);
  const lines = parseDuckDuckGo(data);
  if (lines.length === 0) {
    throw new SearchError('DuckDuckGo returned no answer.');
  }
  return lines.join('\n');
}

/**
 * Keyless web search. News questions use Google News RSS (then NPR and BBC),
 * then DuckDuckGo. Other questions use DuckDuckGo first, then the news feeds.
 * All services are free and need no key or signup.
 */
export async function searchWeb(query, options = {}) {
  const question = String(query ?? '').trim();
  if (!question) {
    throw new SearchError('Search text must not be empty.');
  }
  const providers = NEWS_HINT.test(question)
    ? [searchNews, searchDuckDuckGo]
    : [searchDuckDuckGo, searchNews];
  let lastError = null;
  for (const provider of providers) {
    try {
      return await provider(question, options);
    } catch (error) {
      lastError = error;
    }
  }
  throw new SearchError(
    `No keyless search result. ${lastError?.message ?? 'Unknown error.'}`,
  );
}
