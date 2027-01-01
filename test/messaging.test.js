import assert from 'node:assert/strict';
import test from 'node:test';

import { answerContactQuick } from '../src/contacts.js';
import { createStateStore } from '../src/state-store.js';
import {
  BRIDGE_NOT_CONFIGURED_REPLY,
  createMessagingService,
  DEFAULT_BRIDGE_TIMEOUT_MS,
  hasMessengerChatLink,
  isMessageSendRequest,
  normalizeMessengerUrl,
  parseCallRequest,
  parseMessageRequest,
} from '../src/messaging.js';
import { runPhoneFastPath } from '../src/phone.js';

const silentLogger = { error() {}, warn() {}, log() {} };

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

function jeffRaw(overrides = {}) {
  return {
    resourceName: 'people/c123456',
    names: [{ displayName: 'Jeff', givenName: 'Jeff' }],
    phoneNumbers: [{ value: '+16306963304' }],
    ...overrides,
  };
}

function fakeGoogle(people = [jeffRaw()]) {
  return {
    configured: true,
    async listContactDirectory() {
      return people;
    },
  };
}

function fakeBridge({ sendImpl, statusImpl } = {}) {
  const calls = { send: [], sendOptions: [], status: [] };
  return {
    configured: true,
    calls,
    async send(payload, options = {}) {
      calls.send.push(payload);
      calls.sendOptions.push(options);
      if (sendImpl) {
        return sendImpl(payload, calls.send.length, options);
      }
      return { ok: true, sent: true, duplicate: false };
    },
    async status(requestId) {
      calls.status.push(requestId);
      if (statusImpl) {
        return statusImpl(requestId, calls.status.length);
      }
      return { found: true, status: 'sent', sent: true };
    },
  };
}

function makeService({
  people = [jeffRaw()],
  google = fakeGoogle(people),
  bridge = fakeBridge(),
  store = createStateStore(),
  ownerSlackUserId = '',
} = {}) {
  return {
    bridge,
    store,
    google,
    messaging: createMessagingService({
      google,
      contactAliases: async () => aliases,
      store,
      bridge,
      ownerSlackUserId,
      logger: silentLogger,
      contactTimeoutMs: 500,
      bridgeTimeoutMs: 500,
      now: () => Date.parse('2026-12-30T15:00:00Z'),
    }),
  };
}

function fakeSheetGoogle(people = [jeffRaw()]) {
  let sheet = null;
  const rows = [];
  return {
    configured: true,
    rows,
    async listContactDirectory() {
      return people;
    },
    async findSpreadsheet() {
      return sheet;
    },
    async createSpreadsheet({ title }) {
      sheet = { id: 'sheet-links', name: title };
      return { spreadsheetId: sheet.id };
    },
    async readSheet() {
      return { values: rows.map((row) => [...row]) };
    },
    async appendSheetRow({ values }) {
      rows.push([...values]);
      return {};
    },
  };
}

const MIKE = {
  source: 'slack',
  isDm: true,
  userId: 'UCPJ17CKW',
};

test('message parser finds TextNow and Messenger requests and ignores lookups', () => {
  const text = parseMessageRequest(
    'text Jeff Andrews saying I am running late',
  );
  assert.equal(text.matched, true);
  assert.equal(text.channel, 'textnow');
  assert.equal(text.query, 'Jeff Andrews');
  assert.equal(text.body, 'I am running late');

  const messenger = parseMessageRequest(
    'message Jeff Andrews on Messenger saying happy birthday',
  );
  assert.equal(messenger.matched, true);
  assert.equal(messenger.channel, 'messenger');
  assert.equal(messenger.query, 'Jeff Andrews');
  assert.equal(messenger.body, 'happy birthday');

  const object = parseMessageRequest(
    'send Jeff a Messenger message: hello there',
  );
  assert.equal(object.matched, true);
  assert.equal(object.channel, 'messenger');
  assert.equal(object.query, 'Jeff');
  assert.equal(object.body, 'hello there');

  const toText = parseMessageRequest(
    'send a text to my brother that I will call at 6',
  );
  assert.equal(toText.matched, true);
  assert.equal(toText.channel, 'textnow');
  assert.equal(toText.query, 'my brother');
  assert.equal(toText.body, 'I will call at 6');

  const generic = parseMessageRequest('message Jeff saying hello');
  assert.equal(generic.matched, true);
  assert.equal(generic.channel, '');
  assert.equal(generic.body, 'hello');

  assert.equal(parseMessageRequest("what's Jeff Andrews phone number").matched, false);
  assert.equal(parseMessageRequest('text me the latest news').matched, false);
  assert.equal(isMessageSendRequest('tell me about Jeff Andrews'), false);
  assert.equal(
    normalizeMessengerUrl('https://www.messenger.com/t/12345'),
    'https://www.messenger.com/t/12345',
  );
  assert.equal(normalizeMessengerUrl('https://example.com/chat'), '');
});

