import { normalizeUrl } from './web.js';

const MAX_LINK_CONTEXTS = 200;
const LINK_CONTEXT_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Remove Slack's link wrapping: <https://example.com|label> becomes
 * https://example.com, and bare <https://example.com> is unwrapped too.
 * Slack also escapes & as &amp; inside these links.
 */
export function unwrapSlackLinks(text) {
  return String(text ?? '').replace(
    /<((?:https?:\/\/|mailto:)[^<>|\s]+)(?:\|[^<>]*)?>/gi,
    (match, url) => url.replace(/&amp;/gi, '&'),
  );
}

/**
 * Return the URL when the message is a pasted link (or "summarize <link>").
 * Other messages that merely mention a link return empty so the AI can decide.
 */
export function extractBareUrl(text) {
  const raw = unwrapSlackLinks(text).replace(/\s+/g, ' ').trim();
  if (!raw) {
    return '';
  }
  const unwrapped = raw.replace(/^<(.+)>$/, '$1').trim();
  let candidate = '';
  if (!/\s/.test(unwrapped)) {
    candidate = unwrapped;
  } else {
    const match = unwrapped.match(
      /^(?:summarize|summary of)\s+(?:this\s+)?(https?:\/\/\S+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/\S*)?)$/i,
    );
    if (match?.[1]) {
      candidate = match[1];
    }
  }
  if (!candidate) {
    return '';
  }
  const looksLikeScheme = /^https?:\/\//i.test(candidate);
  const looksLikeDomain = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#]\S*)?$/i.test(
    candidate,
  );
  if (!looksLikeScheme && !looksLikeDomain) {
    return '';
  }
  const parsed = normalizeUrl(candidate);
  return parsed ? parsed.toString() : '';
}

export function createLinkSummaries({
  browser,
  maxContexts = MAX_LINK_CONTEXTS,
  ttlMs = LINK_CONTEXT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  if (!browser || typeof browser.summarize !== 'function') {
    throw new Error('A web browser is required for link summaries.');
  }
  const contexts = new Map();

  function prune() {
    const current = now();
    for (const [key, entry] of contexts) {
      if (current - entry.updatedAt > ttlMs) {
        contexts.delete(key);
      }
    }
  }

  function remember(key, entry) {
    if (!key) {
      return;
    }
    prune();
    contexts.delete(key);
    contexts.set(key, {
      ...entry,
      updatedAt: now(),
    });
    while (contexts.size > maxContexts) {
      contexts.delete(contexts.keys().next().value);
    }
  }

  async function summarize({ key, url } = {}) {
    const sessionKey = key || 'default';
    const result = await browser.summarize({ key: sessionKey, url });
    if (!result?.ok) {
      return {
        ok: false,
        reply: result?.reply || 'That page did not load. Check the address and try again.',
      };
    }
    const summary = String(result.summary ?? '').trim();
    const text = String(result.text ?? summary).trim();
    remember(sessionKey, {
      title: result.title,
      url: result.url,
      summary,
      text,
    });
    const shortSummary = summary || 'There is no main text on this page.';
    return {
      ok: true,
      title: result.title,
      url: result.url,
      summary: shortSummary,
      text,
      reply: `Link summary: ${result.title}\n${shortSummary}`,
    };
  }

  function getContext(key) {
    prune();
    const entry = contexts.get(key || 'default');
    return entry ? { ...entry } : null;
  }

  function contextText(key) {
    const entry = getContext(key);
    if (!entry) {
      return '';
    }
    const body = String(entry.text ?? entry.summary ?? '').slice(0, 7000);
    return [
      'The user recently pasted a link in this conversation. Use this page text for follow-up questions about it.',
      `Title: ${entry.title}`,
      `URL: ${entry.url}`,
      `Summary: ${entry.summary || 'No summary text.'}`,
      `Page text: ${body}`,
    ].join('\n');
  }

  return { summarize, getContext, contextText };
}
