import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';

export const CONTACTS_QUICK_TIMEOUT_MS = 2500;
export const CONTACTS_FAILED_REPLY =
  'I could not check your Google Contacts right now. Please try again.';

const MEMORY_TTL_MS = 10 * 60 * 1000;
const MAX_MEMORY_KEYS = 200;
const MAX_RESULTS = 5;
const contactMemory = new Map();

const NON_PERSON_NAMES = new Set([
  'a',
  'an',
  'the',
  'this',
  'that',
  'it',
  'my',
  'your',
  'our',
  'his',
  'her',
  'their',
  'me',
  'you',
  'weather',
  'the weather',
  'news',
  'the news',
  'sports',
  'time',
  'date',
  'cats',
  'dogs',
  'z100 radio',
]);

const RELATION_WORDS = [
  'mom',
  'mother',
  'dad',
  'father',
  'brother',
  'sister',
  'wife',
  'husband',
  'spouse',
  'son',
  'daughter',
  'boss',
  'manager',
  'friend',
  'coworker',
  'colleague',
  'uncle',
  'aunt',
  'cousin',
  'grandma',
  'grandpa',
  'grandmother',
  'grandfather',
  'stepbrother',
  'stepsister',
];
const RELATION_WORD_RE = new RegExp(`\\b(?:${RELATION_WORDS.join('|')})s?\\b`, 'i');
const PLURAL_RELATION_RE = new RegExp(
  `\\b(${RELATION_WORDS.join('|')})s\\b`,
  'gi',
);

const ORDINALS = new Map([
  ['first', 1],
  ['second', 2],
  ['third', 3],
  ['fourth', 4],
  ['fifth', 5],
]);

// A question word after a contact choice is not a choice. Never pick one.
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

const CONTACT_LIST_RES = [
  /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:show|list|give|tell|read|see|get|check|display|look(?:\s+(?:in|at))?)\s+(?:me\s+)?(?:all\s+)?(?:my\s+|the\s+)?(?:saved\s+)?(?:google\s+)?contacts?(?:\s+list)?$/, 
  /^(?:what|which)\s+(?:(?:google|saved|my)\s+)*contacts?(?:\s+(?:do\s+(?:i|you)\s+have|are\s+(?:saved|there)|have\s+i\s+saved))?$/, 
  /^(?:(?:my|the)\s+)?(?:saved\s+|google\s+)?contacts?(?:\s+list)?$/, 
];

function isContactListQuery(normalized) {
  if (!/\bcontacts?\b/.test(normalized)) {
    return false;
  }
  if (
    /\b(?:add|create|save|delete|remove|update|edit|clear|find|search|look\s+up|look\s+for)\b/.test(
      normalized,
    )
  ) {
    return false;
  }
  return CONTACT_LIST_RES.some((pattern) => pattern.test(normalized));
}