test('text send asks for confirmation first, sends once, and blocks a second yes', async () => {
  const { messaging, bridge } = makeService();

  const first = await messaging.handle(
    'text Jeff Andrews saying I am running late',
    { conversationKey: 'D-text' },
  );
  assert.equal(first.handled, true);
  assert.match(first.reply, /Send this text to Jeff Andrews at \+16306963304\?/);
  assert.match(first.reply, /I am running late/);
  assert.match(first.reply, /Reply yes to send/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('yes', { conversationKey: 'D-text' });
  assert.equal(sent.handled, true);
  assert.match(sent.reply, /Sent to Jeff Andrews on TextNow\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'textnow');
  assert.equal(bridge.calls.send[0].to.phone, '+16306963304');
  assert.equal(bridge.calls.send[0].body, 'I am running late');
  assert.match(bridge.calls.send[0].requestId, /^[0-9a-f-]{8,}$/);

  const again = await messaging.handle('yes', { conversationKey: 'D-text' });
  assert.match(again.reply, /already sent to Jeff Andrews on TextNow/);
  assert.equal(bridge.calls.send.length, 1);
});

test('Slack text send waits up to 90 seconds and posts a plain working note', async () => {
  assert.equal(DEFAULT_BRIDGE_TIMEOUT_MS, 90000);
  const calls = { send: [], sendOptions: [] };
  let releaseSend;
  const bridge = {
    configured: true,
    async send(payload, options) {
      calls.send.push(payload);
      calls.sendOptions.push(options);
      await new Promise((resolve) => {
        releaseSend = resolve;
      });
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
  const notes = [];
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    logger: silentLogger,
  });

  const asked = await messaging.handle('text Jeff saying hi', {
    conversationKey: 'D-long',
  });
  assert.match(asked.reply, /Send this text to Jeff Andrews/);
  assert.equal(calls.send.length, 0);

  const pending = messaging.handle('yes', {
    conversationKey: 'D-long',
    notify: async (text) => notes.push(text),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.send.length, 1);
  assert.equal(calls.sendOptions[0].timeoutMs, 90000);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Sending the text to Jeff Andrews on TextNow/);
  assert.match(notes[0], /about 90 seconds/);
  assert.match(notes[0], /will not send it twice/);
  assert.match(notes[0], /check send/);

  releaseSend();
  const sent = await pending;
  assert.match(sent.reply, /Sent to Jeff Andrews on TextNow\./);
  assert.equal(calls.send.length, 1);
});

test('an unclear name asks which contact and never sends before confirmation', async () => {
  const people = [
    {
      names: [{ displayName: 'Jeff Smith', givenName: 'Jeff', familyName: 'Smith' }],
      phoneNumbers: [{ value: '+12125550100' }],
    },
    {
      names: [{ displayName: 'Jeff Jones', givenName: 'Jeff', familyName: 'Jones' }],
      phoneNumbers: [{ value: '+12125550101' }],
    },
  ];
  const { messaging, bridge } = makeService({ people });

  const asked = await messaging.handle('text Jeff saying hello', {
    conversationKey: 'D-amb',
  });
  assert.match(asked.reply, /More than one Google Contact matches "Jeff"/);
  assert.match(asked.reply, /Jeff Jones/);
  assert.match(asked.reply, /Jeff Smith/);
  assert.equal(bridge.calls.send.length, 0);

  const chosen = await messaging.handle('2', { conversationKey: 'D-amb' });
  assert.match(chosen.reply, /Send this text to Jeff Smith at \+12125550100\?/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('yes', { conversationKey: 'D-amb' });
  assert.match(sent.reply, /Sent to Jeff Smith on TextNow\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].to.phone, '+12125550100');
});

test('missing phone and multiple numbers are handled honestly', async () => {
  const noPhone = makeService({
    people: [
      {
        names: [{ displayName: 'Sam', givenName: 'Sam' }],
        emailAddresses: [{ value: 'sam@example.com' }],
      },
    ],
  });
  const missing = await noPhone.messaging.handle('text Sam saying hi', {
    conversationKey: 'D-nophone',
  });
  assert.match(missing.reply, /Sam has no phone number saved in Google Contacts/);
  assert.equal(noPhone.bridge.calls.send.length, 0);

  const twoPhones = makeService({
    people: [
      jeffRaw({
        phoneNumbers: [
          { value: '+16306963304' },
          { value: '+12125550123' },
        ],
      }),
    ],
  });
  const asked = await twoPhones.messaging.handle('text Jeff saying hi', {
    conversationKey: 'D-two',
  });
  assert.match(asked.reply, /Which number should I text for Jeff Andrews\?/);
  assert.match(asked.reply, /\+16306963304/);
  assert.match(asked.reply, /\+12125550123/);
  assert.equal(twoPhones.bridge.calls.send.length, 0);

  const picked = await twoPhones.messaging.handle('2', {
    conversationKey: 'D-two',
  });
  assert.match(picked.reply, /at \+12125550123/);
  const sent = await twoPhones.messaging.handle('yes', {
    conversationKey: 'D-two',
  });
  assert.match(sent.reply, /Sent to Jeff Andrews on TextNow\./);
  assert.equal(twoPhones.bridge.calls.send[0].to.phone, '+12125550123');
});

test('Messenger asks for a chat link once, saves it, then confirms and sends', async () => {
  const { messaging, bridge, store } = makeService();

  const needLink = await messaging.handle(
    'message Jeff Andrews on Messenger saying happy birthday',
    { conversationKey: 'D-msg-1' },
  );
  assert.match(needLink.reply, /I do not have a Messenger chat link saved for Jeff Andrews/);
  assert.equal(bridge.calls.send.length, 0);

  const bad = await messaging.handle('https://example.com/not-messenger', {
    conversationKey: 'D-msg-1',
  });
  assert.match(bad.reply, /does not look like a Messenger chat link/);
  assert.equal(bridge.calls.send.length, 0);

  const saved = await messaging.handle('https://www.messenger.com/t/12345', {
    conversationKey: 'D-msg-1',
  });
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews/);
  assert.match(saved.reply, /Send this Messenger message to Jeff Andrews/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('yes', { conversationKey: 'D-msg-1' });
  assert.match(sent.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(bridge.calls.send[0].to.chatUrl, 'https://www.messenger.com/t/12345');
  assert.equal(bridge.calls.send[0].body, 'happy birthday');

  const links = store.get('messengerLinks', {});
  assert.equal(
    Object.values(links)[0].url,
    'https://www.messenger.com/t/12345',
  );

  // A later conversation uses the saved link and goes straight to confirm.
  const second = await messaging.handle(
    'message Jeff on Messenger saying hello again',
    { conversationKey: 'D-msg-2' },
  );
  assert.match(second.reply, /Send this Messenger message to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 1);
  await messaging.handle('no', { conversationKey: 'D-msg-2' });
});

test('a plain message asks TextNow or Messenger, then asks for the message body', async () => {
  const { messaging, bridge } = makeService();

  const channel = await messaging.handle('message Jeff', {
    conversationKey: 'D-channel',
  });
  assert.match(channel.reply, /Should I text Jeff Andrews on TextNow, or message Jeff Andrews on Messenger/);

  const text = await messaging.handle('text', { conversationKey: 'D-channel' });
  assert.match(text.reply, /What should I say to Jeff Andrews\?/);

  const body = await messaging.handle('I will be there at 6', {
    conversationKey: 'D-channel',
  });
  assert.match(body.reply, /Send this text to Jeff Andrews at \+16306963304\?/);
  assert.match(body.reply, /I will be there at 6/);
  const sent = await messaging.handle('yes', { conversationKey: 'D-channel' });
  assert.match(sent.reply, /Sent to Jeff Andrews on TextNow\./);
  assert.equal(bridge.calls.send.length, 1);
});

test('an uncertain bridge result never sends twice and check send can resolve it', async () => {
  let sentActually = false;
  const bridge = fakeBridge({
    async sendImpl() {
      sentActually = true;
      const error = new Error('The PC bridge did not answer.');
      error.uncertain = true;
      throw error;
    },
    async statusImpl() {
      return sentActually
        ? { found: true, status: 'sent', sent: true }
        : { found: false, status: 'missing', sent: false };
    },
  });
  const { messaging } = makeService({ bridge });

  await messaging.handle('text Jeff saying hi', { conversationKey: 'D-unknown' });
  const unknown = await messaging.handle('yes', { conversationKey: 'D-unknown' });
  assert.match(unknown.reply, /cannot tell if it sent to Jeff Andrews on TextNow/);
  assert.match(unknown.reply, /will not send it again/);
  assert.equal(bridge.calls.send.length, 1);

  const checked = await messaging.handle('check send', {
    conversationKey: 'D-unknown',
  });
  assert.match(checked.reply, /already sent to Jeff Andrews on TextNow/);
  assert.equal(bridge.calls.send.length, 1);
});

test('a bridge that is not configured says so plainly and does not queue a send', async () => {
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge: null,
    bridgeUrl: '',
    bridgeToken: '',
    logger: silentLogger,
  });
  const outcome = await messaging.handle('text Jeff saying hi', {
    conversationKey: 'D-off',
  });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.reply, BRIDGE_NOT_CONFIGURED_REPLY);
});

