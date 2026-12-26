export const TALK_LIVE_LABEL = 'Talk live';
export const TALK_LIVE_ACTION_ID = 'talk_live';
export const DEFAULT_PUBLIC_BASE_URL = 'https://slack-bot-luu5.onrender.com';
export const DEFAULT_OWNER_SLACK_USER_ID = 'UCPJ17CKW';

const MAX_SECTION_CHARS = 2900;
const MAX_TEXT_BLOCKS = 45;

function buildUrl(path, { baseUrl = DEFAULT_PUBLIC_BASE_URL, token } = {}) {
  const raw = String(baseUrl ?? '').trim() || DEFAULT_PUBLIC_BASE_URL;
  const base = raw.endsWith('/') ? raw : `${raw}/`;
  const url = new URL(path, base);
  const value = typeof token === 'string' ? token.trim() : '';
  if (value) {
    url.searchParams.set('key', value);
  }
  return url.toString();
}

/** The voice widget URL with its access key in the query string. */
export function buildVoicePageUrl(options = {}) {
  return buildUrl('/voice', options);
}

/** The tiny launcher URL used by the Slack button. */
export function buildTalkLiveUrl(options = {}) {
  return buildUrl('/voice/open', options);
}

function textSectionBlocks(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) {
    return [];
  }

  const blocks = [];
  let rest = text;
  while (rest && blocks.length < MAX_TEXT_BLOCKS) {
    let chunk = rest.slice(0, MAX_SECTION_CHARS);
    if (rest.length > MAX_SECTION_CHARS) {
      const newline = chunk.lastIndexOf('\n');
      const space = chunk.lastIndexOf(' ');
      const cut = Math.max(newline, space);
      if (cut > MAX_SECTION_CHARS / 2) {
        chunk = chunk.slice(0, cut);
      }
    }
    const part = chunk.trimEnd();
    if (part) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: part },
      });
    }
    rest = rest.slice(chunk.length).replace(/^\n+/, '');
  }
  return blocks;
}

/**
 * Keep the reply text visible and add one Talk live URL button below it.
 * Slack replaces the top-level text when blocks are present, so the text
 * must also be in a section block.
 */
export function talkLiveBlocks(url, { text = '' } = {}) {
  if (!url) {
    return undefined;
  }
  return [
    ...textSectionBlocks(text),
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: TALK_LIVE_ACTION_ID,
          text: { type: 'plain_text', text: TALK_LIVE_LABEL, emoji: false },
          url,
        },
      ],
    },
  ];
}