function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeName(value) {
  return normalizeText(value)
    .replace(/'(?:s)\b/g, '')
    .replace(PLURAL_RELATION_RE, '$1')
    .replace(/[?.!,]+$/g, '')
    .trim();
}

function normalizeNameTokens(value) {
  return normalizeName(value)
    .replace(/[^a-z0-9@.\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function digitsOnly(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function lastTenDigits(value) {
  const digits = digitsOnly(value);
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function isEmail(value) {
  return /@/.test(String(value ?? ''));
}

function tokenMatch(left, right) {
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }
  const shorter = left.length <= right.length ? left : right;
  if (shorter.length < 3) {
    return false;
  }
  return left.startsWith(right) || right.startsWith(left);
}

function nameMatchScore(displayTokens, queryTokens, { soleName = false } = {}) {
  if (!Array.isArray(displayTokens) || displayTokens.length === 0) {
    return 0;
  }
  if (!Array.isArray(queryTokens) || queryTokens.length === 0) {
    return 0;
  }
  // A saved contact with only a first name ("Jeff") matches a full name
  // ("Jeff Andrews"). Only the whole display name counts for this. A given
  // name inside a fuller saved name ("Mary" in "Mary Rita") does not match a
  // different surname such as "Mary Tomasko".
  if (displayTokens.length === 1 && soleName) {
    return queryTokens.length <= 3 &&
      queryTokens.some((queryToken) => tokenMatch(queryToken, displayTokens[0]))
      ? 4
      : 0;
  }
  const everyQuery = queryTokens.every((queryToken) =>
    displayTokens.some((displayToken) => tokenMatch(queryToken, displayToken)),
  );
  if (!everyQuery) {
    return 0;
  }
  const everyDisplay = displayTokens.every((displayToken) =>
    queryTokens.some((queryToken) => tokenMatch(queryToken, displayToken)),
  );
  if (everyDisplay && displayTokens.length === queryTokens.length) {
    return 6;
  }
  // A one-word query also matches a fuller saved name.
  if (queryTokens.length === 1) {
    return 4;
  }
  return everyDisplay ? 5 : 4;
}

function fieldFromText(text) {
  const value = normalizeName(text);
  const wantsPhone = /\b(?:phone|cell|number)\b/.test(value);
  const wantsEmail = /\b(?:email|e-mail)\b/.test(value);
  if (wantsPhone && wantsEmail) {
    return 'all';
  }
  if (wantsEmail) {
    return 'email';
  }
  if (wantsPhone) {
    return 'phone';
  }
  return 'all';
}

function cleanExtractedName(value) {
  return normalizeName(value)
    .replace(/^(?:the|a|an)\s+/, '')
    .replace(/\s+(?:in|from)\s+(?:my\s+|the\s+)?contacts?$/, '')
    .replace(/^["']|["']$/g, '')
    .trim();
}

function isUsableName(name) {
  if (!name || NON_PERSON_NAMES.has(name)) {
    return false;
  }
  if (
    /^(?:what|how|check|read|send|write|draft|open|show|list|search|delete|trash|add|create|move|clear|update|edit|find|look|tell|get|give)\b/.test(
      name,
    )
  ) {
    return false;
  }
  return !/\bmy$/.test(name);
}

/**
 * Find a contact question such as "what's my brother's phone number",
 * "tell me about Jeff Andrews", or the follow-up "his email".
 */
export function parseContactQuestion(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return { matched: false };
  }
  const normalized = normalizeName(raw)
    .replace(/^(?:and|also|so)\s+/, '')
    .replace(/\b(?:please|thanks|thank you)\b$/g, '')
    .trim();
  if (!normalized) {
    return { matched: false };
  }

  if (isContactListQuery(normalized)) {
    return {
      matched: true,
      list: true,
      name: '',
      field: 'all',
      strict: true,
    };
  }

  const pronoun = normalized.match(
    /^(?:(?:what(?:'s|s| is)?|whats)\s+)?(?:his|her|their)\s+(phone(?:\s+number)?|number|email(?:\s+address)?|contact(?:\s+info(?:rmation)?)?|info(?:rmation)?)$/,
  );
  if (pronoun) {
    return {
      matched: true,
      name: '',
      field: fieldFromText(`his ${pronoun[1]}`),
      pronoun: true,
      strict: true,
    };
  }

  const fieldPattern =
    '(?:(?:phone|cell)(?:\\s+number)?|number|email(?:\\s+address)?)';
  const forOf = normalized.match(
    new RegExp(
      `^(?:(?:what(?:'s|s| is)?|whats|tell me|give me|show me|can you tell me)\\s+)(?:the\\s+)?(${fieldPattern})\\s+(?:for|of)\\s+(.+)$`,
    ),
  );
  if (forOf) {
    const name = cleanExtractedName(forOf[2]);
    if (isUsableName(name)) {
      return {
        matched: true,
        name,
        field: fieldFromText(`${forOf[1]} ${normalized}`),
        strict: true,
      };
    }
  }

  const direct = normalized.match(
    new RegExp(
      `^(?:(?:what(?:'s|s| is)?|whats|tell me|give me|show me|can you tell me|do you have)\\s+)(.+?)\\s+(${fieldPattern})(?:\\s+and\\s+${fieldPattern})?$`,
    ),
  );
  if (direct) {
    const name = cleanExtractedName(direct[1]);
    if (isUsableName(name)) {
      return {
        matched: true,
        name,
        field: fieldFromText(normalized),
        strict: true,
        ...(RELATION_WORD_RE.test(name) ? { relation: true } : {}),
      };
    }
  }

  const plain = normalized.match(
    new RegExp(`^(.+?)\\s+(${fieldPattern})(?:\\s+and\\s+${fieldPattern})?$`),
  );
  if (plain) {
    const name = cleanExtractedName(plain[1]);
    if (isUsableName(name)) {
      return {
        matched: true,
        name,
        field: fieldFromText(normalized),
        strict: true,
        ...(RELATION_WORD_RE.test(name) ? { relation: true } : {}),
      };
    }
  }

  const lookup = normalized.match(
    /^(?:tell me about|who is|who s|who's|look up|look for|search for|search|find|contact info for|contact info|info on|info about|information on|information about|what do you know about)\s+(.+)$/,
  );
  if (lookup) {
    const name = cleanExtractedName(lookup[1]);
    if (
      name &&
      name.length <= 60 &&
      isUsableName(name) &&
      !/^(?:z100|radio)\b/.test(name)
    ) {
      return {
        matched: true,
        name,
        field: 'all',
        strict: false,
        ...(RELATION_WORD_RE.test(name) ? { relation: true } : {}),
      };
    }
  }

  return { matched: false };
}

function memoryFor(key, nowMs = Date.now()) {
  if (!key) {
    return null;
  }
  const entry = contactMemory.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= nowMs) {
    contactMemory.delete(key);
    return null;
  }
  return entry;
}

function saveMemory(key, patch) {
  if (!key) {
    return;
  }
  const nowMs = Date.now();
  for (const [otherKey, entry] of contactMemory) {
    if (entry.expiresAt <= nowMs) {
      contactMemory.delete(otherKey);
    }
  }
  while (contactMemory.size >= MAX_MEMORY_KEYS && !contactMemory.has(key)) {
    const oldest = contactMemory.keys().next().value;
    if (!oldest) {
      break;
    }
    contactMemory.delete(oldest);
  }
  contactMemory.set(key, {
    ...(contactMemory.get(key) ?? {}),
    ...patch,
    expiresAt: nowMs + MEMORY_TTL_MS,
  });
}

export function hasPendingContactChoice(conversationKey) {
  return Boolean(memoryFor(conversationKey)?.choices?.length);
}

export function rememberContactLookup(conversationKey, { query = '', contact = null, contacts = [], field = 'all' } = {}) {
  if (!conversationKey) {
    return;
  }
  saveMemory(conversationKey, {
    lastQuery: query || '',
    lastContact: contact,
    field: field || 'all',
    choices: Array.isArray(contacts) && contacts.length > 1 ? contacts : [],
  });
}

function pickChoice(text, choices) {
  const value = normalizeName(text);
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
      (contact.phones ?? []).some((phone) => lastTenDigits(phone) === lastTenDigits(digits)),
    );
    if (byPhone) {
      return byPhone;
    }
  }
  if (NON_CHOICE_WORDS.has(value)) {
    return null;
  }
  return (
    choices.find((contact) => {
      const name = normalizeName(contact.name);
      return name && name.length >= 3 && value.includes(name);
    }) ?? null
  );
}

function personFromRaw(raw) {
  const names = Array.isArray(raw?.names) ? raw.names : [];
  const primary =
    names.find((item) => item?.metadata?.primary) ?? names[0] ?? {};
  const given = String(primary.givenName ?? '').trim();
  const family = String(primary.familyName ?? '').trim();
  const display = String(
    primary.displayName ??
      primary.unstructuredName ??
      [given, family].filter(Boolean).join(' '),
  ).trim();
  const nicknames = (Array.isArray(raw?.nicknames) ? raw.nicknames : [])
    .map((item) => String(item?.value ?? '').trim())
    .filter(Boolean);
  const emails = (Array.isArray(raw?.emailAddresses) ? raw.emailAddresses : [])
    .map((item) => String(item?.value ?? '').trim())
    .filter(Boolean);
  const phones = (Array.isArray(raw?.phoneNumbers) ? raw.phoneNumbers : [])
    .map((item) => String(item?.value ?? '').trim())
    .filter(Boolean);
  const relations = (Array.isArray(raw?.relations) ? raw.relations : [])
    .map((item) => ({
      type: String(item?.type ?? '').toLowerCase().trim(),
      label: String(item?.formattedType ?? item?.type ?? '').trim(),
    }))
    .filter((item) => item.type || item.label);
  const photos = Array.isArray(raw?.photos) ? raw.photos : [];
  const photoEntry =
    photos.find((item) => item?.url && item?.default !== true && item?.metadata?.primary) ??
    photos.find((item) => item?.url && item?.default !== true);
  const photoUrl = photoEntry ? String(photoEntry.url).trim() : '';
  const fullDisplay = display || [given, family].filter(Boolean).join(' ');
  const nameParts = [...new Set([display, given, family, ...nicknames].filter(Boolean))];
  return {
    name: fullDisplay || nicknames[0] || 'Contact',
    resourceName: String(raw?.resourceName ?? '').trim(),
    photoUrl,
    givenName: given,
    familyName: family,
    nicknames,
    emails,
    phones,
    relations,
    nameParts,
    fullNames: [...new Set([fullDisplay, ...nicknames].filter(Boolean))],
  };
}

const RELATION_ALIASES = {
  mom: ['mother'],
  mother: ['mother'],
  dad: ['father'],
  father: ['father'],
  boss: ['manager'],
  manager: ['manager'],
  wife: ['spouse', 'wife'],
  husband: ['spouse', 'husband'],
  spouse: ['spouse'],
  son: ['son', 'child'],
  daughter: ['daughter', 'child'],
  friend: ['friend'],
  brother: ['brother'],
  sister: ['sister'],
  coworker: ['colleague'],
  colleague: ['colleague'],
};

function relationMatches(person, query) {
  const base = normalizeName(query).replace(/^my\s+/, '');
  const wanted = RELATION_ALIASES[base] ?? [base];
  return person.relations.some((relation) => {
    const label = relation.label.toLowerCase();
    const type = relation.type.toLowerCase();
    return wanted.some(
      (item) =>
        item &&
        (type === item ||
          label === item ||
          label.includes(item) ||
          type.includes(item)),
    );
  });
}

function directScore(person, query) {
  const value = normalizeName(query);
  if (!value) {
    return 0;
  }
  const digits = digitsOnly(value);
  if (digits.length >= 7) {
    if (person.phones.some((phone) => lastTenDigits(phone) === lastTenDigits(digits))) {
      return 6;
    }
  }
  if (isEmail(value)) {
    if (person.emails.some((email) => email.toLowerCase() === value)) {
      return 6;
    }
  }
  const queryTokens = normalizeNameTokens(value);
  const personSingleToken = normalizeNameTokens(person.name).length === 1;
  let best = 0;
  for (const part of person.nameParts) {
    const partTokens = normalizeNameTokens(part);
    const score = nameMatchScore(partTokens, queryTokens, {
      soleName: personSingleToken && partTokens.length === 1,
    });
    if (score > best) {
      best = score;
    }
  }
  for (const nickname of person.nicknames) {
    const nicknameTokens = normalizeNameTokens(nickname);
    if (normalizeText(nickname) === value || nameMatchScore(nicknameTokens, queryTokens) >= 4) {
      best = Math.max(best, 5);
    }
  }
  if (best === 0 && relationMatches(person, value)) {
    best = 4;
  }
  return best;
}

function aliasEntryTerms(entry) {
  const value = String(entry?.value ?? '').trim();
  const synonyms = (Array.isArray(entry?.synonyms) ? entry.synonyms : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  return {
    value,
    terms: [...new Set([value, ...synonyms].filter(Boolean))],
  };
}

function queryMatchesAliasTerm(query, term) {
  const q = normalizeName(query);
  const t = normalizeName(term);
  if (!q || !t) {
    return false;
  }
  if (q === t) {
    return true;
  }
  const qDigits = digitsOnly(q);
  const tDigits = digitsOnly(t);
  if (qDigits.length >= 7 && tDigits.length >= 7) {
    return lastTenDigits(qDigits) === lastTenDigits(tDigits);
  }
  if (isEmail(q) && isEmail(t)) {
    return q === t;
  }
  if (q.startsWith('my ') && t === q.slice(3)) {
    return true;
  }
  if (t.startsWith('my ') && t.slice(3) === q) {
    return true;
  }
  if (RELATION_WORD_RE.test(q) && RELATION_WORD_RE.test(t)) {
    return normalizeName(q.replace(/^my\s+/, '')) === normalizeName(t.replace(/^my\s+/, ''));
  }
  return nameMatchScore(normalizeNameTokens(t), normalizeNameTokens(q)) >= 4;
}

function termMatchesPerson(person, term) {
  const t = normalizeName(term);
  if (!t) {
    return false;
  }
  if (isEmail(t)) {
    return person.emails.some((email) => email.toLowerCase() === t);
  }
  const tDigits = digitsOnly(t);
  if (tDigits.length >= 7 && !/[a-z]/.test(t)) {
    return person.phones.some((phone) => lastTenDigits(phone) === lastTenDigits(tDigits));
  }
  const termTokens = normalizeNameTokens(t);
  const personSingleToken = normalizeNameTokens(person.name).length === 1;
  return (person.fullNames ?? person.nameParts ?? []).some((part) => {
    const partTokens = normalizeNameTokens(part);
    return (
      nameMatchScore(partTokens, termTokens, {
        soleName: personSingleToken && partTokens.length === 1,
      }) >= 4
    );
  });
}

function isSpecificAliasTerm(term, entryValue) {
  const t = normalizeName(term);
  if (!t) {
    return false;
  }
  if (t === normalizeName(entryValue)) {
    return true;
  }
  if (isEmail(t)) {
    return true;
  }
  const digits = digitsOnly(t);
  if (digits.length >= 7 && !/[a-z]/.test(t)) {
    return true;
  }
  return normalizeNameTokens(t).length >= 2;
}

function mergePersons(persons, preferredName = '') {
  const merged = {
    name: preferredName,
    resourceName: '',
    photoUrl: '',
    emails: [],
    phones: [],
    relations: [],
  };
  for (const person of persons) {
    if (!merged.resourceName && person.resourceName) {
      merged.resourceName = person.resourceName;
    }
    if (!merged.photoUrl && person.photoUrl) {
      merged.photoUrl = person.photoUrl;
    }
    if (!merged.name || normalizeNameTokens(person.name).length > normalizeNameTokens(merged.name).length) {
      if (!preferredName) {
        merged.name = person.name;
      }
    }
    for (const email of person.emails ?? []) {
      if (!merged.emails.includes(email)) {
        merged.emails.push(email);
      }
    }
    for (const phone of person.phones ?? []) {
      if (!merged.phones.includes(phone)) {
        merged.phones.push(phone);
      }
    }
    for (const relation of person.relations ?? []) {
      if (relation.label && !merged.relations.includes(relation.label)) {
        merged.relations.push(relation.label);
      }
    }
  }
  if (!merged.name && persons[0]) {
    merged.name = persons[0].name;
  }
  return merged;
}

/**
 * Match Google Contacts against a name, partial name, relation, email, phone,
 * or alias from the Dialogflow "contact" entity. Returns one contact when the
 * match is clear, or several so the caller can ask which one is meant.
 */
export function matchContactDirectory(rawPeople, { query, aliases = [] } = {}) {
  const value = normalizeName(query);
  const people = (Array.isArray(rawPeople) ? rawPeople : []).map(personFromRaw);
  if (!value || people.length === 0) {
    return { query: String(query ?? ''), contacts: [] };
  }

  const matchedAliasEntries = (Array.isArray(aliases) ? aliases : [])
    .map(aliasEntryTerms)
    .filter((entry) => entry.terms.some((term) => queryMatchesAliasTerm(value, term)));

  const matchedPeople = [];
  const used = new Set();
  const contacts = [];

  for (const entry of matchedAliasEntries) {
    const specific = entry.terms.filter((term) =>
      isSpecificAliasTerm(term, entry.value),
    );
    const linked = [];
    for (const person of people) {
      if (used.has(person)) {
        continue;
      }
      if (specific.some((term) => termMatchesPerson(person, term))) {
        linked.push(person);
      }
    }
    if (linked.length === 0) {
      continue;
    }
    for (const person of linked) {
      used.add(person);
      matchedPeople.push(person);
    }
    contacts.push(mergePersons(linked, entry.value || linked[0].name));
  }

  for (const person of people) {
    if (used.has(person)) {
      continue;
    }
    let best = directScore(person, value);
    for (const entry of matchedAliasEntries) {
      // Only terms that actually match the typed query may add a person. An
      // unrelated synonym such as "Jeff" must not pull in a different
      // contact when the query is a full name like "Jeff Andrews".
      const matchedTerms = entry.terms.filter((term) =>
        queryMatchesAliasTerm(value, term),
      );
      if (matchedTerms.some((term) => termMatchesPerson(person, term))) {
        best = Math.max(best, 4);
      }
    }
    if (best > 0) {
      contacts.push({
        ...person,
        relations: person.relations.map((relation) => relation.label).filter(Boolean),
        _score: best,
      });
    }
  }

  contacts.sort(
    (left, right) =>
      (right._score ?? 5) - (left._score ?? 5) ||
      String(left.name).localeCompare(String(right.name)),
  );

  return {
    query: String(query ?? ''),
    contacts: contacts.slice(0, MAX_RESULTS).map(({ _score, ...rest }) => rest),
  };
}

function formatField(contact, field, { messengerUrl = '' } = {}) {
  const phoneText = contact.phones?.length
    ? contact.phones.join(', ')
    : 'not saved';
  const emailText = contact.emails?.length
    ? contact.emails.join(', ')
    : 'not saved';
  if (field === 'phone') {
    if (contact.phones?.length) {
      return `${contact.name} — Phone: ${phoneText}.`;
    }
    return `${contact.name} has no phone number saved in Google Contacts. Email: ${emailText}.`;
  }
  if (field === 'email') {
    if (contact.emails?.length) {
      return `${contact.name} — Email: ${emailText}.`;
    }
    return `${contact.name} has no email saved in Google Contacts. Phone: ${phoneText}.`;
  }
  const relationText = contact.relations?.length
    ? `Relation: ${contact.relations.join(', ')}\n`
    : '';
  const photoText = contact.photoUrl ? 'saved' : 'not saved';
  const messengerText = messengerUrl ? messengerUrl : 'not saved';
  return `${contact.name}\nPhone: ${phoneText}\nEmail: ${emailText}\nPhoto: ${photoText}\nMessenger: ${messengerText}${relationText ? `\n${relationText.trim()}` : ''}`;
}

export function formatContactOutcome(
  outcome,
  { field = 'all', strict = true, messengerLinkFor } = {},
) {
  const contacts = Array.isArray(outcome?.contacts) ? outcome.contacts : [];
  const query = String(outcome?.query ?? '').trim();
  if (contacts.length === 0) {
    if (!strict) {
      return '';
    }
    return `I did not find a Google Contact matching "${query}".`;
  }
  if (contacts.length === 1) {
    let messengerUrl = '';
    if (typeof messengerLinkFor === 'function') {
      try {
        messengerUrl = String(messengerLinkFor(contacts[0]) ?? '').trim();
      } catch {
        messengerUrl = '';
      }
    }
    return formatField(contacts[0], field, { messengerUrl });
  }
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
    timer = setTimeout(() => reject(new Error('Contacts lookup timed out.')), ms);
  });
  return Promise.race([Promise.resolve(task), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * Read all saved Google Contacts and match one query. Uses the full contact
 * directory, not one page or an exact-name filter.
 */
export async function resolveContacts({
  google,
  query,
  aliases = [],
  timeoutMs = CONTACTS_QUICK_TIMEOUT_MS,
} = {}) {
  if (google && typeof google.listContactDirectory === 'function') {
    const people = await withTimeout(
      google.listContactDirectory({ timeoutMs }),
      timeoutMs,
    );
    return matchContactDirectory(people, { query, aliases });
  }
  // Older test doubles only provide searchContacts.
  if (google && typeof google.searchContacts === 'function') {
    const contacts = await withTimeout(
      google.searchContacts({ query, aliases }),
      timeoutMs,
    );
    const list = Array.isArray(contacts) ? contacts : [];
    return { query: String(query ?? ''), contacts: list };
  }
  return { query: String(query ?? ''), contacts: [] };
}

async function loadAliases(contactAliases) {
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

/**
 * Model-free contact answer for Slack text and phone. Returns { matched: true,
 * reply } when it can answer, or { matched: false } so the normal brain runs.
 */
function contactMessengerUrl(contact, messengerLinkFor) {
  if (typeof messengerLinkFor !== 'function') {
    return '';
  }
  try {
    const value = messengerLinkFor(contact);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function formatChoiceList(contacts, query) {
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

export async function answerContactQuick({
  text,
  google,
  contactAliases,
  messengerLinkFor,
  conversationKey = '',
  timeoutMs = CONTACTS_QUICK_TIMEOUT_MS,
} = {}) {
  const parsed = parseContactQuestion(text);
  const memory = memoryFor(conversationKey);

  if (!parsed.matched) {
    if (memory?.choices?.length) {
      const chosen = pickChoice(text, memory.choices);
      if (chosen) {
        saveMemory(conversationKey, {
          lastContact: chosen,
          lastQuery: chosen.name,
          choices: [],
        });
        return {
          matched: true,
          reply: formatField(chosen, memory.field ?? 'all', {
            messengerUrl: contactMessengerUrl(chosen, messengerLinkFor),
          }),
        };
      }
      const typed = normalizeName(text);
      if (NON_CHOICE_WORDS.has(typed)) {
        // A bare "what" is not a choice. Ask which contact again and keep the
        // list so the next number or name still works.
        return {
          matched: true,
          reply: formatChoiceList(memory.choices, memory.lastQuery ?? ''),
        };
      }
      saveMemory(conversationKey, { choices: [] });
    }
    return { matched: false };
  }

  if (parsed.list) {
    if (!google || !google.configured) {
      return { matched: true, reply: GOOGLE_NOT_CONNECTED_REPLY };
    }
    let people = [];
    try {
      if (typeof google.listContactDirectory === 'function') {
        people = await withTimeout(
          google.listContactDirectory({ timeoutMs }),
          timeoutMs,
        );
      }
    } catch (error) {
      const reply =
        typeof error?.userMessage === 'string' && error.userMessage.trim()
          ? error.userMessage.trim()
          : CONTACTS_FAILED_REPLY;
      return { matched: true, reply };
    }
    const names = [];
    for (const raw of Array.isArray(people) ? people : []) {
      const primary =
        (Array.isArray(raw?.names) ? raw.names : []).find(
          (item) => item?.metadata?.primary,
        ) ?? (Array.isArray(raw?.names) ? raw.names[0] : null);
      const name = String(
        primary?.displayName ??
          [primary?.givenName, primary?.familyName]
            .filter(Boolean)
            .join(' ') ??
          '',
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (name && !names.includes(name)) {
        names.push(name);
      }
    }
    if (names.length === 0) {
      return { matched: true, reply: 'I did not find any saved Google Contacts.' };
    }
    const cap = 25;
    const shown = names.slice(0, cap);
    const lines = shown.map((name, index) => `${index + 1}. ${name}`);
    const more = names.length > shown.length ? `\nAnd ${names.length - shown.length} more.` : '';
    return { matched: true, reply: `Google Contacts (${names.length}):\n${lines.join('\n')}${more}` };
  }

  if (parsed.pronoun) {
    if (!google || !google.configured) {
      return { matched: true, reply: GOOGLE_NOT_CONNECTED_REPLY };
    }
    if (memory?.lastContact) {
      return {
        matched: true,
        reply: formatField(memory.lastContact, parsed.field, {
          messengerUrl: contactMessengerUrl(memory.lastContact, messengerLinkFor),
        }),
      };
    }
    if (!memory?.lastQuery) {
      return { matched: false };
    }
  }

  if (!google || !google.configured) {
    return parsed.strict
      ? { matched: true, reply: GOOGLE_NOT_CONNECTED_REPLY }
      : { matched: false };
  }

  const query = parsed.pronoun ? memory.lastQuery : parsed.name;
  const aliases = await loadAliases(contactAliases);
  let outcome;
  try {
    outcome = await resolveContacts({ google, query, aliases, timeoutMs });
  } catch (error) {
    if (!parsed.strict) {
      return { matched: false };
    }
    const reply =
      typeof error?.userMessage === 'string' && error.userMessage.trim()
        ? error.userMessage.trim()
        : CONTACTS_FAILED_REPLY;
    return { matched: true, reply };
  }

  const contacts = outcome.contacts ?? [];
  if (contacts.length === 0) {
    if (!parsed.strict) {
      return { matched: false };
    }
    saveMemory(conversationKey, { choices: [], lastQuery: query });
    return {
      matched: true,
      reply: `I did not find a Google Contact matching "${query}".`,
    };
  }

  if (contacts.length === 1) {
    saveMemory(conversationKey, {
      lastContact: contacts[0],
      lastQuery: query,
      field: parsed.field,
      choices: [],
    });
    return {
      matched: true,
      reply: formatField(contacts[0], parsed.field, {
        messengerUrl: contactMessengerUrl(contacts[0], messengerLinkFor),
      }),
    };
  }

  saveMemory(conversationKey, {
    lastContact: null,
    lastQuery: query,
    field: parsed.field,
    choices: contacts,
  });
  return {
    matched: true,
    reply: formatContactOutcome(outcome, {
      field: parsed.field,
      strict: true,
      messengerLinkFor,
    }),
  };
}
