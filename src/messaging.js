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
      .replace(/\s+(?:on|via|through|using)\s+textnow\b/gi, ' ')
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
    /\b(?:on|via|through|using)\s+textnow\b/.test(text) ||
    /\btextnow\b/.test(text) ||
    /\b(?:text|texts|texting|sms)\b/.test(text)
  ) {
    return 'textnow';
  }
  return '';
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
    /^(.+?)\s+(?:saying|that\s+says|to\s+say|and\s+say|tell\s+(?:him|her|them)(?:\s+that)?|let\s+(?:him|her|them)\s+know(?:\s+that)?|with\s+(?:the\s+)?message|message\s+is|that)\s+(.+)$/is;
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

  if (!rest) {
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

  if (!rest) {
    const object = raw.match(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?send\s+(.+?)\s+(?:a\s+|an\s+)?(?:(textnow|messenger|facebook)\s+)?(?:text\s+message|text|sms|message)(?:\s*:\s*|\s+)(.+)$/is,
    );
    if (object) {
      queryPart = object[1];
      channel =
        object[2]?.toLowerCase() === 'textnow'
          ? 'textnow'
          : object[2]
            ? 'messenger'
            : '';
      rest = object[3].trim();
      explicitMessage = true;
      if (!channel) {
        channel = detectChannel(`${queryPart} ${rest}`);
      }
    }
  }

  if (!rest) {
    return { matched: false };
  }

  const split = queryPart ? null : splitQueryAndBody(rest);
  let query = stripChannelPhrases(queryPart || split.query);
  let body = cleanBody(queryPart ? rest : split.body);
  const detected =
    channel ||
    detectChannel(`${queryPart || ''} ${queryPart ? '' : split.query}`);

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
  return parseMessageRequest(text).matched || parseCallRequest(text).matched;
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
} = {}) {
  const ownerId = textValue(ownerSlackUserId);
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

  function getMessengerLink(contact) {
    const links = readLinks();
    return links[contactKey(contact)] ?? null;
  }

  function saveMessengerLink(contact, url) {
    const links = readLinks();
    links[contactKey(contact)] = {
      url,
      name: textValue(contact?.name) || 'Contact',
      savedAt: new Date(now()).toISOString(),
    };
    store.set(MESSENGER_LINKS_KEY, links);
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
    writeState(conversationKey, { ...state, mode: 'sending', draft });
    const payload = {
      requestId: draft.id,
      channel: draft.channel,
      to:
        draft.channel === 'messenger'
          ? { name: draft.contact.name, chatUrl: draft.chatUrl }
          : { name: draft.contact.name, phone: draft.phone },
      ...(isCall ? {} : { body: draft.body }),
    };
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
            : `The PC bridge did not answer, so I cannot tell if it sent to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`;
        }
        writeState(conversationKey, { ...state, mode: 'confirm', draft });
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
            : `That message was already sent to ${name} on ${label}. I did not send it again.`;
        }
        return isCall
          ? `Call placed to ${callTarget}.`
          : `Sent to ${name} on ${label}.`;
      }
      if (result?.uncertain === true) {
        writeState(conversationKey, { ...state, mode: 'unknown', draft });
        return isCall
          ? `The PC bridge could not confirm the call to ${callTarget}. I will not call again. Say "check send" to check, or "cancel".`
          : `The PC bridge could not confirm the send to ${name} on ${label}. I will not send it again. Say "check send" to check, or "cancel".`;
      }
      writeState(conversationKey, { ...state, mode: 'confirm', draft });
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
    const contact = draft.contact;
    const name = isInformationUnavailableContact(contact)
      ? draft.phone || contact.phones?.[0] || 'the number'
      : contact.name;
    const isCall = draft.channel === 'call';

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
      writeState(conversationKey, {
        mode: 'choose_channel',
        draft,
      });
      return {
        handled: true,
        reply: `Should I text ${name} on TextNow, or message ${name} on Messenger? Reply "text" or "Messenger".`,
      };
    }

    if (!draft.body) {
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
    saveMessengerLink(contact, url);
    clearPendingLink(conversationKey);
    return finishDraft(conversationKey, draft, source, { autoSend, notify });
  }

  async function startRequest(
    conversationKey,
    parsed,
    source,
    { linkUrl = '', autoSend = false, notify } = {},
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
    };
    if (linkUrl && !draft.channel) {
      draft.channel = 'messenger';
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
      saveMessengerLink(draft.contact, draft.chatUrl);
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
    try {
      result = await bridgeClient.send(
        {
          requestId: draft.id,
          channel: draft.channel,
          to:
            draft.channel === 'messenger'
              ? { name, chatUrl: draft.chatUrl }
              : { name, phone: draft.phone },
          body: draft.body,
        },
        { timeoutMs: confirmationWaitMs(source) },
      );
    } catch (error) {
      writeState(conversationKey, { ...state, mode: 'unknown', draft });
      return {
        handled: true,
        reply: `The PC bridge still did not answer. I will not send it again automatically. Say "check send" or "cancel".`,
      };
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
          sentAt: new Date(now()).toISOString(),
        },
      });
      return {
        handled: true,
        reply:
          result.duplicate === true
            ? `That message was already sent to ${name} on ${label}. I did not send it again.`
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
    return {
      handled: true,
      reply: `I could not send it: ${
        textValue(result?.error).replace(/[.]+$/, '') || 'the PC bridge did not confirm it was sent'
      }. It was not sent. Reply yes to try again, or no to cancel.`,
    };
  }

  async function handleLocked(
    text,
    { conversationKey, source = 'slack', notify, userId, isDm } = {},
  ) {
    const unwrapped = textValue(unwrapSlackLinks(text));
    if (!unwrapped || !conversationKey) {
      return { handled: false, reply: '' };
    }
    const autoSend = isOwnerSlackDm({ source, isDm, userId });
    const linkMatch = unwrapped.match(/https?:\/\/[^\s<>"'|]+/i);
    const linkUrl = linkMatch ? normalizeMessengerUrl(linkMatch[0]) : '';
    const withoutLink = linkMatch
      ? textValue(unwrapped.replace(linkMatch[0], ' '))
      : unwrapped;
    const raw = linkUrl && withoutLink ? withoutLink : unwrapped;
    const state = readState(conversationKey);
    const messageParsed = parseMessageRequest(raw);
    const parsedNew = messageParsed.matched ? messageParsed : parseCallRequest(raw);

    if (!state) {
      if (parsedNew.matched) {
        return startRequest(conversationKey, parsedNew, source, {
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
          saveMessengerLink(pendingDraft.contact, linkUrl);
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
        return startRequest(conversationKey, parsedNew, source, {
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
        return startRequest(conversationKey, parsedNew, source, {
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
          return startRequest(conversationKey, parsedNew, source, {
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
        saveMessengerLink(state.draft.contact, linkUrl);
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
        return startRequest(conversationKey, parsedNew, source, {
          autoSend,
          notify,
        });
      }
      return {
        handled: true,
        reply: `Paste the Messenger chat link for ${state.draft?.contact?.name ?? 'the contact'}, or say cancel.`,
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
        return startRequest(conversationKey, parsedNew, source, {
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
        return continueDraft(conversationKey, state.draft, source, {
          autoSend,
          notify,
        });
      }
      if (parsedNew.matched) {
        clearState(conversationKey);
        return startRequest(conversationKey, parsedNew, source, {
          autoSend,
          notify,
        });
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
        return startRequest(conversationKey, parsedNew, source, {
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
        saveMessengerLink(state.draft.contact, linkUrl);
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
        return startRequest(conversationKey, parsedNew, source, {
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
  } = {}) {
    const contact = cleanQuery(query).slice(0, 80);
    if (!contact) {
      return { handled: true, reply: 'Who should I message?' };
    }
    const askedChannel = lowerText(channel);
    let picked = '';
    if (/\b(?:messenger|facebook|fb)\b/.test(askedChannel)) {
      picked = 'messenger';
    } else if (/\b(?:textnow|text|sms)\b/.test(askedChannel)) {
      picked = 'textnow';
    }
    const autoSend = isOwnerSlackDm({ source, isDm, userId });
    const parsed = {
      matched: true,
      channel: picked,
      query: contact,
      body: cleanBody(body),
    };
    return withConversationLock(conversationKey, () =>
      startRequest(conversationKey, parsed, source, { autoSend, notify }),
    );
  }

  return {
    configured: Boolean(bridgeClient),
    request: requestMessage,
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