test('call Jeff asks with a contact card and photo, then places the call after yes', async () => {
  assert.deepEqual(parseCallRequest('call Jeff'), {
    matched: true,
    channel: 'call',
    query: 'Jeff',
    body: '',
  });
  assert.deepEqual(parseCallRequest('call my brother'), {
    matched: true,
    channel: 'call',
    query: 'my brother',
    body: '',
  });
  assert.equal(parseCallRequest('call me later').matched, false);

  const people = [
    jeffRaw({
      photos: [{ url: 'https://lh3.googleusercontent.com/jeff', default: false }],
    }),
  ];
  const { messaging, bridge } = makeService({ people });
  const asked = await messaging.handle('call Jeff', { conversationKey: 'D-call' });
  assert.equal(asked.handled, true);
  assert.match(asked.reply, /Call Jeff Andrews at \+16306963304\?/);
  assert.match(asked.reply, /Reply yes to call, or no to cancel\./);
  assert.equal(bridge.calls.send.length, 0);
  const askedCard = asked.blocks?.[0];
  assert.equal(askedCard?.type, 'section');
  assert.equal(askedCard?.accessory?.image_url, 'https://lh3.googleusercontent.com/jeff');
  assert.match(askedCard?.text?.text, /Jeff Andrews/);
  assert.match(askedCard?.text?.text, /Action: Call Jeff Andrews at \+16306963304/);
  assert.match(askedCard?.text?.text, /Result: Waiting for your yes\./);

  const called = await messaging.handle('yes', { conversationKey: 'D-call' });
  assert.match(called.reply, /Call placed to Jeff Andrews at \+16306963304\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'call');
  assert.equal(bridge.calls.send[0].to.phone, '+16306963304');
  assert.equal(bridge.calls.send[0].body, undefined);
  assert.match(called.blocks?.[0]?.text?.text, /Result: Call placed to Jeff Andrews/);
});

