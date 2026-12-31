import assert from 'node:assert/strict';
import test from 'node:test';

import {
  answerContactQuick,
  parseContactQuestion,
} from '../src/contacts.js';
import { runPhoneFastPath } from '../src/phone.js';
import { createToolbox } from '../src/tools.js';

const silentLogger = { error() {}, warn() {} };

const aliases = [
  {
    value: 'Jeff Andrews',
    synonyms: [
      'Jeff Andrews',
      'Jeff',
      'brother',
      'my brother',
      'jsandrewsil@gmail.com',
      '6306963304',
      '630-696-3304',
      '(630) 696-3304',
    ],
  },
];

function jeffRaw() {
  return {
    names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
    phoneNumbers: [{ value: '+16306963304' }],
  };
}

function fakeGoogle(people) {
  return {
    configured: true,
    async listContactDirectory() {
      return people;
    },
  };
}

test('contact questions parse names, relations, fields, and follow-ups', () => {
  assert.deepEqual(parseContactQuestion("what's my brother's phone number"), {
    matched: true,
    name: 'my brother',
    field: 'phone',
    strict: true,
    relation: true,
  });
  assert.equal(parseContactQuestion('whats jeff andrews phone number').name, 'jeff andrews');
  assert.equal(parseContactQuestion('tell me about jeff andrews').field, 'all');
  assert.equal(parseContactQuestion('tell me about jeff andrews').strict, false);
  assert.equal(parseContactQuestion('his email').pronoun, true);
  assert.equal(parseContactQuestion("what's my email").matched, false);
  assert.equal(parseContactQuestion('tell me about cats').matched, false);
});

test('brother and Jeff Andrews resolve to the saved short-name contact', async () => {
  const google = fakeGoogle([jeffRaw()]);

  const brother = await answerContactQuick({
    text: "what's my brothers phone number",
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-bro',
  });
  assert.equal(brother.matched, true);
  assert.match(brother.reply, /Jeff Andrews/);
  assert.match(brother.reply, /\+16306963304/);

  const fullName = await answerContactQuick({
    text: 'whats jeff andrews phone number',
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-full',
  });
  assert.equal(fullName.matched, true);
  assert.match(fullName.reply, /\+16306963304/);

  const about = await answerContactQuick({
    text: 'tell me about jeff andrews',
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-about',
  });
  assert.equal(about.matched, true);
  assert.match(about.reply, /Phone: \+16306963304/);
  assert.match(about.reply, /Email: not saved/);

  const followUp = await answerContactQuick({
    text: 'his email',
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-about',
  });
  assert.equal(followUp.matched, true);
  assert.match(followUp.reply, /no email saved/);
});

test('an unclear name asks which contact and accepts a numbered reply', async () => {
  const google = fakeGoogle([
    {
      names: [{ displayName: 'Jeff Smith', givenName: 'Jeff', familyName: 'Smith' }],
      phoneNumbers: [{ value: '+12125550100' }],
    },
    {
      names: [{ displayName: 'Jeff Jones', givenName: 'Jeff', familyName: 'Jones' }],
      emails: [{ value: 'jeff.jones@example.com' }],
    },
  ]);

  const asked = await answerContactQuick({
    text: 'whats jeff phone number',
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-amb',
  });
  assert.equal(asked.matched, true);
  assert.match(asked.reply, /More than one Google Contact matches/);
  assert.match(asked.reply, /Jeff Smith/);
  assert.match(asked.reply, /Jeff Jones/);
  assert.match(asked.reply, /Which one do you mean/);

  const picked = await answerContactQuick({
    text: '1',
    google,
    contactAliases: async () => aliases,
    conversationKey: 'D-amb',
  });
  assert.equal(picked.matched, true);
  assert.match(picked.reply, /Jeff Jones/);
  assert.match(picked.reply, /no phone number saved/);
});

test('a missing field is stated plainly and a miss is honest', async () => {
  const google = fakeGoogle([
    {
      names: [{ displayName: 'Sam', givenName: 'Sam' }],
      emailAddresses: [{ value: 'sam@example.com' }],
    },
  ]);

  const phone = await answerContactQuick({
    text: 'whats sam phone number',
    google,
    contactAliases: async () => [],
    conversationKey: 'D-sam',
  });
  assert.equal(phone.matched, true);
  assert.match(phone.reply, /no phone number saved/);
  assert.match(phone.reply, /sam@example\.com/);

  const missing = await answerContactQuick({
    text: 'whats zoe phone number',
    google,
    contactAliases: async () => [],
    conversationKey: 'D-zoe',
  });
  assert.equal(missing.matched, true);
  assert.match(missing.reply, /I did not find a Google Contact matching "zoe"/);
});

test('Mary Tomasko does not match Mary Rita and a first-name Mary asks which one', async () => {
  const maryRita = {
    names: [{ displayName: 'Mary Rita', givenName: 'Mary' }],
    phoneNumbers: [{ value: '+17632094960' }],
  };
  const maryTomasko = {
    names: [{ displayName: 'Mary Tomasko', givenName: 'Mary', familyName: 'Tomasko' }],
    phoneNumbers: [{ value: '+15550101010' }],
  };

  const oneMary = fakeGoogle([maryRita]);
  const miss = await answerContactQuick({
    text: 'whats mary tomasko phone number',
    google: oneMary,
    contactAliases: async () => [],
    conversationKey: 'D-mt-miss',
  });
  assert.equal(miss.matched, true);
  assert.match(miss.reply, /I did not find a Google Contact matching "mary tomasko"/);
  assert.doesNotMatch(miss.reply, /Mary Rita/);
  assert.doesNotMatch(miss.reply, /763/);

  const bothMarys = fakeGoogle([maryRita, maryTomasko]);
  const exact = await answerContactQuick({
    text: 'whats mary tomasko phone number',
    google: bothMarys,
    contactAliases: async () => [],
    conversationKey: 'D-mt-exact',
  });
  assert.match(exact.reply, /Mary Tomasko/);
  assert.match(exact.reply, /\+15550101010/);

  const firstOnly = await answerContactQuick({
    text: 'whats mary phone number',
    google: bothMarys,
    contactAliases: async () => [],
    conversationKey: 'D-mary-first',
  });
  assert.match(firstOnly.reply, /More than one Google Contact matches/);
  assert.match(firstOnly.reply, /Mary Rita/);
  assert.match(firstOnly.reply, /Mary Tomasko/);
});

test('the contacts_lookup tool uses aliases and reports empty fields', async () => {
  const toolbox = createToolbox({
    google: fakeGoogle([jeffRaw()]),
    contactAliases: async () => aliases,
    logger: silentLogger,
  });

  const outcome = await toolbox.run(
    'contacts_lookup',
    { name: 'brother' },
    { userId: 'U1', conversationKey: 'D-tool' },
  );
  assert.equal(outcome.direct, true);
  assert.match(outcome.result, /Jeff Andrews/);
  assert.match(outcome.result, /Phone: \+16306963304/);
  assert.match(outcome.result, /Email: not saved/);
});

test('the phone fast path answers contact questions before the AI', async () => {
  const outcome = await runPhoneFastPath({
    text: 'whats my brothers phone number',
    conversationKey: 'call-1',
    contactLookup: async () => ({
      matched: true,
      reply: 'Jeff Andrews — Phone: +16306963304.',
    }),
    logger: silentLogger,
  });
  assert.equal(outcome.handled, true);
  assert.match(outcome.reply, /Jeff Andrews/);
});
