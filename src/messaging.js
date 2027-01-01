import { randomUUID } from 'node:crypto';

import {
  CONTACTS_FAILED_REPLY,
  CONTACTS_QUICK_TIMEOUT_MS,
  resolveContacts,
} from './contacts.js';
import {
  contactActionBlocks,
  INFORMATION_UNAVAILABLE_NAME,
  isInformationUnavailableContact,
} from './cards.js';
import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import { unwrapSlackLinks } from './links.js';
import {
  MAX_PICTURE_BYTES,
  buildPictureFilename,
  parsePictureSendRequest,
  sniffImageMime,
} from './picture-send.js';
import { createStateStore } from './state-store.js';

export const BRIDGE_NOT_CONFIGURED_REPLY =
  'The PC bridge is not set up yet. Add BRIDGE_URL and BRIDGE_TOKEN on the server, and start the bridge on your PC.';
export const DEFAULT_OWNER_SLACK_USER_ID = 'UCPJ17CKW';
export const MESSAGING_TTL_MS = 10 * 60 * 1000;
export const MAX_MESSAGE_BODY_CHARS = 1000;
// A real TextNow send opens the page and checks the chat, so allow about 90
// seconds. The phone path still answers right away and checks in background.
export const DEFAULT_BRIDGE_TIMEOUT_MS = 90000;
export const PHONE_BRIDGE_WAIT_MS = 1500;

const MESSAGING_STATE_PREFIX = 'messaging:';
const MESSENGER_LINKS_KEY = 'messengerLinks';
// Keep the contact that is waiting for a Messenger link for one day, so a
// pasted link still saves after the 10 minute draft state expires.
const MESSENGER_PENDING_KEY = 'messengerPendingLinks';
const MESSENGER_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
// Messenger links are also saved in this Google Sheet so they survive a server
// restart or redeploy. The local state file is only a fast cache.
const MESSENGER_SHEET_TITLE = 'CASE11 Messenger Links';

const NON_CHOICE_WORDS = new Set([
  'what',
  'who',
  'which',
  'why',
  'how',
  'when',
  'where',
  'huh',
  'whats',
  'pardon',
  'again',
  'say again',
  'idk',
  'yes',
  'no',
  'maybe',
  'ok',
  'okay',
  'hmm',
]);

const CONFIRM_YES = new Set([
  'yes',
  'y',
  'yeah',
  'yep',
  'yup',
  'ok',
  'okay',
  'sure',
  'send',
  'send it',
  'go ahead',
  'do it',
  'confirm',
  'confirmed',
  'yes please',
  'yes send it',
  'yes send',
  'send it now',
]);
const CONFIRM_NO = new Set([
  'no',
  'n',
  'nope',
  'cancel',
  'stop',
  'cancel that',
  'do not send',
  'dont send',
  'do not send it',
  'dont send it',
]);
const CHECK_SEND = new Set([
  'check',
  'check send',
  'check it',
  'status',
  'send status',
  'did it send',
  'did that send',
]);
const SEND_NOW = new Set([
  'send now',
  'try again',
  'retry',
  'send it now',
  'send again',
  'send once',
]);

const MESSENGER_URL_HOSTS = new Set([
  'messenger.com',
  'www.messenger.com',
  'm.me',
  'www.m.me',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
]);

const ORDINALS = new Map([
  ['first', 1],
  ['second', 2],
  ['third', 3],
  ['fourth', 4],
  ['fifth', 5],
]);