test('text confirmation and result cards show the saved contact photo and note when none is saved', async () => {
  const withPhoto = makeService({
    people: [
      jeffRaw({
        photos: [{ url: 'https://lh3.googleusercontent.com/jeff', default: false }],
      }),
    ],
  });
  const asked = await withPhoto.messaging.handle('text Jeff saying hi', {
    conversationKey: 'D-card',
  });
  assert.equal(asked.blocks?.[0]?.accessory?.image_url, 'https://lh3.googleusercontent.com/jeff');
  assert.match(asked.blocks?.[0]?.text?.text, /Action: Text Jeff Andrews at \+16306963304 on TextNow/);
  const sent = await withPhoto.messaging.handle('yes', {
    conversationKey: 'D-card',
  });
  assert.match(sent.blocks?.[0]?.text?.text, /Result: Sent to Jeff Andrews on TextNow\./);

  const noPhoto = makeService();
  const plain = await noPhoto.messaging.handle('text Jeff saying hi', {
    conversationKey: 'D-nophoto',
  });
  assert.equal(plain.blocks?.[0]?.accessory, undefined);
  assert.match(
    plain.blocks?.[1]?.elements?.[0]?.text,
    /No photo saved in Google Contacts\./,
  );
});

test('an unsaved number still gets the same Slack card with Information unavailable and only the number', async () => {
  const { messaging, bridge } = makeService({
    people: [
      {
        resourceName: 'people/c999',
        names: [{ displayName: 'Someone Else', givenName: 'Someone' }],
        phoneNumbers: [{ value: '+12125550199' }],
      },
    ],
  });

  const call = await messaging.handle('call 630-696-3304', {
    conversationKey: 'D-unknown-call',
  });
  assert.equal(call.handled, true);
  assert.match(call.reply, /Call 630-696-3304\?/);
  assert.doesNotMatch(call.reply, /Information unavailable|Someone Else/);
  const callCard = call.blocks?.[0];
  assert.equal(callCard?.accessory, undefined);
  assert.match(callCard?.text?.text, /\*Information unavailable\*/);
  assert.match(callCard?.text?.text, /Action: Call 630-696-3304/);
  assert.match(callCard?.text?.text, /Result: Waiting for your yes\./);
  assert.equal(call.blocks.length, 1, 'no photo note is added when information is unavailable');
  assert.equal(bridge.calls.send.length, 0);

  const called = await messaging.handle('yes', {
    conversationKey: 'D-unknown-call',
  });
  assert.match(called.reply, /Call placed to 630-696-3304\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'call');
  assert.equal(bridge.calls.send[0].to.phone, '630-696-3304');
  assert.match(called.blocks?.[0]?.text?.text, /\*Information unavailable\*/);
  assert.match(called.blocks?.[0]?.text?.text, /Result: Call placed to 630-696-3304\./);

  const text = await messaging.handle('text 630-696-3304 saying hello', {
    conversationKey: 'D-unknown-text',
  });
  assert.match(text.reply, /Send this text to 630-696-3304\?/);
  assert.match(text.reply, /hello/);
  assert.equal(text.blocks?.[0]?.accessory, undefined);
  assert.match(text.blocks?.[0]?.text?.text, /\*Information unavailable\*/);
  assert.match(text.blocks?.[0]?.text?.text, /Action: Text 630-696-3304 on TextNow/);
  const sent = await messaging.handle('yes', {
    conversationKey: 'D-unknown-text',
  });
  assert.match(sent.reply, /Sent to 630-696-3304 on TextNow\./);
  assert.equal(bridge.calls.send.length, 2);
  assert.equal(bridge.calls.send[1].channel, 'textnow');
  assert.equal(bridge.calls.send[1].to.phone, '630-696-3304');
});

