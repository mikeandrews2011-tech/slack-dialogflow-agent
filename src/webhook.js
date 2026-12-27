import { timingSafeEqual } from 'node:crypto';

export const TELEPHONY_SOURCE = 'GOOGLE_TELEPHONY';
export const WEBHOOK_TOKEN_HEADER = 'x-webhook-token';
export const WEBHOOK_UNAVAILABLE_REPLY =
  'Sorry, I could not do that right now.';
export const WEBHOOK_TIMEOUT_REPLY =
  'Sorry, I could not look that up in time. Please try again.';
export const WEBHOOK_EMPTY_INPUT_REPLY =
  'I did not catch that. Please say it again.';
export const WEBHOOK_DEADLINE_MS = 4500;

const MAX_SPOKEN_CHARS = 400;
const MAX_SPOKEN_SENTENCES = 3;

/**
 * Compare the shared webhook token in constant time. A missing or empty
 * expected token never matches, so the route stays closed until it is set.
 */
export function tokenMatches(expected, provided) {
  const want = typeof expected === 'string' ? expected.trim() : '';
  if (!want) {
    return false;
  }
  const got = typeof provided === 'string' ? provided.trim() : '';
  const a = Buffer.from(want, 'utf8');
  const b = Buffer.from(got, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Read the fields Dialogflow ES sends. It does not assume one phone provider.
 */
export function parseWebhookRequest(body) {
  const queryResult = body?.queryResult;
  const text =
    typeof queryResult?.queryText === 'string'
      ? queryResult.queryText.trim()
      : '';
  const session = typeof body?.session === 'string' ? body.session.trim() : '';
  const source =
    typeof body?.originalDetectIntentRequest?.source === 'string'
      ? body.originalDetectIntentRequest.source.trim()
      : '';
  const intentName =
    typeof queryResult?.intent?.displayName === 'string'
      ? queryResult.intent.displayName.trim()
      : '';
  return { text, session, source, intentName };
}

/**
 * Make a reply safe to read on a phone: drop links and long addresses, keep
 * the station or link name, and shorten to a few spoken sentences.
 */
export function cleanSpokenText(
  text,
  { maxChars = MAX_SPOKEN_CHARS, maxSentences = MAX_SPOKEN_SENTENCES } = {},
) {
  let value = String(text ?? '');
  // Slack links: <https://example.com|Link name> -> Link name.
  value = value.replace(/<https?:\/\/[^|>]+\|([^>]+)>/gi, '$1');
  value = value.replace(/<https?:\/\/[^>]+>/gi, ' ');
  // Markdown links: [Link name](https://example.com) -> Link name.
  value = value.replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/gi, '$1');
  value = value.replace(/https?:\/\/\S+/gi, ' ');
  value = value.replace(/\bwww\.\S+/gi, ' ');
  value = value.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
  if (!value) {
    return '';
  }

  const sentences = value.split(/(?<=[.!?])\s+/).filter(Boolean);
  value = sentences.slice(0, maxSentences).join(' ').trim();

  if (value.length > maxChars) {
    const cut = value.slice(0, maxChars);
    const lastStop = Math.max(
      cut.lastIndexOf('. '),
      cut.lastIndexOf('! '),
      cut.lastIndexOf('? '),
    );
    if (lastStop > maxChars * 0.4) {
      value = cut.slice(0, lastStop + 1).trim();
    } else {
      const lastSpace = cut.lastIndexOf(' ');
      const base = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
      value = `${base.trimEnd()}.`;
    }
  }

  return value;
}

/**
 * Build the Dialogflow ES WebhookResponse. Phone replies include a TELEPHONY
 * message so the Google Phone Gateway speaks them. Other callers get plain
 * fulfillmentText. Phone replies keep the short spoken cleaning.
 */
export function buildWebhookResponse({ reply, source } = {}) {
  const text = String(reply ?? '').trim();
  if (source === TELEPHONY_SOURCE) {
    const spoken = cleanSpokenText(text) || WEBHOOK_UNAVAILABLE_REPLY;
    return {
      fulfillmentText: spoken,
      fulfillmentMessages: [
        {
          platform: 'TELEPHONY',
          telephonySynthesizeSpeech: { text: spoken },
        },
      ],
    };
  }

  return { fulfillmentText: text };
}