function textValue(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function lowerText(value) {
  return textValue(value)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");
}

function simpleReply(value) {
  return lowerText(value).replace(/[.!?,;:]+$/g, '').trim();
}

function isYes(value) {
  return CONFIRM_YES.has(simpleReply(value));
}

function isNo(value) {
  return CONFIRM_NO.has(simpleReply(value));
}

function isCheckSend(value) {
  return CHECK_SEND.has(simpleReply(value));
}

function isSendNow(value) {
  return SEND_NOW.has(simpleReply(value));
}

function digitsOnly(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function lastTenDigits(value) {
  const digits = digitsOnly(value);
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizeName(value) {
  return lowerText(value)
    .replace(/[^a-z0-9@.+\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanQuery(value) {
  return textValue(value)
    .replace(/^(?:the|a|an)\s+/i, '')
    .replace(/^[\s"'(:,;-]+|[\s"')(,;:!?.-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripChannelPhrases(value) {
  return cleanQuery(
    String(value ?? '')
      .replace(/\s+(?:on|via|through|using)\s+(?:facebook\s+)?messenger\b/gi, ' ')
      .replace(/\s+(?:on|via|through|using)\s+(?:text\s+now|textnow)\b/gi, ' ')
      .replace(/\s+(?:on|via|through|using)\s+facebook\b/gi, ' ')
      .replace(/\s+(?:on|via|through|using)\s+fb\b/gi, ' '),
  );
}

function detectChannel(value) {
  const text = lowerText(value);
  if (!text) {
    return '';
  }
  if (
    /\b(?:on|via|through|using)\s+(?:facebook\s+)?messenger\b/.test(text) ||
    /\b(?:facebook\s+)?messenger\b/.test(text) ||
    /\b(?:on|via|through|using)\s+(?:facebook|fb)\b/.test(text) ||
    /\b(?:facebook|fb)\s+message\b/.test(text)
  ) {
    return 'messenger';
  }
  if (
    /\b(?:on|via|through|using)\s+(?:text\s+now|textnow)\b/.test(text) ||
    /\b(?:text\s+now|textnow)\b/.test(text) ||
    /\b(?:text|texts|texting|sms)\b/.test(text)
  ) {
    return 'textnow';
  }
  return '';
}

// Channel words at the start of the rest of a send command, such as
// "on messenger and say hi". Returns the channel and the remaining words.
function takeLeadingChannel(value) {
  const raw = textValue(value);
  const match = raw.match(
    /^(?:(?:on|via|through|using)\s+)?(facebook\s+messenger|messenger|facebook|fb|text\s+now|textnow)\b[\s,:-]*(.*)$/i,
  );
  if (!match) {
    return { channel: '', rest: raw };
  }
  const word = match[1].toLowerCase();
  const channel = word === 'textnow' || word === 'text now' ? 'textnow' : 'messenger';
  return { channel, rest: match[2].trim() };
}

// Remove a joining word at the start of a message body: "and say hi" -> "say
// hi", "that say hello" -> "hello", "saying hello" -> "hello".
function cleanBodyLead(value) {
  let body = textValue(value);
  body = body.replace(/^(?:and|that\s+says|that\s+say|to\s+say|saying|say)\b[\s,:-]*/i, '');
  return cleanBody(body);
}

function cleanBody(value) {
  let body = String(value ?? '').trim();
  if (
    body.length >= 2 &&
    ((body.startsWith('"') && body.endsWith('"')) ||
      (body.startsWith("'") && body.endsWith("'")))
  ) {
    body = body.slice(1, -1).trim();
  }
  return body;
}

function splitQueryAndBody(rest) {
  const value = textValue(rest);
  if (!value) {
    return { query: '', body: '' };
  }
  let match = value.match(/^(.+?)\s*:\s*(.*)$/s);
  if (match && match[1].trim()) {
    return { query: match[1], body: match[2] };
  }
  const wordSeparator =
    /^(.+?)\s+(?:saying|that\s+says|that\s+say|to\s+say|and\s+say|tell\s+(?:him|her|them)(?:\s+that)?|let\s+(?:him|her|them)\s+know(?:\s+that)?|with\s+(?:the\s+)?message|message\s+is|that)\s+(.+)$/is;
  match = value.match(wordSeparator);
  if (match && match[1].trim()) {
    return { query: match[1], body: match[2] };
  }
  match = value.match(/^(.+?)\s+[-–—]\s+(.+)$/s);
  if (match && match[1].trim()) {
    return { query: match[1], body: match[2] };
  }
  match = value.match(/^(.+?),\s+(.+)$/s);
  if (match && match[1].trim()) {
    return { query: match[1], body: match[2] };
  }
  return { query: value, body: '' };
}

function hasTokenCount(value, min, max) {
  const count = textValue(value).split(' ').filter(Boolean).length;
  return count >= min && count <= max;
}

/**
 * Find a request to text or message a person. "text" and "send a text" use
 * TextNow. "on Messenger" or "Messenger message" use Messenger. A plain
 * "message Jeff ..." with no channel returns channel '' so the bot can ask.
 */
export function parseMessageRequest(text) {
  const raw = textValue(text);
  if (!raw) {
    return { matched: false };
  }

  let rest = '';
  let queryPart = '';
  let bodyPart = '';
  let channel = '';
  let explicitText = false;
  let explicitMessage = false;

  const namedTo = raw.match(
    /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?send\s+(?:a\s+|an\s+)?(textnow|messenger|facebook)\s+(?:message|text)\s+to\s+(.+)$/is,
  );
  if (namedTo) {
    channel = namedTo[1].toLowerCase() === 'textnow' ? 'textnow' : 'messenger';
    rest = namedTo[2].trim();
    explicitMessage = true;
  }

  if (!rest && !queryPart) {
    const prefix = raw.match(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:send\s+(?:a\s+|an\s+)?(text\s+message|text|sms|message)(?:\s+to\s+|\s+)|text|message)(.+)$/is,
    );
    if (prefix) {
      const command = String(prefix[1] ?? '').toLowerCase();
      const startsWithText =
        /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?text\s+/i.test(
          raw,
        );
      rest = prefix[2].trim();
      explicitMessage = true;
      if (command.includes('text') || command === 'sms' || startsWithText) {
        channel = 'textnow';
        explicitText = true;
      }
    }
  }

  if (!rest && !queryPart) {
    const object = raw.match(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?send\s+(.+?)\s+(?:a\s+|an\s+)?(?:(textnow|messenger|facebook)\s+)?(?:text\s+message|text|sms|message)(?:\s*:\s*(.*)|\s+(.*))?$/is,
    );
    if (
      object &&
      object[1].trim() &&
      !/^(?:a|an|the)$/i.test(object[1].trim())
    ) {
      queryPart = object[1].trim();
      channel =
        object[2]?.toLowerCase() === 'textnow'
          ? 'textnow'
          : object[2]
            ? 'messenger'
            : '';
      rest = String(object[3] ?? object[4] ?? '').trim();
      explicitMessage = true;
    }
  }

  if (!rest && !queryPart) {
    const short = raw.match(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?send\s+(.+?)\s+(?:a\s+|an\s+)?(textnow|messenger|facebook)\s*$/is,
    );
    if (short && short[1].trim()) {
      queryPart = short[1].trim();
      channel = short[2].toLowerCase() === 'textnow' ? 'textnow' : 'messenger';
      explicitMessage = true;
    }
  }

  // Channel first, such as "messenger jeff and say hi". Only when there is a
  // clear body, so a question like "facebook label" stays a question.
  if (!rest && !queryPart) {
    const channelFirst = raw.match(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)?(messenger|facebook|fb)\s+(?:message\s+)?(?:to\s+)?(.+)$/is,
    );
    if (channelFirst) {
      const split = splitQueryAndBody(channelFirst[2]);
      if (split.body) {
        queryPart = split.query;
        rest = '';
        bodyPart = split.body;
        channel = 'messenger';
        explicitMessage = true;
      }
    }
  }

  if (!rest && !queryPart) {
    return { matched: false };
  }

  let query = '';
  let body = '';
  let detected = channel;

  if (queryPart) {
    let remainder = rest;
    const leading = takeLeadingChannel(remainder);
    if (leading.channel) {
      detected = detected || leading.channel;
      remainder = leading.rest;
    }
    query = stripChannelPhrases(queryPart);
    body = bodyPart
      ? cleanBodyLead(bodyPart)
      : cleanBodyLead(remainder);
    if (!detected) {
      detected = detectChannel(rest);
    }
  } else {
    const split = splitQueryAndBody(rest);
    query = stripChannelPhrases(split.query);
    body = cleanBodyLead(split.body);
    if (!detected) {
      detected = detectChannel(split.query);
    }
  }

  if (explicitText && detected === 'messenger') {
    channel = 'messenger';
  } else if (detected) {
    channel = detected;
  }

  query = stripChannelPhrases(query);
  if (!query) {
    return { matched: false };
  }
  if (/^(?:me|us|myself)\b/i.test(query)) {
    return { matched: false };
  }
  if (!explicitMessage && !/\b(?:text|sms)\b/i.test(raw)) {
    return { matched: false };
  }
  if (!body && !hasTokenCount(query, 1, 4)) {
    return { matched: false };
  }
  if (
    !body &&
    !channel &&
    /\b(?:phone|number|email|e-mail|address|contact)\b/i.test(query)
  ) {
    return { matched: false };
  }
  if (query.length > 80) {
    return { matched: false };
  }

  return {
    matched: true,
    channel,
    query,
    body,
  };
}

export function isMessageSendRequest(text) {
  return (
    parseMessageRequest(text).matched ||
    parseCallRequest(text).matched ||
    parsePictureSendRequest(text).matched
  );
}

/**
 * Find a request to call a person, such as "call Jeff" or "call my brother".
 * A question, a request to call Mike, or a request to call back does not match.
 */
export function parseCallRequest(text) {
  const raw = textValue(text);
  if (!raw || raw.endsWith('?')) {
    return { matched: false };
  }
  const match = raw.match(
    /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:(?:make|place|start)\s+a\s+call\s+to|call)\s+(.+)$/i,
  );
  if (!match) {
    return { matched: false };
  }
  const query = stripChannelPhrases(
    cleanQuery(match[1]).replace(/\s+(?:please|now|right now)$/i, ''),
  );
  if (
    !query ||
    query.length > 80 ||
    /^(?:me|us|myself|back|again|you)\b/i.test(query) ||
    /\b(?:me|us|myself)\s+(?:a|an|the|back)\b/i.test(query)
  ) {
    return { matched: false };
  }
  return { matched: true, channel: 'call', query, body: '' };
}

export function isCallRequest(text) {
  return parseCallRequest(text).matched;
}

/** True when the words look like a fresh send command, not a message body. */
function looksLikeNewSendCommand(value) {
  const raw = textValue(value);
  if (!raw) {
    return false;
  }
  if (parseCallRequest(raw).matched) {
    return true;
  }
  return /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:send|text|message)\s+(?!me\b|us\b|you\b|him\b|her\b|them\b|it\b|back\b)[a-z][a-z'.-]+(?:\s+[a-z][a-z'.-]+){1,}/i.test(
    raw,
  );
}

/**
 * Accept only a real Messenger or Facebook chat link. Never invent one.
 */
export function normalizeMessengerUrl(value) {
  const raw = unwrapSlackLinks(String(value ?? '')).trim();
  if (!raw || raw.length > 500) {
    return '';
  }
  const candidate = raw.match(/https?:\/\/[^\s<>"'|]+/i)?.[0] ?? '';
  if (!candidate) {
    return '';
  }
  let url;
  try {
    url = new URL(candidate.replace(/[),.;!?]+$/g, ''));
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return '';
  }
  const host = url.hostname.toLowerCase();
  if (!MESSENGER_URL_HOSTS.has(host)) {
    return '';
  }
  const path = url.pathname.replace(/\/+$/g, '');
  if (!path || path === '') {
    return '';
  }
  if (
    (host === 'facebook.com' ||
      host === 'www.facebook.com' ||
      host === 'm.facebook.com') &&
    !/^\/messages(?:\/|$)/i.test(path)
  ) {
    return '';
  }
  if (host === 'm.me' || host === 'www.m.me') {
    if (path.split('/').filter(Boolean).length < 1) {
      return '';
    }
  }
  if (
    (host === 'messenger.com' || host === 'www.messenger.com') &&
    !/^\/t(?:\/|$)/i.test(path) &&
    !/^\/e2ee(?:\/|$)/i.test(path)
  ) {
    return '';
  }
  url.protocol = 'https:';
  url.hash = '';
  return url.toString();
}

function extractUrl(value) {
  return (
    unwrapSlackLinks(value).match(/https?:\/\/[^\s<>"'|]+/i)?.[0] ?? ''
  );
}

/**
 * True when the text holds a real Messenger chat link, including a Slack
 * wrapped link such as <https://www.messenger.com/e2ee/t/123|Messenger>.
 */
export function hasMessengerChatLink(text) {
  return Boolean(normalizeMessengerUrl(extractUrl(text)));
}

/** Stable key for a contact's saved Messenger chat link. */
export function contactKey(contact) {
  const resource = textValue(contact?.resourceName);
  if (resource) {
    return `person:${resource.toLowerCase()}`;
  }
  const phone = lastTenDigits((contact?.phones ?? [])[0]);
  if (phone.length >= 7) {
    return `phone:${phone}`;
  }
  const email = lowerText((contact?.emails ?? [])[0]);
  if (email && email.includes('@')) {
    return `email:${email}`;
  }
  return `name:${normalizeName(contact?.name)}`;
}

function simpleContact(contact) {
  return {
    name: isInformationUnavailableContact(contact)
      ? INFORMATION_UNAVAILABLE_NAME
      : textValue(contact?.name) || 'Contact',
    phones: Array.isArray(contact?.phones)
      ? contact.phones.map(textValue).filter(Boolean)
      : [],
    emails: Array.isArray(contact?.emails)
      ? contact.emails.map(textValue).filter(Boolean)
      : [],
    ...(contact?.resourceName
      ? { resourceName: textValue(contact.resourceName) }
      : {}),
    ...(contact?.photoUrl && !isInformationUnavailableContact(contact)
      ? { photoUrl: textValue(contact.photoUrl) }
      : {}),
    ...(isInformationUnavailableContact(contact)
      ? { informationUnavailable: true }
      : {}),
  };
}

/** Take a phone number only when the whole query is a number. Never guess a name. */
function phoneFromQuery(value) {
  const raw = textValue(value);
  if (!raw || !/^[+\d\s().-]+$/.test(raw)) {
    return '';
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return '';
  }
  return raw.startsWith('+') ? `+${digits}` : raw;
}

function pickContactChoice(text, choices) {
  const value = lowerText(text);
  if (!value || !Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  if (NON_CHOICE_WORDS.has(simpleReply(value))) {
    return null;
  }
  let index = 0;
  const numeric = value.match(
    /^(?:(?:number|option|the)\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?$/,
  );
  if (numeric) {
    index = Number(numeric[1]);
  } else {
    const ordinal = value.match(
      /^(?:the\s+|number\s+|option\s+)?(first|second|third|fourth|fifth)(?:\s+one)?$/,
    );
    index = ordinal ? ORDINALS.get(ordinal[1]) ?? 0 : 0;
  }
  if (index >= 1 && index <= choices.length) {
    return choices[index - 1];
  }
  const digits = digitsOnly(value);
  if (digits.length >= 7) {
    const byPhone = choices.find((contact) =>
      (contact.phones ?? []).some(
        (phone) => lastTenDigits(phone) === lastTenDigits(digits),
      ),
    );
    if (byPhone) {
      return byPhone;
    }
  }
  const normalized = normalizeName(value);
  return (
    choices.find((contact) => {
      const name = normalizeName(contact.name);
      if (!name || name.length < 3) {
        return false;
      }
      return (
        normalized === name ||
        normalized.includes(name) ||
        (normalized.length >= 3 && name.includes(normalized))
      );
    }) ?? null
  );
}

function pickPhoneChoice(text, phones) {
  const value = lowerText(text);
  if (!value || !Array.isArray(phones) || phones.length === 0) {
    return '';
  }
  let index = 0;
  const numeric = value.match(
    /^(?:(?:number|option|the)\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?$/,
  );
  if (numeric) {
    index = Number(numeric[1]);
  } else {
    const ordinal = value.match(
      /^(?:the\s+|number\s+|option\s+)?(first|second|third|fourth|fifth)(?:\s+one)?$/,
    );
    index = ordinal ? ORDINALS.get(ordinal[1]) ?? 0 : 0;
  }
  if (index >= 1 && index <= phones.length) {
    return phones[index - 1];
  }
  const digits = digitsOnly(value);
  if (digits.length >= 7) {
    return (
      phones.find((phone) => lastTenDigits(phone) === lastTenDigits(digits)) ?? ''
    );
  }
  return '';
}

function pickChannel(text) {
  const value = simpleReply(text);
  if (
    /^(?:text|textnow|text it|on textnow|send a text|sms|textnow please)$/.test(
      value,
    )
  ) {
    return 'textnow';
  }
  if (
    /^(?:messenger|facebook|messenger it|on messenger|on facebook|facebook messenger|messenger please)$/.test(
      value,
    )
  ) {
    return 'messenger';
  }
  return '';
}

function channelLabel(channel) {
  if (channel === 'call') {
    return 'Call';
  }
  return channel === 'messenger' ? 'Messenger' : 'TextNow';
}

function actionDescription(draft) {
  const unavailable = isInformationUnavailableContact(draft?.contact);
  const name = draft?.contact?.name ?? 'Contact';
  if (draft?.channel === 'call') {
    return unavailable
      ? `Call ${draft.phone}`
      : `Call ${name} at ${draft.phone}`;
  }
  if (draft?.channel === 'messenger') {
    if (draft?.picture) {
      return unavailable
        ? `Send a picture to ${draft.phone} on Messenger`
        : `Send a picture to ${name} on Messenger (${draft.chatUrl})`;
    }
    return unavailable
      ? `Message ${draft.phone} on Messenger`
      : `Message ${name} on Messenger (${draft.chatUrl})`;
  }
  return unavailable
    ? `Text ${draft.phone} on TextNow`
    : `Text ${name} at ${draft.phone} on TextNow`;
}

function confirmationBlocks(draft, result = 'Waiting for your yes.') {
  return contactActionBlocks({
    contact: draft?.contact ?? {},
    action: actionDescription(draft),
    result,
  });
}

function resultBlocks(draft, result) {
  return contactActionBlocks({
    contact: draft?.contact ?? {},
    action: actionDescription(draft),
    result,
  });
}

function buildConfirmReply(draft, prefix = '') {
  const unavailable = isInformationUnavailableContact(draft.contact);
  if (draft.channel === 'call') {
    return unavailable
      ? `${prefix}Call ${draft.phone}?\n\nReply yes to call, or no to cancel.`
      : `${prefix}Call ${draft.contact.name} at ${draft.phone}?\n\nReply yes to call, or no to cancel.`;
  }
  if (unavailable) {
    return `${prefix}Send this text to ${draft.phone}?\n"${draft.body}"\n\nReply yes to send, or no to cancel.`;
  }
  const target =
    draft.channel === 'messenger'
      ? `${draft.contact.name} on Messenger (${draft.chatUrl})`
      : `${draft.contact.name} at ${draft.phone}`;
  if (draft.channel === 'messenger' && draft.picture) {
    const caption = draft.body ? `\n"${draft.body}"` : '';
    return `${prefix}Send this picture to ${target}?${caption}\n\nReply yes to send, or no to cancel.`;
  }
  const kind = draft.channel === 'messenger' ? 'Messenger message' : 'text';
  return `${prefix}Send this ${kind} to ${target}?\n"${draft.body}"\n\nReply yes to send, or no to cancel.`;
}

function confirmResult(draft, prefix = '') {
  const reply = buildConfirmReply(draft, prefix);
  return {
    handled: true,
    reply,
    blocks: confirmationBlocks(draft),
  };
}

function buildWorkingReply(draft) {
  const unavailable = isInformationUnavailableContact(draft?.contact);
  const name = unavailable ? draft.phone : draft.contact?.name ?? 'the contact';
  if (draft?.channel === 'call') {
    return `Calling ${name} through the PC bridge now. This can take up to about 90 seconds. I will not call twice. Say "check send" to check.`;
  }
  if (draft?.channel === 'messenger') {
    if (draft?.picture) {
      return `Sending the picture to ${name} on Messenger through the PC bridge now. This can take up to about 90 seconds. I will not send it twice. Say "check send" to check.`;
    }
    return `Sending the Messenger message to ${name} through the PC bridge now. This can take up to about 90 seconds. I will not send it twice. Say "check send" to check.`;
  }
  return `Sending the text to ${name} on TextNow through the PC bridge now. This can take up to about 90 seconds. I will not send it twice. Say "check send" to check.`;
}

function buildChoiceReply(contacts, query) {
  const lines = contacts.map(
    (contact, index) =>
      `${index + 1}. ${contact.name} — Phone: ${
        contact.phones?.length ? contact.phones.join(', ') : 'not saved'
      }; Email: ${contact.emails?.length ? contact.emails.join(', ') : 'not saved'}`,
  );
  return `More than one Google Contact matches "${query}":\n${lines.join(
    '\n',
  )}\n\nWhich one do you mean? Reply with the number or the person's name.`;
}

async function withTimeout(task, ms) {
  if (!(Number.isFinite(ms) && ms > 0)) {
    return Promise.resolve(task);
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Request timed out.')), ms);
  });
  return Promise.race([Promise.resolve(task), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

export function createBridgeClient({
  baseUrl = '',
  token = '',
  fetchImpl = fetch,
  timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
} = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const secret = String(token ?? '').trim();
  if (!base || !secret) {
    return null;
  }

  function bridgeError(message, { uncertain = false } = {}) {
    const error = new Error(message);
    if (uncertain) {
      error.uncertain = true;
    }
    return error;
  }

  return {
    configured: true,
    baseUrl: base,
    async send(payload, { timeoutMs: callTimeout = timeoutMs } = {}) {
      let response;
      try {
        response = await fetchImpl(`${base}/send`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-bridge-token': secret,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(callTimeout),
        });
      } catch (error) {
        throw bridgeError(
          `The PC bridge did not answer: ${error?.message ?? error}`,
          { uncertain: true },
        );
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok && !data) {
        throw bridgeError(`The PC bridge returned HTTP ${response.status}.`, {
          uncertain: true,
        });
      }
      if (!data || typeof data !== 'object') {
        throw bridgeError('The PC bridge returned an empty reply.', {
          uncertain: true,
        });
      }
      return {
        ...data,
        ok: data.ok === true,
        ...(data.uncertain === true ? { uncertain: true } : {}),
      };
    },
    async status(requestId, { timeoutMs: callTimeout = 2500 } = {}) {
      let response;
      try {
        response = await fetchImpl(
          `${base}/status/${encodeURIComponent(requestId)}`,
          {
            method: 'GET',
            headers: { 'x-bridge-token': secret },
            signal: AbortSignal.timeout(callTimeout),
          },
        );
      } catch (error) {
        throw bridgeError(
          `The PC bridge did not answer: ${error?.message ?? error}`,
          { uncertain: true },
        );
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || !data || typeof data !== 'object') {
        throw bridgeError(`The PC bridge returned HTTP ${response.status}.`, {
          uncertain: true,
        });
      }
      return data;
    },
  };
}

/**
 * Create the confirmation-based send service. It reads Google Contacts and
 * Dialogflow aliases for the send list, saves a Messenger link on first use,
 * asks before every send, and calls the PC bridge with one id per message so a
 * repeated yes or retry cannot send twice.
 */
export function createMessagingService({
  google,
  contactAliases,
  store = createStateStore(),
  bridge,
  bridgeUrl = '',
  bridgeToken = '',
  ownerSlackUserId = '',
  fetchImpl = fetch,
  now = () => Date.now(),
  logger = console,
  contactTimeoutMs = CONTACTS_QUICK_TIMEOUT_MS,
  bridgeTimeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS,
  phoneBridgeWaitMs = PHONE_BRIDGE_WAIT_MS,
  ttlMs = MESSAGING_TTL_MS,
  mediaStore = null,
  publicBaseUrl = '',
  pictureResolver = null,
  slackPictureResolver = null,
} = {}) {
  const ownerId = textValue(ownerSlackUserId);
  const pictureBytes = new Map();
  const PICTURE_MEMORY_TTL_MS = 60 * 60 * 1000;

  function rememberPicture(picture) {
    const bytes = Buffer.from(picture?.bytes ?? []);
    if (bytes.length === 0) {
      return { error: 'The picture is empty.' };
    }
    if (bytes.length > MAX_PICTURE_BYTES) {
      return { error: 'That picture is too big. Use a picture under 8 MB.' };
    }
    const contentType = sniffImageMime(bytes);
    if (!contentType) {
      return {
        error: 'That file is not a jpg, png, gif, webp, or bmp picture.',
      };
    }
    const filename = buildPictureFilename(picture?.filename, contentType);
    const id = randomUUID();
    const expiresAt = now() + PICTURE_MEMORY_TTL_MS;
    pictureBytes.set(id, { bytes, filename, contentType, expiresAt });
    for (const [key, entry] of pictureBytes) {
      if (entry.expiresAt <= now() || pictureBytes.size > 12) {
        pictureBytes.delete(key);
      }
    }
    return { picture: { id, filename, contentType } };
  }

  function forgetPicture(pictureId) {
    if (pictureId) {
      pictureBytes.delete(pictureId);
    }
  }

  async function hostDraftPicture(draft) {
    const picture = draft?.picture;
    if (!picture) {
      return null;
    }
    if (picture.url) {
      return picture;
    }
    const stored = pictureBytes.get(picture.id);
    if (!stored || stored.expiresAt <= now()) {
      throw new Error('The picture is no longer ready. Send the picture again.');
    }
    if (!mediaStore || typeof mediaStore.put !== 'function') {
      throw new Error('Picture hosting is not set up on the server.');
    }
    const put = mediaStore.put({
      bytes: stored.bytes,
      filename: stored.filename,
      contentType: stored.contentType,
    });
    const base = textValue(publicBaseUrl).replace(/\/+$/, '');
    picture.url = `${base}${put.path}`;
    picture.expiresAt = put.expiresAt;
    return picture;
  }

  async function buildSendPayload(draft) {
    const isCall = draft.channel === 'call';
    const payload = {
      requestId: draft.id,
      channel: draft.channel,
      to:
        draft.channel === 'messenger'
          ? { name: draft.contact.name, chatUrl: draft.chatUrl }
          : { name: draft.contact.name, phone: draft.phone },
      ...(isCall ? {} : { body: draft.body }),
    };
    if (draft.picture) {
      const hosted = await hostDraftPicture(draft);
      payload.attachment = {
        url: hosted.url,
        filename: hosted.filename,
        contentType: hosted.contentType,
      };
    }
    return payload;
  }

  function pictureFailureReply(reason) {
    return `I could not send the picture: ${
      textValue(reason).replace(/[.]+$/, '') || 'the bridge failed'
    }. The picture was not sent. Reply yes to try again, or no to cancel.`;
  }

  function pictureBridgeNotSentReply(reason) {
    return `The picture was not sent: ${
      textValue(reason).replace(/[.]+$/, '') || 'the bridge failed'
    }.`;
  }
  const bridgeClient =
    bridge ??
    createBridgeClient({
      baseUrl: bridgeUrl,
      token: bridgeToken,
      fetchImpl,
      timeoutMs: bridgeTimeoutMs,
    });
  const locks = new Map();

  function stateKey(conversationKey) {
    return `${MESSAGING_STATE_PREFIX}${conversationKey}`;
  }

  function readState(conversationKey) {
    if (!conversationKey) {
      return null;
    }
    const state = store.get(stateKey(conversationKey), null);
    if (!state || typeof state !== 'object') {
      return null;
    }
    if (Number(state.expiresAt ?? 0) <= now()) {
      store.delete(stateKey(conversationKey));
      return null;
    }
    return state;
  }

  function writeState(conversationKey, state) {
    if (!conversationKey) {
      return;
    }
    store.set(stateKey(conversationKey), {
      ...state,
      updatedAt: now(),
      expiresAt: now() + ttlMs,
    });
  }

  function clearState(conversationKey) {
    if (conversationKey) {
      store.delete(stateKey(conversationKey));
    }
  }

  function readLinks() {
    const value = store.get(MESSENGER_LINKS_KEY, {});
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : {};
  }

  function readPendingLinks() {
    const value = store.get(MESSENGER_PENDING_KEY, {});
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : {};
  }

  function rememberPendingLink(conversationKey, draft) {
    if (!conversationKey || !draft?.contact) {
      return;
    }
    const pending = readPendingLinks();
    pending[conversationKey] = {
      draft: { ...draft, chatUrl: '' },
      savedAt: now(),
      expiresAt: now() + MESSENGER_PENDING_TTL_MS,
    };
    store.set(MESSENGER_PENDING_KEY, pending);
  }

  function takePendingLink(conversationKey) {
    const pending = readPendingLinks();
    const entry = pending[conversationKey];
    if (!entry) {
      return null;
    }
    delete pending[conversationKey];
    store.set(MESSENGER_PENDING_KEY, pending);
    if (Number(entry.expiresAt ?? 0) <= now()) {
      return null;
    }
    return entry.draft?.contact ? { ...entry.draft, chatUrl: '' } : null;
  }

  function clearPendingLink(conversationKey) {
    if (!conversationKey) {
      return;
    }
    const pending = readPendingLinks();
    if (Object.prototype.hasOwnProperty.call(pending, conversationKey)) {
      delete pending[conversationKey];
      store.set(MESSENGER_PENDING_KEY, pending);
    }
  }

  function linksMatchContact(record, contact) {
    if (!record || !contact) {
      return false;
    }
    const wantedResource = textValue(contact.resourceName).toLowerCase();
    if (
      wantedResource &&
      textValue(record.resourceName).toLowerCase() === wantedResource
    ) {
      return true;
    }
    const phones = [...new Set((contact.phones ?? []).map(lastTenDigits))].filter(
      (phone) => phone.length >= 7,
    );
    if (
      phones.some((phone) =>
        (record.phones ?? []).map(lastTenDigits).includes(phone),
      )
    ) {
      return true;
    }
    const emails = (contact.emails ?? []).map(lowerText).filter(Boolean);
    if (
      emails.some((email) =>
        (record.emails ?? []).map(lowerText).includes(email),
      )
    ) {
      return true;
    }
    const name = normalizeName(contact.name);
    const savedName = normalizeName(record.name);
    if (!name || !savedName) {
      return false;
    }
    if (name === savedName) {
      return true;
    }
    // A saved short name ("Jeff") still matches "Jeff Andrews".
    const contactTokens = name.split(' ');
    const savedTokens = savedName.split(' ');
    if (savedTokens.length === 1 && contactTokens.includes(savedTokens[0])) {
      return true;
    }
    return false;
  }

  function getMessengerLink(contact) {
    const links = readLinks();
    const direct = links[contactKey(contact)];
    if (direct?.url) {
      return direct;
    }
    for (const record of Object.values(links)) {
      if (record?.url && linksMatchContact(record, contact)) {
        return record;
      }
    }
    return null;
  }

  let sheetId = '';
  let linksLoad = null;

  function canUseSheet() {
    return Boolean(
      google &&
        typeof google.findSpreadsheet === 'function' &&
        typeof google.readSheet === 'function' &&
        typeof google.appendSheetRow === 'function' &&
        typeof google.createSpreadsheet === 'function',
    );
  }

  async function findLinkSheet({ create = false } = {}) {
    if (sheetId) {
      return sheetId;
    }
    if (!canUseSheet()) {
      return '';
    }
    const found = await google.findSpreadsheet({ name: MESSENGER_SHEET_TITLE });
    if (found?.id) {
      sheetId = found.id;
      return sheetId;
    }
    if (!create) {
      return '';
    }
    const created = await google.createSpreadsheet({
      title: MESSENGER_SHEET_TITLE,
    });
    sheetId = String(created?.spreadsheetId ?? '');
    return sheetId;
  }

  async function loadStoredLinks({ force = false } = {}) {
    if (linksLoad && !force) {
      return linksLoad;
    }
    linksLoad = (async () => {
      if (!canUseSheet()) {
        return;
      }
      try {
        const id = await withTimeout(findLinkSheet({ create: false }), 3000);
        if (!id) {
          return;
        }
        const data = await withTimeout(
          google.readSheet({ spreadsheetId: id, range: 'A1:Z1000' }),
          4000,
        );
        const rows = Array.isArray(data?.values) ? data.values : [];
        if (rows.length === 0) {
          return;
        }
        const links = readLinks();
        let changed = false;
        for (const row of rows) {
          const key = textValue(row?.[0]);
          const url = normalizeMessengerUrl(row?.[2]);
          if (!key || !url) {
            continue;
          }
          const name = textValue(row?.[1]) || 'Contact';
          const savedAt = textValue(row?.[3]);
          const existing = links[key];
          const record = {
            url,
            name,
            savedAt,
            resourceName: textValue(row?.[4]),
            phones: textValue(row?.[5])
              .split(',')
              .map(textValue)
              .filter(Boolean),
            emails: textValue(row?.[6])
              .split(',')
              .map(textValue)
              .filter(Boolean),
          };
          if (
            !existing ||
            !existing.url ||
            !savedAt ||
            !existing.savedAt ||
            savedAt >= existing.savedAt
          ) {
            links[key] = record;
            changed = true;
          }
        }
        if (changed) {
          store.set(MESSENGER_LINKS_KEY, links);
        }
      } catch {
        // A missing sheet or offline Google must never block a send.
      }
    })();
    return linksLoad;
  }

  async function persistMessengerLink(key, record) {
    if (!canUseSheet()) {
      return;
    }
    try {
      const id = await withTimeout(findLinkSheet({ create: true }), 3000);
      if (!id) {
        return;
      }
      await withTimeout(
        google.appendSheetRow({
          spreadsheetId: id,
          values: [
            key,
            record.name,
            record.url,
            record.savedAt,
            record.resourceName ?? '',
            (record.phones ?? []).join(','),
            (record.emails ?? []).join(','),
          ],
        }),
        4000,
      );
    } catch {
      // The local state store still keeps the link this run.
    }
  }

  function saveMessengerLink(contact, url) {
    const links = readLinks();
    const key = contactKey(contact);
    const record = {
      url,
      name: textValue(contact?.name) || 'Contact',
      savedAt: new Date(now()).toISOString(),
      resourceName: textValue(contact?.resourceName),
      phones: Array.isArray(contact?.phones)
        ? contact.phones.map(textValue).filter(Boolean)
        : [],
      emails: Array.isArray(contact?.emails)
        ? contact.emails.map(textValue).filter(Boolean)
        : [],
    };
    links[key] = record;
    store.set(MESSENGER_LINKS_KEY, links);
    return persistMessengerLink(key, record);
  }

  function withConversationLock(conversationKey, task) {
    if (!conversationKey) {
      return Promise.resolve().then(task);
    }
    const previous = locks.get(conversationKey) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tracked = run.catch(() => {});
    locks.set(conversationKey, tracked);
    return run.finally(() => {
      if (locks.get(conversationKey) === tracked) {
        locks.delete(conversationKey);
      }
    });
  }

  async function loadAliases() {
    if (typeof contactAliases !== 'function') {
      return [];
    }
    try {
      const aliases = await withTimeout(
        Promise.resolve().then(() => contactAliases()),
        1200,
      );
      return Array.isArray(aliases) ? aliases : [];
    } catch {
      return [];
    }
  }

  async function lookupContacts(query) {
    const aliases = await loadAliases();
    const outcome = await resolveContacts({
      google,
      query,
      aliases,
      timeoutMs: contactTimeoutMs,
    });
    return Array.isArray(outcome?.contacts) ? outcome.contacts : [];
  }

  function confirmationWaitMs(source) {
    if (source === 'phone') {
      return Math.min(phoneBridgeWaitMs, bridgeTimeoutMs);
    }
    return bridgeTimeoutMs;
  }

  async function runSend(conversationKey, state, source, { notify } = {}) {
    const draft = state.draft;
    const isCall = draft.channel === 'call';
    const isPicture = Boolean(draft.picture);
    let payload;
    try {
      payload = await buildSendPayload(draft);
    } catch (error) {
      writeState(conversationKey, { ...state, mode: 'confirm', draft });
      return pictureFailureReply(error?.message ?? error);
    }
    writeState(conversationKey, { ...state, mode: 'sending', draft });
    const label = channelLabel(draft.channel);
    const infoUnavailable = isInformationUnavailableContact(draft.contact);
    const name = infoUnavailable ? draft.phone : draft.contact.name;
    const callTarget = infoUnavailable ? name : `${name} at ${draft.phone}`;

    if (source !== 'phone' && typeof notify === 'function') {
      try {
        await notify(buildWorkingReply(draft));
      } catch {
        // A missing progress note must not stop the send.
      }
    }

    const sendPromise = (async () => {
      let result;
      try {
        result = await bridgeClient.send(payload, {
          timeoutMs: confirmationWaitMs(source),
        });
      } catch (error) {
        if (error?.uncertain) {
          writeState(conversationKey, { ...state, mode: 'unknown', draft });
          return isCall
            ? `The PC bridge did not answer, so I cannot tell if it placed the call to ${callTarget}. I will not call again. Say "check send" to check, or "cancel".`
            : isPicture
              ? `The PC bridge did not answer, so I cannot tell if it sent the picture to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`
              : `The PC bridge did not answer, so I cannot tell if it sent to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`;
        }
        writeState(conversationKey, { ...state, mode: 'confirm', draft });
        if (isPicture) {
          return pictureFailureReply(error?.message);
        }
        return isCall
          ? `I could not place the call: ${
              textValue(error?.message).replace(/[.]+$/, '') || 'the bridge failed'
            }. It was not started. Reply yes to try again, or no to cancel.`
          : `I could not send it: ${
              textValue(error?.message).replace(/[.]+$/, '') || 'the bridge failed'
            }. It was not sent. Reply yes to try again, or no to cancel.`;
      }
      if (result?.ok && result?.sent === true) {
        clearPendingLink(conversationKey);
        writeState(conversationKey, {
          ...state,
          mode: 'sent',
          draft: null,
          sent: {
            id: draft.id,
            name,
            channel: draft.channel,
            phone: draft.phone,
            sentAt: new Date(now()).toISOString(),
          },
        });
        if (result.duplicate === true) {
          return isCall
            ? `That call to ${callTarget} was already placed. I did not call again.`
            : isPicture
              ? `That picture was already sent to ${name} on ${label}. I did not send it again.`
              : `That message was already sent to ${name} on ${label}. I did not send it again.`;
        }
        return isCall
          ? `Call placed to ${callTarget}.`
          : isPicture
            ? `Sent the picture to ${name} on ${label}.`
            : `Sent to ${name} on ${label}.`;
      }
      if (result?.uncertain === true) {
        writeState(conversationKey, { ...state, mode: 'unknown', draft });
        return isCall
          ? `The PC bridge could not confirm the call to ${callTarget}. I will not call again. Say "check send" to check, or "cancel".`
          : isPicture
            ? `The PC bridge could not confirm the picture send to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`
            : `The PC bridge could not confirm the send to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`;
      }
      writeState(conversationKey, { ...state, mode: 'confirm', draft });
      if (isPicture) {
        return pictureFailureReply(
          result?.error || 'the PC bridge did not confirm it was sent',
        );
      }
      return isCall
        ? `I could not place the call: ${
            textValue(result?.error).replace(/[.]+$/, '') || 'the PC bridge reported a problem'
          }. It was not started. Reply yes to try again, or no to cancel.`
        : `I could not send it: ${
            textValue(result?.error).replace(/[.]+$/, '') || 'the PC bridge did not confirm it was sent'
          }. It was not sent. Reply yes to try again, or no to cancel.`;
    })();

    if (source === 'phone') {
      const waitMs = confirmationWaitMs(source);
      let timer;
      const started = await Promise.race([
        sendPromise.then((reply) => ({ done: true, reply })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ done: false }), waitMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (started.done) {
        return {
          reply: started.reply,
          blocks: resultBlocks(draft, started.reply),
          background: false,
        };
      }
      // The bridge call keeps running after the phone reply. The state stays
      // "sending" and the background result updates it, so a second yes cannot
      // start another send.
      sendPromise.catch(() => {});
      const startedReply = isCall
        ? `I started the call to ${callTarget}. I will not call again. Say "check send" to check.`
        : draft.picture
          ? `I started the picture to ${name} on Messenger. I will not send it again. Say "check send" to check.`
          : `I started the ${draft.channel === 'messenger' ? 'Messenger message' : 'text'} to ${name}. I will not send it again. Say "check send" to check.`;
      return {
        reply: startedReply,
        blocks: resultBlocks(draft, startedReply),
        background: true,
      };
    }
    const reply = await sendPromise;
    return { reply, blocks: resultBlocks(draft, reply), background: false };
  }

  // Mike's Slack DM sends right away once the contact, channel, text, and any
  // needed Messenger link are known. Other users, channels, other sources, and
  // calls keep the yes step.
  function isOwnerSlackDm({ source, isDm, userId } = {}) {
    return (
      source === 'slack' &&
      isDm === true &&
      Boolean(ownerId) &&
      textValue(userId) === ownerId
    );
  }

  async function finishDraft(
    conversationKey,
    draft,
    source,
    { autoSend = false, notify, prefix = '' } = {},
  ) {
    if (!autoSend || draft.channel === 'call') {
      writeState(conversationKey, { mode: 'confirm', draft });
      return confirmResult(draft, prefix);
    }
    const result = await runSend(
      conversationKey,
      { mode: 'confirm', draft },
      source,
      { notify },
    );
    return {
      handled: true,
      reply: `${prefix}${result.reply}`,
      ...(Array.isArray(result.blocks) ? { blocks: result.blocks } : {}),
    };
  }

  async function continueDraft(
    conversationKey,
    draft,
    source,
    { autoSend = false, notify } = {},
  ) {
    await loadStoredLinks();
    const contact = draft.contact;
    const name = isInformationUnavailableContact(contact)
      ? draft.phone || contact.phones?.[0] || 'the number'
      : contact.name;
    const isCall = draft.channel === 'call';
    const isPicture = Boolean(draft.picture);

    if (isPicture && draft.channel === 'textnow') {
      clearState(conversationKey);
      return {
        handled: true,
        reply:
          'I can only send pictures on Messenger, not TextNow. The picture was not sent.',
      };
    }

    if (isCall || (draft.channel === 'textnow' && draft.body)) {
      const phones = [...new Set((contact.phones ?? []).filter(Boolean))];
      if (phones.length === 0) {
        clearState(conversationKey);
        return {
          handled: true,
          reply: isCall
            ? `${name} has no phone number saved in Google Contacts, so I cannot call them. Add a phone number in Google Contacts and try again.`
            : `${name} has no phone number saved in Google Contacts, so I cannot text them. Add a phone number in Google Contacts and try again.`,
        };
      }
      if (phones.length > 1 && !draft.phone) {
        writeState(conversationKey, {
          mode: 'choose_phone',
          draft,
          phones,
        });
        const lines = phones.map((phone, index) => `${index + 1}. ${phone}`);
        return {
          handled: true,
          reply: `Which number should I ${
            isCall ? 'call' : 'text'
          } for ${name}?\n${lines.join('\n')}\nReply with the number.`,
        };
      }
      draft.phone = draft.phone || phones[0];
      draft.chatUrl = '';
      return finishDraft(conversationKey, draft, source, { autoSend, notify });
    }

    if (!draft.channel) {
      // Pictures only go on Messenger.
      if (isPicture) {
        draft.channel = 'messenger';
      }
    }

    if (!draft.channel) {
      // A saved Messenger link on the card is a clear Messenger chat. Use it
      // right away instead of asking for a channel.
      const savedNow = normalizeMessengerUrl(getMessengerLink(contact)?.url);
      if (savedNow) {
        draft.channel = 'messenger';
        draft.chatUrl = savedNow;
      } else {
        writeState(conversationKey, {
          mode: 'choose_channel',
          draft,
        });
        return {
          handled: true,
          reply: `Should I text ${name} on TextNow, or message ${name} on Messenger? Reply "text" or "Messenger".`,
        };
      }
    }

    if (!draft.body && !isPicture) {
      writeState(conversationKey, { mode: 'need_body', draft });
      return {
        handled: true,
        reply: `What should I say to ${name}?`,
      };
    }

    let url = normalizeMessengerUrl(draft.chatUrl);
    if (!url) {
      const saved = getMessengerLink(contact);
      url = normalizeMessengerUrl(saved?.url);
    }
    if (!url) {
      writeState(conversationKey, { mode: 'need_link', draft });
      rememberPendingLink(conversationKey, draft);
      return {
        handled: true,
        reply: `I do not have a Messenger chat link saved for ${name}. Open the chat with ${name} on Messenger, copy the link, and paste it here once. I will save it and ${autoSend ? 'send the message' : 'ask before sending'}.`,
      };
    }
    draft.chatUrl = url;
    await saveMessengerLink(contact, url);
    clearPendingLink(conversationKey);
    return finishDraft(conversationKey, draft, source, { autoSend, notify });
  }

  async function offerMessenger(conversationKey, draft) {
    draft.channel = 'messenger';
    writeState(conversationKey, { mode: 'offer_messenger', draft });
    return {
      handled: true,
      reply: 'Would you like me to send it via Messenger instead? Reply yes or no.',
    };
  }

  async function startRequest(
    conversationKey,
    parsed,
    source,
    {
      linkUrl = '',
      autoSend = false,
      notify,
      offerViaMessenger = false,
      picture = null,
      pictureError = '',
    } = {},
  ) {
    if (!bridgeClient) {
      return { handled: true, reply: BRIDGE_NOT_CONFIGURED_REPLY };
    }
    if (!google || !google.configured) {
      return { handled: true, reply: GOOGLE_NOT_CONNECTED_REPLY };
    }
    if (parsed.channel !== 'call') {
      if (parsed.body.length > MAX_MESSAGE_BODY_CHARS) {
        return {
          handled: true,
          reply: `That message is too long. Keep it under ${MAX_MESSAGE_BODY_CHARS} characters.`,
        };
      }
      if (parsed.body.trim().split(/\s+/).length > 250) {
        return {
          handled: true,
          reply: `That message is too long. Keep it under ${MAX_MESSAGE_BODY_CHARS} characters.`,
        };
      }
    }
    const draft = {
      id: randomUUID(),
      channel: parsed.channel,
      query: parsed.query,
      body: parsed.body,
      contact: null,
      phone: '',
      chatUrl: linkUrl,
      ...(offerViaMessenger ? { offerViaMessenger: true } : {}),
    };
    if (linkUrl && !draft.channel) {
      draft.channel = 'messenger';
    }
    if (parsed.picture) {
      if (draft.channel === 'textnow') {
        return {
          handled: true,
          reply:
            'I can only send pictures on Messenger, not TextNow. The picture was not sent.',
        };
      }
      if (!draft.channel) {
        draft.channel = 'messenger';
      }
      if (pictureError) {
        return {
          handled: true,
          reply: `${textValue(pictureError).replace(/[.]+$/, '')}. The picture was not sent.`,
        };
      }
      let pictureInput = null;
      if (picture?.bytes?.length) {
        pictureInput = picture;
      } else if (parsed.picturePerson) {
        const person = textValue(parsed.picturePerson);
        if (
          typeof pictureResolver !== 'function' &&
          typeof slackPictureResolver !== 'function'
        ) {
          return {
            handled: true,
            reply: `I cannot look up a picture of ${person} right now. The picture was not sent.`,
          };
        }
        let resolved = null;
        let driveError = '';
        let slackError = '';
        try {
          resolved = await withTimeout(
            Promise.resolve().then(async () => {
              // Named people use the Google Drive folder first (for example
              // "the picture of Hailey"). If no Drive folder matches, check
              // the named pictures already in Mike's Slack chat, so "the
              // picture of Bee Bop" finds beebop_manly.png.
              if (typeof pictureResolver === 'function') {
                try {
                  const drive = await pictureResolver(person);
                  if (drive?.ok && drive?.bytes?.length) {
                    return drive;
                  }
                  driveError = textValue(drive?.error);
                } catch (error) {
                  driveError = textValue(error?.message ?? error);
                }
              }
              if (typeof slackPictureResolver === 'function') {
                try {
                  const channel =
                    source === 'slack'
                      ? conversationKey.split(':')[0]
                      : '';
                  const chat = await slackPictureResolver(person, { channel });
                  if (chat?.ok && chat?.bytes?.length) {
                    return chat;
                  }
                  slackError = textValue(chat?.error);
                } catch (error) {
                  slackError = textValue(error?.message ?? error);
                }
              }
              return null;
            }),
            10000,
          );
        } catch (error) {
          return {
            handled: true,
            reply: `I could not get a picture of ${person}: ${
              textValue(error?.message ?? error).replace(/[.]+$/, '') || 'no picture found'
            }. The picture was not sent.`,
          };
        }
        if (!resolved?.ok || !resolved?.bytes?.length) {
          const detail =
            driveError || slackError || 'no picture found';
          const extra =
            driveError && slackError && slackError !== driveError
              ? ` Slack chat lookup: ${slackError.replace(/[.]+$/, '')}.`
              : '';
          return {
            handled: true,
            reply: `I could not get a picture of ${person}: ${detail.replace(/[.]+$/, '')}.${extra} The picture was not sent.`,
          };
        }
        pictureInput = resolved;
      } else if (parsed.pictureName) {
        const name = textValue(parsed.pictureName);
        if (typeof slackPictureResolver !== 'function') {
          return {
            handled: true,
            reply: `I looked for a picture named "${name}" in your Slack chat, but chat picture lookup is not set up. The picture was not sent.`,
          };
        }
        let resolved;
        try {
          resolved = await withTimeout(
            Promise.resolve().then(() =>
              slackPictureResolver(name, {
                channel:
                  source === 'slack'
                    ? conversationKey.split(':')[0]
                    : '',
              }),
            ),
            10000,
          );
        } catch (error) {
          return {
            handled: true,
            reply: `I looked for a picture named "${name}" in your Slack chat, but I could not read the chat pictures: ${
              textValue(error?.message ?? error).replace(/[.]+$/, '') || 'Slack error'
            }. The picture was not sent.`,
          };
        }
        if (!resolved?.ok || !resolved?.bytes?.length) {
          return {
            handled: true,
            reply: `${
              textValue(resolved?.error).replace(/[.]+$/, '') ||
              `I looked for a picture named "${name}" in your Slack chat, but I found no match`
            }. The picture was not sent.`,
          };
        }
        pictureInput = resolved;
      } else {
        return {
          handled: true,
          reply:
            'Attach the picture in the same Slack message, or tell me which picture to send. The picture was not sent.',
        };
      }
      const remembered = rememberPicture(pictureInput);
      if (remembered.error) {
        return {
          handled: true,
          reply: `${remembered.error} The picture was not sent.`,
        };
      }
      draft.picture = remembered.picture;
    }
    let contacts;
    try {
      contacts = await lookupContacts(parsed.query);
    } catch (error) {
      logger?.warn?.(
        'Message contact lookup failed: %s',
        error?.message ?? error,
      );
      return {
        handled: true,
        reply:
          typeof error?.userMessage === 'string' && error.userMessage.trim()
            ? error.userMessage.trim()
            : CONTACTS_FAILED_REPLY,
      };
    }
    if (contacts.length === 0) {
      const rawPhone = phoneFromQuery(parsed.query);
      if (
        rawPhone &&
        (parsed.channel === 'call' || parsed.channel === 'textnow')
      ) {
        draft.contact = simpleContact({
          name: INFORMATION_UNAVAILABLE_NAME,
          phones: [rawPhone],
          informationUnavailable: true,
        });
        return continueDraft(conversationKey, draft, source, {
          autoSend,
          notify,
        });
      }
      clearState(conversationKey);
      return {
        handled: true,
        reply:
          parsed.channel === 'call'
            ? `I do not have a saved contact named "${parsed.query}". Who should I call?`
            : `I do not have a saved contact named "${parsed.query}". Who should I message?`,
      };
    }
    if (contacts.length > 1) {
      const choices = contacts.map(simpleContact);
      writeState(conversationKey, {
        mode: 'choose_contact',
        draft,
        choices,
      });
      return {
        handled: true,
        reply: buildChoiceReply(contacts, parsed.query),
      };
    }
    draft.contact = simpleContact(contacts[0]);
    if (draft.chatUrl) {
      await saveMessengerLink(draft.contact, draft.chatUrl);
    }
    if (draft.offerViaMessenger) {
      if (autoSend) {
        draft.channel = 'messenger';
        draft.offerViaMessenger = false;
        return continueDraft(conversationKey, draft, source, { autoSend, notify });
      }
      return offerMessenger(conversationKey, draft);
    }
    return continueDraft(conversationKey, draft, source, { autoSend, notify });
  }

  async function checkSend(conversationKey, state, source) {
    const draft = state.draft;
    const label = channelLabel(draft.channel);
    const name = isInformationUnavailableContact(draft.contact)
      ? draft.phone
      : draft.contact.name;
    let status;
    try {
      status = await bridgeClient.status(draft.id, {
        timeoutMs: source === 'phone' ? 1200 : 2500,
      });
    } catch (error) {
      return {
        handled: true,
        reply: `I could not check the PC bridge: ${
          textValue(error?.message) || 'no answer'
        }. I will not send it again.`,
      };
    }
    if (status?.sent === true || status?.status === 'sent') {
      writeState(conversationKey, {
        ...state,
        mode: 'sent',
        draft: null,
        sent: {
          id: draft.id,
          name,
          channel: draft.channel,
          sentAt: status.sentAt || new Date(now()).toISOString(),
        },
      });
      return {
        handled: true,
        reply: `That message was already sent to ${name} on ${label}. I did not send it again.`,
      };
    }
    if (status?.status === 'sending' || state.mode === 'sending') {
      return {
        handled: true,
        reply: `The PC bridge is still working on the message to ${name} on ${label}. I will not send it twice. Say "check send" again in a moment.`,
      };
    }
    return {
      handled: true,
      reply: `The PC bridge has no record that it sent the message to ${name} on ${label}. Reply "send now" to try once, or "cancel".`,
    };
  }

  async function retryUnknown(conversationKey, state, source, { notify } = {}) {
    const draft = state.draft;
    const label = channelLabel(draft.channel);
    const name = isInformationUnavailableContact(draft.contact)
      ? draft.phone
      : draft.contact.name;
    if (!bridgeClient) {
      return { handled: true, reply: BRIDGE_NOT_CONFIGURED_REPLY };
    }
    writeState(conversationKey, { ...state, mode: 'sending', draft });
    if (source !== 'phone' && typeof notify === 'function') {
      try {
        await notify(buildWorkingReply(draft));
      } catch {
        // A missing progress note must not stop the send.
      }
    }
    let result;
    let payload;
    try {
      payload = await buildSendPayload(draft);
    } catch (error) {
      writeState(conversationKey, { ...state, mode: 'confirm', draft });
      return {
        handled: true,
        reply: pictureFailureReply(error?.message ?? error),
      };
    }
    writeState(conversationKey, { ...state, mode: 'sending', draft });
    try {
      result = await bridgeClient.send(payload, {
        timeoutMs: confirmationWaitMs(source),
      });
    } catch (error) {
      writeState(conversationKey, { ...state, mode: 'unknown', draft });
      return {
        handled: true,
        reply: `The PC bridge still did not answer. I will not send it again automatically. Say "check send" or "cancel".`,
      };
    }
    const isPicture = Boolean(draft.picture);
    if (result?.ok && result?.sent === true) {
      clearPendingLink(conversationKey);
      writeState(conversationKey, {
        ...state,
        mode: 'sent',
        draft: null,
        sent: {
          id: draft.id,
          name,
          channel: draft.channel,
          sentAt: new Date(now()).toISOString(),
        },
      });
      return {
        handled: true,
        reply:
          result.duplicate === true
            ? `That ${isPicture ? 'picture' : 'message'} was already sent to ${name} on ${label}. I did not send it again.`
            : isPicture
              ? `Sent the picture to ${name} on ${label}.`
              : `Sent to ${name} on ${label}.`,
      };
    }
    if (result?.uncertain === true) {
      writeState(conversationKey, { ...state, mode: 'unknown', draft });
      return {
        handled: true,
        reply: `The PC bridge still could not confirm the send. I will not send it again automatically. Say "check send" or "cancel".`,
      };
    }
    writeState(conversationKey, { ...state, mode: 'confirm', draft });
    if (isPicture) {
      return {
        handled: true,
        reply: pictureFailureReply(
          result?.error || 'the PC bridge did not confirm it was sent',
        ),
      };
    }
    return {
      handled: true,
      reply: `I could not send it: ${
        textValue(result?.error).replace(/[.]+$/, '') || 'the PC bridge did not confirm it was sent'
      }. It was not sent. Reply yes to try again, or no to cancel.`,
    };
  }

  async function handleLocked(
    text,
    {
      conversationKey,
      source = 'slack',
      notify,
      userId,
      isDm,
      picture = null,
      pictureError = '',
    } = {},
  ) {
    const unwrapped = textValue(unwrapSlackLinks(text));
    if (!unwrapped || !conversationKey) {
      return { handled: false, reply: '' };
    }
    const autoSend = isOwnerSlackDm({ source, isDm, userId });
    await loadStoredLinks();
    const linkMatch = unwrapped.match(/https?:\/\/[^\s<>"'|]+/i);
    const linkUrl = linkMatch ? normalizeMessengerUrl(linkMatch[0]) : '';
    const withoutLink = linkMatch
      ? textValue(unwrapped.replace(linkMatch[0], ' '))
      : unwrapped;
    const raw = linkUrl && withoutLink ? withoutLink : unwrapped;
    const state = readState(conversationKey);
    const pictureParsed = parsePictureSendRequest(raw);
    const messageParsed = parseMessageRequest(raw);
    const parsedNew = pictureParsed.matched
      ? {
          matched: true,
          channel: pictureParsed.channel,
          query: pictureParsed.recipient,
          body: pictureParsed.body,
          picture: true,
          picturePerson: pictureParsed.picturePerson,
          pictureName: pictureParsed.pictureName,
        }
      : messageParsed.matched
        ? messageParsed
        : parseCallRequest(raw);
    const media = {
      ...(picture ? { picture } : {}),
      ...(pictureError ? { pictureError } : {}),
    };
    const begin = (parsed, extra = {}) =>
      startRequest(conversationKey, parsed, source, {
        autoSend,
        notify,
        ...media,
        ...extra,
      });

    if (!state) {
      if (parsedNew.matched) {
        return begin(parsedNew, {
          linkUrl,
          autoSend,
          notify,
        });
      }
      if (linkUrl) {
        const pendingDraft = takePendingLink(conversationKey);
        if (pendingDraft) {
          const linkBody = cleanBody(withoutLink);
          if (!pendingDraft.body && linkBody) {
            pendingDraft.body = linkBody;
          }
          pendingDraft.chatUrl = linkUrl;
          await saveMessengerLink(pendingDraft.contact, linkUrl);
          return finishDraft(conversationKey, pendingDraft, source, {
            autoSend,
            notify,
            prefix: `Saved the Messenger link for ${pendingDraft.contact.name}. `,
          });
        }
        return {
          handled: true,
          reply:
            'I need a contact for that Messenger link. Tell me who to message on Messenger first, for example "message Jeff on Messenger saying hello", then paste the link.',
        };
      }
      return { handled: false, reply: '' };
    }

    if (state.mode === 'sent') {
      if (isYes(raw) || isCheckSend(raw)) {
        const sent = state.sent ?? {};
        return {
          handled: true,
          reply: `That message was already sent to ${
            sent.name || 'the contact'
          } on ${channelLabel(
            sent.channel,
          )}. I will not send it again.`,
        };
      }
      clearState(conversationKey);
      if (parsedNew.matched) {
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return { handled: false, reply: '' };
    }

    if (state.mode === 'sending') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return {
          handled: true,
          reply: 'Canceled. I will not send it again.',
        };
      }
      if (isCheckSend(raw)) {
        return checkSend(conversationKey, state, source);
      }
      return {
        handled: true,
        reply: `The message to ${state.draft?.contact?.name ?? 'the contact'} is already being sent. I will not send it twice. Say "check send" to check.`,
      };
    }

    if (state.mode === 'unknown') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return {
          handled: true,
          reply: 'Canceled. I will not send it again.',
        };
      }
      if (isCheckSend(raw)) {
        return checkSend(conversationKey, state, source);
      }
      if (isSendNow(raw)) {
        return retryUnknown(conversationKey, state, source, { notify });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: `I cannot tell if the message to ${state.draft?.contact?.name ?? 'the contact'} was sent. Say "check send", "send now", or "cancel".`,
      };
    }

    if (state.mode === 'need_body') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      // A new send command while the bot waits for the text starts a new
      // request instead of becoming the body of the old one.
      if (parsedNew.matched || looksLikeNewSendCommand(raw)) {
        clearState(conversationKey);
        if (parsedNew.matched) {
          return begin(parsedNew, {
            autoSend,
            notify,
          });
        }
        return { handled: false, reply: '' };
      }
      const body = cleanBody(raw);
      if (!body) {
        return {
          handled: true,
          reply: `What should I say to ${state.draft?.contact?.name ?? 'the contact'}?`,
        };
      }
      if (
        body.length > MAX_MESSAGE_BODY_CHARS ||
        body.split(/\s+/).length > 250
      ) {
        return {
          handled: true,
          reply: `That message is too long. Keep it under ${MAX_MESSAGE_BODY_CHARS} characters.`,
        };
      }
      state.draft.body = body;
      return continueDraft(conversationKey, state.draft, source, {
        autoSend,
        notify,
      });
    }

    if (state.mode === 'need_link') {
      if (isNo(raw)) {
        clearState(conversationKey);
        clearPendingLink(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      if (linkUrl) {
        const linkBody = cleanBody(withoutLink);
        if (!state.draft.body && linkBody) {
          state.draft.body = linkBody;
        }
        await saveMessengerLink(state.draft.contact, linkUrl);
        state.draft.chatUrl = linkUrl;
        clearPendingLink(conversationKey);
        return finishDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
          prefix: `Saved the Messenger link for ${state.draft.contact.name}. `,
        });
      }
      const candidate = extractUrl(raw);
      if (candidate) {
        return {
          handled: true,
          reply:
            'That does not look like a Messenger chat link. It should start with https://www.messenger.com/t/, https://m.me/, or https://www.facebook.com/messages/. Paste the chat link, or say cancel.',
        };
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      // The link may already be saved on the contact card, for example after a
      // restart. Read the saved card link again before asking for it.
      await loadStoredLinks({ force: true });
      const savedLink = normalizeMessengerUrl(
        getMessengerLink(state.draft.contact)?.url,
      );
      if (savedLink) {
        state.draft.chatUrl = savedLink;
        clearPendingLink(conversationKey);
        return finishDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: `Paste the Messenger chat link for ${state.draft?.contact?.name ?? 'the contact'}, or say cancel.`,
      };
    }

    if (state.mode === 'offer_messenger') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      if (isYes(raw)) {
        state.draft.channel = 'messenger';
        return continueDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: 'Reply yes to send it on Messenger, or no to cancel.',
      };
    }

    if (state.mode === 'choose_channel') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      const channel = pickChannel(raw);
      if (channel) {
        state.draft.channel = channel;
        return continueDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: `Reply "text" for TextNow or "Messenger" for Messenger, or say cancel.`,
      };
    }

    if (state.mode === 'choose_contact') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      const chosen = pickContactChoice(raw, state.choices ?? []);
      if (chosen) {
        state.draft.contact = simpleContact(chosen);
        if (state.draft.offerViaMessenger) {
          return offerMessenger(conversationKey, state.draft);
        }
        return continueDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      if (NON_CHOICE_WORDS.has(simpleReply(raw))) {
        // A bare "what" is not a choice. Keep the list and ask again.
        return {
          handled: true,
          reply: buildChoiceReply(state.choices ?? [], state.draft?.query || ''),
        };
      }
      return {
        handled: true,
        reply:
          'Reply with the number or name of the contact, or say cancel.',
      };
    }

    if (state.mode === 'choose_phone') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      const phone = pickPhoneChoice(raw, state.phones ?? []);
      if (phone) {
        state.draft.phone = phone;
        return continueDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: 'Reply with the number of the phone number to use, or say cancel.',
      };
    }

    if (state.mode === 'confirm') {
      if (isNo(raw)) {
        clearState(conversationKey);
        return { handled: true, reply: 'Canceled. I did not send it.' };
      }
      if (linkUrl && state.draft?.channel === 'messenger') {
        const linkBody = cleanBody(withoutLink);
        if (!state.draft.body && linkBody) {
          state.draft.body = linkBody;
        }
        await saveMessengerLink(state.draft.contact, linkUrl);
        state.draft.chatUrl = linkUrl;
        return finishDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
          prefix: `Saved the Messenger link for ${state.draft.contact.name}. `,
        });
      }
      if (isYes(raw)) {
        const result = await runSend(conversationKey, state, source, { notify });
        return {
          handled: true,
          reply: result.reply,
          ...(Array.isArray(result.blocks) ? { blocks: result.blocks } : {}),
        };
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return begin(parsedNew, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: `Reply yes to send this to ${state.draft.contact.name}, or no to cancel.`,
      };
    }

    clearState(conversationKey);
    return { handled: false, reply: '' };
  }

  // A direct request from the AI tool: named contact, channel, and body.
  // It uses the same drafts, pending link state, and send path as handle().
  async function requestMessage({
    conversationKey,
    query,
    channel = '',
    body = '',
    source = 'tool',
    isDm = false,
    userId,
    notify,
    picture = null,
    picturePerson = '',
    pictureName = '',
  } = {}) {
    const contact = cleanQuery(query).slice(0, 80);
    if (!contact) {
      return { handled: true, reply: 'Who should I message?' };
    }
    const askedChannel = lowerText(channel);
    let picked = '';
    let offerViaMessenger = false;
    if (/\b(?:messenger|facebook|fb)\b/.test(askedChannel)) {
      picked = 'messenger';
    } else if (/\b(?:textnow|text\s+now|text|sms)\b/.test(askedChannel)) {
      picked = 'textnow';
    } else if (askedChannel) {
      // Another app is not a send channel here. Offer Messenger for the same
      // contact and body instead of stopping with no action.
      picked = 'messenger';
      offerViaMessenger = true;
    }
    const person = cleanQuery(picturePerson).slice(0, 80);
    const pictureLabel = cleanQuery(pictureName).slice(0, 80);
    const hasPicture = Boolean(
      picture?.bytes?.length || person || pictureLabel,
    );
    if (hasPicture && !picked) {
      picked = 'messenger';
    }
    const autoSend = isOwnerSlackDm({ source, isDm, userId });
    const parsed = {
      matched: true,
      channel: picked,
      query: contact,
      body: cleanBody(body),
      ...(hasPicture
        ? { picture: true, picturePerson: person, pictureName: pictureLabel }
        : {}),
    };
    return withConversationLock(conversationKey, () =>
      startRequest(conversationKey, parsed, source, {
        autoSend,
        notify,
        offerViaMessenger,
        ...(picture ? { picture } : {}),
      }),
    );
  }

  return {
    configured: Boolean(bridgeClient),
    request: requestMessage,
    loadLinks: () => loadStoredLinks(),
    handle(text, options = {}) {
      return withConversationLock(options.conversationKey, () =>
        handleLocked(text, options),
      );
    },
    isPending(conversationKey) {
      const state = readState(conversationKey);
      if (!state) {
        return false;
      }
      return [
        'choose_contact',
        'choose_phone',
        'choose_channel',
        'need_body',
        'need_link',
        'offer_messenger',
        'confirm',
        'unknown',
        'sending',
      ].includes(state.mode);
    },
    hasMessengerLink(contact) {
      return Boolean(getMessengerLink(contact));
    },
    getMessengerLink,
  };
}