test('Slack keeps action cards and the phone path keeps only the spoken contact name', async () => {
  const people = [
    jeffRaw({
      photos: [{ url: 'https://lh3.googleusercontent.com/jeff', default: false }],
    }),
  ];
  const { messaging } = makeService({ people });
  const slack = await runPhoneFastPath({
    text: 'call Jeff',
    conversationKey: 'D-slack-card',
    source: 'slack',
    messageLookup: (question, options) =>
      messaging.handle(question, { ...options, source: 'slack' }),
    logger: silentLogger,
  });
  assert.equal(slack.handled, true);
  assert.match(slack.reply, /Call Jeff Andrews at \+16306963304\?/);
  assert.equal(slack.blocks?.[0]?.accessory?.image_url, 'https://lh3.googleusercontent.com/jeff');

  const phone = await runPhoneFastPath({
    text: 'call Jeff',
    conversationKey: 'D-phone-card',
    source: 'phone',
    messageLookup: (question, options) =>
      messaging.handle(question, { ...options, source: 'phone' }),
    logger: silentLogger,
  });
  assert.equal(phone.handled, true);
  assert.match(phone.reply, /Call Jeff Andrews at \+16306963304\?/);
  assert.equal(phone.blocks, undefined);
});

test('Slack wrapped Messenger e2ee link is saved for the contact and sent on Messenger', async () => {
  const wrapped = '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>';
  assert.equal(
    normalizeMessengerUrl(wrapped),
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
  assert.equal(hasMessengerChatLink(wrapped), true);
  assert.equal(hasMessengerChatLink('https://m.me/jeffandrews'), true);
  assert.equal(hasMessengerChatLink('<https://example.com/page|Page>'), false);

  const { messaging, bridge } = makeService();
  const needLink = await messaging.handle(
    'message Jeff Andrews on Messenger saying happy birthday',
    { conversationKey: 'D-e2ee' },
  );
  assert.match(needLink.reply, /I do not have a Messenger chat link saved for Jeff Andrews/);

  const saved = await messaging.handle(wrapped, {
    conversationKey: 'D-e2ee',
  });
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews/);
  assert.match(
    saved.reply,
    /Send this Messenger message to Jeff Andrews on Messenger \(https:\/\/www\.messenger\.com\/e2ee\/t\/7895966793757937\)/,
  );
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('yes', { conversationKey: 'D-e2ee' });
  assert.equal(sent.reply, 'Sent to Jeff Andrews on Messenger.');
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(
    bridge.calls.send[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
  assert.equal(bridge.calls.send[0].body, 'happy birthday');
});

test('a Messenger link still saves after the 10 minute draft state expires', async () => {
  let current = Date.parse('2026-12-30T15:00:00Z');
  const bridge = fakeBridge();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    logger: silentLogger,
    contactTimeoutMs: 500,
    bridgeTimeoutMs: 500,
    now: () => current,
  });

  const asked = await messaging.handle(
    'message Jeff on Messenger saying hello',
    { conversationKey: 'D-expire' },
  );
  assert.match(asked.reply, /I do not have a Messenger chat link saved/);

  current += 11 * 60 * 1000;
  const saved = await messaging.handle('<https://m.me/jeffandrews|Messenger>', {
    conversationKey: 'D-expire',
  });
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews/);
  assert.match(saved.reply, /Send this Messenger message to Jeff Andrews on Messenger \(https:\/\/m\.me\/jeffandrews\)/);
  assert.match(saved.reply, /hello/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('send it', { conversationKey: 'D-expire' });
  assert.equal(sent.reply, 'Sent to Jeff Andrews on Messenger.');
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].to.chatUrl, 'https://m.me/jeffandrews');
});

test('a Messenger link with no contact is not summarized and does not send', async () => {
  const { messaging, bridge } = makeService();
  const reply = await messaging.handle(
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
    { conversationKey: 'D-nolink' },
  );
  assert.equal(reply.handled, true);
  assert.match(reply.reply, /I need a contact for that Messenger link/);
  assert.equal(bridge.calls.send.length, 0);
});

test('a bridge reply that is not sent true is reported as not sent', async () => {
  const bridge = fakeBridge({
    async sendImpl() {
      return { ok: true, sent: false, error: 'Messenger was not signed in.' };
    },
  });
  const { messaging } = makeService({ bridge });

  const savedLink = await messaging.handle(
    'message Jeff on Messenger saying hi <https://m.me/jeffandrews|Messenger>',
    { conversationKey: 'D-nosent' },
  );
  assert.match(savedLink.reply, /Send this Messenger message to Jeff Andrews on Messenger \(https:\/\/m\.me\/jeffandrews\)/);

  const sent = await messaging.handle('yes', { conversationKey: 'D-nosent' });
  assert.doesNotMatch(sent.reply, /Sent to Jeff/);
  assert.match(sent.reply, /I could not send it: Messenger was not signed in\. It was not sent\./);
});

