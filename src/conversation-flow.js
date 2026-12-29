import { DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE } from './dialogflow.js';

// Eight short turns (user + bot pairs) are kept in memory per conversation.
export const MAX_MEMORY_MESSAGES = 16;

// What the bot says when the AI sends only filler mid-conversation.
export const REPEATED_GREETING_ONLY_REPLY = 'Go ahead.';

const RETRY_REQUEST_RE =
  /^(?:(?:please|ok(?:ay)?|come on|hey|yes|yeah|no|nope|well)\s+)*(?:try\s+harder|try\s+again|search\s+again|look\s+again|look\s+harder|do\s+it\s+again|give\s+it\s+another\s+try|that(?:'s|\s+was)?\s+wrong|that\s+is\s+wrong|that(?:'s|\s+was)?\s+not\s+right|you(?:'re|\s+are)?\s+wrong|wrong\s+answer)(?:\s+please)?[.!?]*$/i;

/** True when the user asks the bot to run the search or answer again. */
export function isRetryRequest(text) {
  return RETRY_REQUEST_RE.test(String(text ?? '').replace(/\s+/g, ' ').trim());
}

const SMALL_TALK_INTENT_RE =
  /(?:^|\b)(?:greeting|hello|hi\b|hey\b|welcome|small.?talk|chit.?chat|how are you|thanks|thank you|goodbye|bye|goodnight|good morning|good evening)(?:\b|$)/i;

// Leading greeting or helper filler. Greetings repeat only after turn one;
// short acknowledgements are never wanted.
const LEADING_GREETING_RE =
  /^(?:(?:hello|hi|hey|greetings|good\s+(?:morning|afternoon|evening))(?:[,\s]+(?:there|again|friend))?|welcome(?:\s+back)?|how\s+(?:can|may|would)\s+i\s+(?:help|assist)(?:\s+you)?|what\s+can\s+i\s+(?:do|help\s+(?:you\s+)?with)|how\s+are\s+you|nice\s+to\s+(?:hear|meet)\s+(?:from\s+)?you|thanks\s+for\s+(?:asking|your\s+message))(?:\s+(?:today|now|for\s+you))?\s*[!.,?]*\s*/i;

const LEADING_PREAMBLE_RE =
  /^(?:(?:sure|of\s+course|certainly|absolutely|okay|ok|alright|great\s+question|good\s+question|happy\s+to\s+help|glad\s+to\s+help|no\s+problem|you(?:'re|\s+are)\s+welcome)(?:\s+thing|\s+there)?)\s*[!.,:;\-–—]*\s*/i;

// Trailing canned sign-offs. They add nothing in a chat thread.
const TRAILING_SIGNOFF_RE =
  /^(?:(?:let\s+me\s+know\s+if\s+(?:you\s+)?(?:need|have|there(?:'s|\s+is))\s+(?:anything|any\s+other|more).*|let\s+me\s+know\s+if\s+you\s+need\s+(?:any\s+)?(?:more\s+)?help.*|is\s+there\s+anything\s+else.*|anything\s+else\s+i\s+can\s+help.*|hope\s+(?:this|that)\s+helps.*|feel\s+free\s+to\s+ask.*|don(?:'t|\s+not)\s+hesitate\s+to\s+ask.*|happy\s+to\s+help.*|glad\s+to\s+help.*))$/i;

function splitSentences(value) {
  const tokens = value.split(/(?<=[.!?])(\s+)/);
  const sentences = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const sentence = tokens[index] ?? '';
    const separator = tokens[index + 1] ?? '';
    if (!sentence.trim()) {
      continue;
    }
    sentences.push({ sentence: sentence.trim(), separator });
  }
  return sentences;
}

/**
 * True when a Dialogflow result is a small-talk or greeting intent. Those set
 * answers are fine at the start of a chat, but they break an ongoing one.
 */
export function isSmallTalkIntent(result) {
  const name = String(result?.intentName ?? '').trim();
  if (!name) {
    return false;
  }
  return SMALL_TALK_INTENT_RE.test(name);
}

/**
 * Decide whether the AI should answer instead of a Dialogflow set answer.
 * A fallback, a weak match, or a small-talk intent in an ongoing conversation
 * lets the AI use the recent history.
 */
export function shouldPreferAiOverDialogflow(result, { hasHistory = false } = {}) {
  if (!result) {
    return true;
  }
  if (result.isFallback === true) {
    return true;
  }
  const reply = String(result?.reply ?? '').trim();
  if (!reply) {
    return true;
  }
  const confidence = result?.confidence;
  if (
    typeof confidence === 'number' &&
    confidence < DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE
  ) {
    return true;
  }
  return hasHistory && isSmallTalkIntent(result);
}

function removeDuplicateSentences(sentences) {
  const seen = new Set();
  const kept = [];
  for (const entry of sentences) {
    const key = entry.sentence.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    kept.push(entry);
  }
  return kept;
}

/**
 * Clean one bot reply so the conversation keeps flowing: drop a leading
 * greeting after turn one, always drop a short acknowledgement preamble, and
 * remove trailing sign-offs and repeated sentences.
 */
export function cleanFlowReply(reply, { hasHistory = false } = {}) {
  const original = String(reply ?? '').trim();
  if (!original) {
    return original;
  }
  let value = original;
  if (hasHistory) {
    for (let i = 0; i < 4; i += 1) {
      const match = value.match(LEADING_GREETING_RE);
      if (!match) {
        break;
      }
      value = value.slice(match[0].length).trimStart();
    }
  }
  for (let i = 0; i < 4; i += 1) {
    const match = value.match(LEADING_PREAMBLE_RE);
    if (!match) {
      break;
    }
    value = value.slice(match[0].length).trimStart();
  }
  if (!value) {
    return hasHistory ? REPEATED_GREETING_ONLY_REPLY : original;
  }
  let sentences = splitSentences(value);
  while (
    sentences.length > 0 &&
    TRAILING_SIGNOFF_RE.test(sentences.at(-1).sentence.trim())
  ) {
    sentences.pop();
  }
  sentences = removeDuplicateSentences(sentences);
  if (sentences.length === 0) {
    return hasHistory ? REPEATED_GREETING_ONLY_REPLY : original;
  }
  return sentences
    .map((entry, index) =>
      index === sentences.length - 1
        ? entry.sentence
        : `${entry.sentence}${entry.separator}`,
    )
    .join('')
    .trim();
}