test('Mike in his Slack DM sends a text straight away with no yes step', async () => {
  const { messaging, bridge } = makeService({
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const sent = await messaging.handle(
    'text Jeff Andrews saying I am running late',
    { ...MIKE, conversationKey: 'D-owner-text' },
  );
  assert.equal(sent.handled, true);
  assert.equal(sent.reply, 'Sent to Jeff Andrews on TextNow.');
  assert.doesNotMatch(sent.reply, /Reply yes|Send this text/);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'textnow');
  assert.equal(bridge.calls.send[0].body, 'I am running late');

  const again = await messaging.handle('yes', {
    ...MIKE,
    conversationKey: 'D-owner-text',
  });
  assert.match(again.reply, /already sent to Jeff Andrews on TextNow/);
  assert.equal(bridge.calls.send.length, 1);
});

test('every other user, non-DM, phone source, and call still waits for yes', async () => {
  const { messaging, bridge } = makeService({
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const otherUser = await messaging.handle('text Jeff Andrews saying hi', {
    conversationKey: 'D-other-user',
    source: 'slack',
    isDm: true,
    userId: 'U2',
  });
  assert.match(otherUser.reply, /Send this text to Jeff Andrews/);
  assert.match(otherUser.reply, /Reply yes to send/);
  assert.equal(bridge.calls.send.length, 0);

  const channelMention = await messaging.handle(
    'text Jeff Andrews saying hi',
    { conversationKey: 'C-owner', source: 'slack', isDm: false, userId: 'UCPJ17CKW' },
  );
  assert.match(channelMention.reply, /Reply yes to send/);
  assert.equal(bridge.calls.send.length, 0);

  const phone = await messaging.handle('text Jeff Andrews saying hi', {
    conversationKey: 'phone-owner',
    source: 'phone',
    isDm: true,
    userId: 'UCPJ17CKW',
  });
  assert.match(phone.reply, /Reply yes to send/);
  assert.equal(bridge.calls.send.length, 0);

  const call = await messaging.handle('call Jeff', {
    ...MIKE,
    conversationKey: 'D-owner-call',
  });
  assert.match(call.reply, /Call Jeff Andrews at \+16306963304\?/);
  assert.match(call.reply, /Reply yes to call, or no to cancel\./);
  assert.equal(bridge.calls.send.length, 0);
});

test('Mike is asked for a missing text and an unclear channel once, then sends at once', async () => {
  const { messaging, bridge } = makeService({
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const ask = { ...MIKE, conversationKey: 'D-owner-ask' };
  const channel = await messaging.handle('message Jeff', ask);
  assert.match(channel.reply, /Should I text Jeff Andrews on TextNow, or message Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 0);

  const body = await messaging.handle('text', ask);
  assert.match(body.reply, /What should I say to Jeff Andrews\?/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('I will be there at 6', ask);
  assert.equal(sent.reply, 'Sent to Jeff Andrews on TextNow.');
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].body, 'I will be there at 6');
});

test('Mike asks once for a missing Messenger link, saves it, and sends at once', async () => {
  const { messaging, bridge, store } = makeService({
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const ask = { ...MIKE, conversationKey: 'D-owner-msg' };
  const needLink = await messaging.handle(
    'message Jeff Andrews on Messenger saying happy birthday',
    ask,
  );
  assert.match(needLink.reply, /I do not have a Messenger chat link saved for Jeff Andrews/);
  assert.match(needLink.reply, /I will save it and send the message/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle(
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
    ask,
  );
  assert.equal(
    sent.reply,
    'Saved the Messenger link for Jeff Andrews. Sent to Jeff Andrews on Messenger.',
  );
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(
    bridge.calls.send[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
  assert.equal(bridge.calls.send[0].body, 'happy birthday');
  assert.equal(
    Object.values(store.get('messengerLinks', {}))[0]?.url,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );

  const again = await messaging.handle(
    'message Jeff on Messenger saying hello again',
    { ...MIKE, conversationKey: 'D-owner-msg-2' },
  );
  assert.equal(again.reply, 'Sent to Jeff Andrews on Messenger.');
  assert.equal(bridge.calls.send.length, 2);
});

test('Mike still sends after a Messenger link pastes in after the draft state expires', async () => {
  let current = Date.parse('2026-12-30T15:00:00Z');
  const bridge = fakeBridge();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
    contactTimeoutMs: 500,
    bridgeTimeoutMs: 500,
    now: () => current,
  });
  const ask = { ...MIKE, conversationKey: 'D-owner-expire' };
  const asked = await messaging.handle(
    'message Jeff on Messenger saying hello',
    ask,
  );
  assert.match(asked.reply, /I do not have a Messenger chat link saved/);

  current += 11 * 60 * 1000;
  const sent = await messaging.handle('<https://m.me/jeffandrews|Messenger>', ask);
  assert.equal(
    sent.reply,
    'Saved the Messenger link for Jeff Andrews. Sent to Jeff Andrews on Messenger.',
  );
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].to.chatUrl, 'https://m.me/jeffandrews');
});

test('Mary Tomasko does not match Mary Rita and a first-name Mary asks which one', async () => {
  const maryRita = {
    resourceName: 'people/maryrita',
    names: [{ displayName: 'Mary Rita', givenName: 'Mary' }],
    phoneNumbers: [{ value: '+17632094960' }],
  };
  const maryTomasko = {
    resourceName: 'people/marytomasko',
    names: [{ displayName: 'Mary Tomasko', givenName: 'Mary', familyName: 'Tomasko' }],
    phoneNumbers: [{ value: '+15550101010' }],
  };
  const asked = await makeService({ people: [maryRita] }).messaging.handle(
    'send facebook message to mary tomasko',
    { ...MIKE, conversationKey: 'D-mt-one' },
  );
  assert.equal(asked.handled, true);
  assert.match(asked.reply, /I do not have a saved contact named "mary tomasko"/);
  assert.doesNotMatch(asked.reply, /Mary Rita/);

  const { messaging, bridge } = makeService({ people: [maryRita, maryTomasko] });
  const typed = await messaging.handle('send facebook message to mary tomasko', {
    ...MIKE,
    conversationKey: 'D-mt-two',
  });
  assert.equal(typed.reply, 'What should I say to Mary Tomasko?');
  assert.equal(bridge.calls.send.length, 0);

  const which = await messaging.handle('message Mary on Messenger saying hi', {
    ...MIKE,
    conversationKey: 'D-mary-which',
  });
  assert.match(which.reply, /More than one Google Contact matches/);
  assert.match(which.reply, /1\. Mary Rita/);
  assert.match(which.reply, /2\. Mary Tomasko/);
  assert.equal(bridge.calls.send.length, 0);
});

test('an AI tool request remembers the contact and body for a later bare link paste', async () => {
  const maryRita = {
    resourceName: 'people/maryrita',
    names: [{ displayName: 'Mary Rita', givenName: 'Mary' }],
    phoneNumbers: [{ value: '+17632094960' }],
  };
  const { messaging, bridge } = makeService({
    people: [maryRita],
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const ask = { ...MIKE, conversationKey: 'D-ai-link' };
  const needLink = await messaging.request({
    query: 'Mary Rita',
    channel: 'messenger',
    body: 'im doing well',
    ...ask,
  });
  assert.match(needLink.reply, /I do not have a Messenger chat link saved for Mary Rita/);
  assert.match(needLink.reply, /I will save it and send the message/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle(
    'https://www.messenger.com/e2ee/t/7562315603814193',
    ask,
  );
  assert.equal(
    sent.reply,
    'Saved the Messenger link for Mary Rita. Sent to Mary Rita on Messenger.',
  );
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(
    bridge.calls.send[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7562315603814193',
  );
  assert.equal(bridge.calls.send[0].body, 'im doing well');
});

test('facebook message means Messenger and asks the body then sends through the bridge', async () => {
  const parsed = parseMessageRequest('send jeff a facebook message');
  assert.equal(parsed.matched, true);
  assert.equal(parsed.channel, 'messenger');
  assert.equal(parsed.query, 'jeff');
  assert.equal(parsed.body, '');

  const { messaging, bridge } = makeService({ ownerSlackUserId: 'UCPJ17CKW' });
  const ask = { ...MIKE, conversationKey: 'D-fb' };
  const asked = await messaging.handle('send jeff a facebook message', ask);
  assert.equal(asked.handled, true);
  assert.match(asked.reply, /What should I say to Jeff Andrews\?/);
  assert.doesNotMatch(asked.reply, /not able to send a Facebook/i);
  assert.equal(bridge.calls.send.length, 0);

  const body = await messaging.handle('hello from Facebook', ask);
  assert.match(body.reply, /do not have a Messenger chat link saved for Jeff Andrews/);

  const sent = await messaging.handle(
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
    ask,
  );
  assert.match(sent.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(bridge.calls.send[0].body, 'hello from Facebook');
  assert.equal(
    bridge.calls.send[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
});

test('a saved Messenger link is kept on the contact card and reused after a restart', async () => {
  const google = fakeSheetGoogle([jeffRaw()]);
  const store = createStateStore();
  const firstBridge = fakeBridge();
  const first = createMessagingService({
    google,
    contactAliases: async () => aliases,
    store,
    bridge: firstBridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
    contactTimeoutMs: 500,
    bridgeTimeoutMs: 500,
    now: () => Date.parse('2026-12-30T15:00:00Z'),
  });
  const seed = { ...MIKE, conversationKey: 'D-save-link' };
  const need = await first.handle(
    'send jeff a message on messenger saying hello',
    seed,
  );
  assert.match(need.reply, /do not have a Messenger chat link saved/);
  const saved = await first.handle(
    '<https://www.messenger.com/e2ee/t/7895966793757937|Messenger>',
    seed,
  );
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews\./);
  assert.equal(firstBridge.calls.send.length, 1);
  assert.ok(google.rows.length >= 1, 'link should be saved in the Google Sheet');

  // A new service with an empty local store simulates a redeploy.
  const secondBridge = fakeBridge();
  const second = createMessagingService({
    google,
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge: secondBridge,
    ownerSlackUserId: 'UCPJ17CKW',
    logger: silentLogger,
    contactTimeoutMs: 500,
    bridgeTimeoutMs: 500,
    now: () => Date.parse('2026-12-31T15:00:00Z'),
  });
  await second.loadLinks();

  const card = await answerContactQuick({
    text: 'tell me about jeff andrews',
    google,
    contactAliases: async () => aliases,
    messengerLinkFor: (contact) => second.getMessengerLink(contact)?.url ?? '',
    conversationKey: 'D-card-after-restart',
  });
  assert.match(
    card.reply,
    /Messenger: https:\/\/www\.messenger\.com\/e2ee\/t\/7895966793757937/,
  );

  const ask = { ...MIKE, conversationKey: 'D-after-restart' };
  const asked = await second.handle('send jeff a message', ask);
  assert.match(asked.reply, /What should I say to Jeff Andrews\?/);
  assert.doesNotMatch(asked.reply, /Messenger chat link/);
  assert.equal(secondBridge.calls.send.length, 0);

  const sent = await second.handle('hi from the card', ask);
  assert.match(sent.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(secondBridge.calls.send.length, 1);
  assert.equal(secondBridge.calls.send[0].channel, 'messenger');
  assert.equal(secondBridge.calls.send[0].body, 'hi from the card');
  assert.equal(
    secondBridge.calls.send[0].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
});

test('Mike in his Slack DM accepts the Messenger fallback with no yes step', async () => {
  const { messaging, bridge } = makeService({ ownerSlackUserId: 'UCPJ17CKW' });
  const seed = { ...MIKE, conversationKey: 'D-offer-seed' };
  await messaging.handle('send jeff a message on messenger saying hi', seed);
  const saved = await messaging.handle(
    'https://www.messenger.com/e2ee/t/7895966793757937',
    seed,
  );
  assert.match(saved.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);

  const offer = await messaging.request({
    query: 'Jeff Andrews',
    channel: 'instagram',
    body: '',
    conversationKey: 'D-offer',
    ...MIKE,
  });
  assert.doesNotMatch(offer.reply, /Would you like me to send it via Messenger/);
  assert.match(offer.reply, /What should I say to Jeff Andrews\?/);
  assert.equal(bridge.calls.send.length, 1);

  const sent = await messaging.handle('hello again', {
    conversationKey: 'D-offer',
    ...MIKE,
  });
  assert.match(sent.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 2);
  assert.equal(bridge.calls.send[1].body, 'hello again');
  assert.equal(
    bridge.calls.send[1].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );

  const withBody = await messaging.request({
    query: 'Jeff Andrews',
    channel: 'whatsapp',
    body: 'straight through',
    conversationKey: 'D-offer-body',
    ...MIKE,
  });
  assert.match(withBody.reply, /Sent to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 3);
  assert.equal(bridge.calls.send[2].body, 'straight through');
  assert.equal(
    bridge.calls.send[2].to.chatUrl,
    'https://www.messenger.com/e2ee/t/7895966793757937',
  );
});


test('a bare what in a Messenger contact choice keeps the list and never picks one', async () => {
  const google = fakeGoogle([
    { names: [{ displayName: 'Jeff Smith', givenName: 'Jeff', familyName: 'Smith' }], phoneNumbers: [{ value: '+12125550100' }] },
    { names: [{ displayName: 'Jeff Jones', givenName: 'Jeff', familyName: 'Jones' }], phoneNumbers: [{ value: '+12125550101' }] },
  ]);
  const { messaging, bridge } = makeService({ google });
  const ask = { ...MIKE, conversationKey: 'D-choice-what' };
  const asked = await messaging.handle('send jeff a message on messenger', ask);
  assert.match(asked.reply, /More than one Google Contact matches/);
  assert.match(asked.reply, /1\. Jeff Jones/);
  assert.match(asked.reply, /2\. Jeff Smith/);

  const what = await messaging.handle('what', ask);
  assert.deepEqual(what.reply.includes('More than one Google Contact matches'), true);
  assert.equal(bridge.calls.send.length, 0);

  const picked = await messaging.handle('2', ask);
  assert.match(picked.reply, /What should I say to Jeff Smith\?/);
});

test('the phone fast path uses the messaging path before the AI', async () => {
  const outcome = await runPhoneFastPath({
    text: 'text Jeff Andrews saying I am running late',
    conversationKey: 'call-1',
    messageLookup: async () => ({
      handled: true,
      reply: 'Send this text to Jeff Andrews at +16306963304?',
    }),
    logger: silentLogger,
  });
  assert.equal(outcome.handled, true);
  assert.match(outcome.reply, /Send this text to Jeff Andrews/);
});

test('a phone call send still asks for yes and places no call', async () => {
  const { messaging, bridge } = makeService({
    ownerSlackUserId: 'UCPJ17CKW',
  });
  const asked = await messaging.handle('call Jeff', {
    conversationKey: 'phone-call-yes',
    source: 'phone',
    isDm: false,
    userId: 'UCPJ17CKW',
  });
  assert.match(asked.reply, /Call Jeff Andrews at \+16306963304\?/);
  assert.match(asked.reply, /Reply yes to call, or no to cancel\./);
  assert.equal(bridge.calls.send.length, 0);
});
