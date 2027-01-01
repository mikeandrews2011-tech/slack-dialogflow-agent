import assert from 'node:assert/strict';
import test from 'node:test';

import { createGeminiService } from '../src/gemini.js';
import {
  createGoogleClient,
  DRIVE_SCOPE_REPLY,
  GOOGLE_NOT_CONNECTED_REPLY,
  GOOGLE_OAUTH_SCOPES,
  YOUTUBE_QUOTA_REPLY,
} from '../src/google.js';
import { createToolbox } from '../src/tools.js';

const silentLogger = { error() {}, warn() {} };
const FIXED_NOW = () => new Date('2026-12-25T20:05:00Z');

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeGoogleFetch(handler) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const record = {
      url,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
      parsed: new URL(url),
    };
    requests.push(record);

    if (record.parsed.origin === 'https://oauth2.googleapis.com') {
      return jsonResponse({ access_token: 'test-access-token', expires_in: 3600 });
    }

    return handler(record);
  };
  return { fetchImpl, requests };
}

function createGoogleToolbox({ handler, now = FIXED_NOW } = {}) {
  const { fetchImpl, requests } = makeGoogleFetch(handler);
  const google = createGoogleClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    fetchImpl,
  });
  const toolbox = createToolbox({ google, now, logger: silentLogger });
  return { toolbox, requests, google };
}

function mailHeaders(id) {
  if (id === 'm1') {
    return [
      { name: 'From', value: 'Alice Smith <alice@example.com>' },
      { name: 'Subject', value: 'Invoice' },
      { name: 'Date', value: 'Fri, 25 Dec 2026 14:00:00 -0600' },
    ];
  }
  return [
    { name: 'From', value: 'bob@example.com' },
    { name: 'Subject', value: 'Hello' },
    { name: 'Date', value: 'Fri, 25 Dec 2026 09:00:00 -0600' },
  ];
}

test('all Google tools answer with the setup line when Google is not connected', async () => {
  const toolbox = createToolbox({
    google: createGoogleClient({}),
    logger: silentLogger,
  });

  assert.equal(toolbox.declarations.length, 32);
  assert.deepEqual(
    toolbox.declarations.slice(9).map((item) => item.name),
    [
      'mail_unread',
      'mail_search',
      'mail_read',
      'mail_send',
      'mail_delete',
      'cal_today',
      'cal_upcoming',
      'cal_add',
      'drive_search',
      'drive_list_folder',
      'sheet_read',
      'sheet_append',
      'mail_summary',
      'mail_reply',
      'mail_mute_sender',
      'tasks_list',
      'tasks_add',
      'tasks_complete',
      'contacts_lookup',
      'youtube_latest',
      'youtube_summarize',
      'drive_save_note',
      'spending_add',
    ],
  );

  const calls = [
    ['mail_unread', {}],
    ['mail_search', { query: 'invoice' }],
    ['mail_read', { id: '1' }],
    ['mail_send', { to: 'bob@example.com', subject: 'Hi', body: 'Hello' }],
    ['mail_delete', { id: '1' }],
    ['cal_today', {}],
    ['cal_upcoming', {}],
    ['cal_add', { title: 'Dentist', start: '2026-12-28T14:00' }],
    ['drive_search', { query: 'budget' }],
    ['drive_list_folder', { folder: 'Hailey' }],
    ['sheet_read', {}],
    ['sheet_append', { row: ['Milk', '2'] }],
    ['mail_summary', {}],
    ['mail_reply', { body: 'Hi' }],
    ['tasks_list', {}],
    ['tasks_add', { title: 'Milk' }],
    ['tasks_complete', { task: 'Milk' }],
    ['contacts_lookup', { name: 'Sam' }],
    ['youtube_latest', {}],
    ['youtube_summarize', {}],
    ['drive_save_note', { text: 'Remember this' }],
    ['spending_add', { amount: '20' }],
  ];

  for (const [name, args] of calls) {
    const outcome = await toolbox.run(name, args, {
      userId: 'U1',
      conversationKey: 'D1',
    });
    assert.equal(outcome.result, GOOGLE_NOT_CONNECTED_REPLY, name);
    assert.equal(outcome.direct, true, name);
    assert.match(outcome.result, /https:\/\/slack-bot-luu5\.onrender\.com\/oauth2\/start/);
  }

  // No draft was kept while Google is off.
  const confirmation = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.equal(confirmation, null);
});

test('mail_unread lists the unread count and the latest 5 with request shape', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({
          resultSizeEstimate: 12,
          messages: [{ id: 'm1' }, { id: 'm2' }],
        });
      }
      const match = req.parsed.pathname.match(/\/messages\/(.+)$/);
      if (match) {
        return jsonResponse({
          payload: { headers: mailHeaders(match[1]) },
          snippet: match[1] === 'm1' ? 'Please send\nthe report by Friday.' : 'Short note',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const outcome = await toolbox.run('mail_unread', {}, { userId: 'U1', conversationKey: 'D1' });

  assert.equal(
    outcome.result,
    [
      'Unread: 12',
      '1. Alice Smith — "Invoice" — Dec 25, 2:00 PM — Please send the report by Friday. (id: m1)',
      '2. bob@example.com — "Hello" — Dec 25, 9:00 AM — Short note (id: m2)',
    ].join('\n'),
  );

  const listRequest = requests.find(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages',
  );
  assert.equal(listRequest.method, 'GET');
  assert.equal(listRequest.parsed.hostname, 'gmail.googleapis.com');
  assert.equal(listRequest.parsed.searchParams.get('q'), 'is:unread');
  assert.equal(listRequest.parsed.searchParams.get('maxResults'), '5');
  assert.equal(listRequest.parsed.searchParams.get('fields'), 'nextPageToken,resultSizeEstimate,messages(id)');
  assert.equal(listRequest.headers.Authorization, 'Bearer test-access-token');

  const metadataRequest = requests.find(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages/m1',
  );
  assert.equal(metadataRequest.parsed.searchParams.get('format'), 'metadata');
  assert.deepEqual(metadataRequest.parsed.searchParams.getAll('metadataHeaders'), [
    'From',
    'Subject',
    'Date',
  ]);
});

test('mail_search then mail_read uses the list id and trims the body', async () => {
  const longBody = 'x'.repeat(1800);
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({ messages: [{ id: 'm1' }, { id: 'm9' }] });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1') {
        return jsonResponse({
          payload: { headers: mailHeaders('m1') },
          snippet: 'Invoice attached',
        });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m9') {
        return jsonResponse({
          payload: {
            headers: mailHeaders('m9'),
            parts: [
              {
                mimeType: 'text/plain',
                body: {
                  data: Buffer.from('Hello there.\nThis is the body.', 'utf8').toString(
                    'base64url',
                  ),
                },
              },
            ],
          },
          snippet: 'Hello',
        });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/long') {
        return jsonResponse({
          payload: {
            mimeType: 'text/plain',
            headers: mailHeaders('m1'),
            body: {
              data: Buffer.from(longBody, 'utf8').toString('base64url'),
            },
          },
          snippet: 'long',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const context = { userId: 'U1', conversationKey: 'D1' };
  const search = await toolbox.run('mail_search', { query: 'from:alice invoice' }, context);
  assert.equal(search.direct, true);
  assert.match(search.result, /^I found 2 emails for "from:alice invoice":/);
  assert.match(search.result, /1\. Alice Smith — "Invoice"/);

  const searchRequest = requests.find(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages',
  );
  assert.equal(searchRequest.parsed.searchParams.get('q'), 'from:alice invoice -in:trash');
  assert.equal(searchRequest.parsed.searchParams.get('maxResults'), '100');

  const read = await toolbox.run('mail_read', { id: '2' }, context);
  assert.equal(
    read.result,
    [
      'From: bob@example.com',
      'Subject: Hello',
      'Date: Dec 25, 9:00 AM',
      '',
      'Hello there.\nThis is the body.',
    ].join('\n'),
  );

  const fullRequest = requests
    .filter(
      (req) =>
        req.parsed.pathname === '/gmail/v1/users/me/messages/m9' &&
        req.parsed.searchParams.get('format') === 'full',
    )
    .at(-1);
  assert.ok(fullRequest);

  const long = await toolbox.run('mail_read', { id: 'long' }, context);
  const longText = long.result.split('\n\n')[1];
  assert.equal(longText.length, 1501);
  assert.ok(longText.endsWith('…'));
});

test('mail_send asks for a clear yes, then sends the saved draft', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/send') {
        return jsonResponse({ id: 'sent-1' });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const draft = await toolbox.run(
    'mail_send',
    { to: 'bob@example.com', subject: 'Lunch', body: 'Want lunch at noon?' },
    context,
  );

  assert.equal(draft.direct, true);
  assert.equal(
    draft.result,
    [
      'Draft email:',
      'To: bob@example.com',
      'Subject: Lunch',
      'Body: Want lunch at noon?',
      '',
      'If this is right, say yes to send.',
    ].join('\n'),
  );
  assert.ok(requests.every((req) => !req.url.includes('/messages/send')));

  // A different thread cannot confirm this draft.
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'C9',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );
  assert.ok(requests.every((req) => !req.url.includes('/messages/send')));

  const sent = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'Yes!',
  });
  assert.deepEqual(sent, { handled: true, reply: 'Email sent to bob@example.com.' });

  const sendRequest = requests.find((req) =>
    req.url.includes('/messages/send'),
  );
  assert.equal(sendRequest.method, 'POST');
  assert.equal(sendRequest.parsed.hostname, 'gmail.googleapis.com');
  assert.equal(sendRequest.headers['Content-Type'], 'application/json');
  const raw = Buffer.from(JSON.parse(sendRequest.body).raw, 'base64url').toString('utf8');
  assert.match(raw, /^To: bob@example\.com\r\nSubject: Lunch\r\n/);
  assert.match(raw, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(raw, /\r\n\r\nWant lunch at noon\?$/);

  // The draft is gone after it is sent.
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'D1',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );
});

test('mail_send drops the draft on no or on a new subject', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: () =>
      jsonResponse({ id: 'sent-1' }),
  });
  const context = { userId: 'U1', conversationKey: 'D1' };
  const draftArgs = { to: 'bob@example.com', subject: 'Lunch', body: 'Noon?' };

  await toolbox.run('mail_send', draftArgs, context);
  const no = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'no',
  });
  assert.deepEqual(no, { handled: true, reply: 'Okay, I did not send it.' });
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'D1',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );

  await toolbox.run('mail_send', draftArgs, context);
  const changed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'what time is it?',
  });
  assert.deepEqual(changed, { handled: false });
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'D1',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );

  assert.ok(requests.every((req) => !req.url.includes('/messages/send')));
});

test('mail_delete drafts one match, waits for yes, then moves it to Trash', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({ messages: [{ id: 'm1' }] });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1') {
        return jsonResponse({
          payload: { headers: mailHeaders('m1') },
          snippet: 'Invoice attached',
        });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1/trash') {
        return jsonResponse({ id: 'm1', labelIds: ['TRASH'] });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const draft = await toolbox.run(
    'mail_delete',
    { query: 'from:alice invoice' },
    context,
  );

  assert.equal(draft.direct, true);
  assert.equal(
    draft.result,
    [
      'Draft delete:',
      'From: Alice Smith',
      'Subject: Invoice',
      'Date: Dec 25, 2:00 PM',
      '',
      'If this is right, say yes to move it to Trash. You can restore it from Trash.',
    ].join('\n'),
  );

  const listRequest = requests.find(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages',
  );
  assert.equal(listRequest.parsed.searchParams.get('q'), 'from:alice invoice -in:trash');
  assert.equal(listRequest.parsed.searchParams.get('maxResults'), '100');

  // Nothing is trashed before a clear yes in the same conversation.
  assert.ok(requests.every((req) => !req.url.includes('/trash')));
  assert.ok(requests.every((req) => req.method !== 'DELETE'));
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'C9',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );
  assert.ok(requests.every((req) => !req.url.includes('/trash')));

  const trashed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(trashed, {
    handled: true,
    reply:
      'Moved to Trash: "Invoice" from Alice Smith. You can restore it from Trash.',
  });

  const trashRequest = requests.find((req) => req.url.includes('/trash'));
  assert.equal(trashRequest.method, 'POST');
  assert.equal(trashRequest.parsed.hostname, 'gmail.googleapis.com');
  assert.equal(
    trashRequest.parsed.pathname,
    '/gmail/v1/users/me/messages/m1/trash',
  );
  assert.equal(trashRequest.headers.Authorization, 'Bearer test-access-token');

  // The draft is gone after it is trashed.
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'D1',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );
});

test('mail_delete asks which one when several match, and drops the draft on no', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({ messages: [{ id: 'm1' }, { id: 'm2' }] });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1') {
        return jsonResponse({
          payload: { headers: mailHeaders('m1') },
          snippet: 'Invoice attached',
        });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m2') {
        return jsonResponse({
          payload: { headers: mailHeaders('m2') },
          snippet: 'Short note',
        });
      }
      if (req.parsed.pathname.endsWith('/trash')) {
        return jsonResponse({ id: 'm1', labelIds: ['TRASH'] });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const ambiguous = await toolbox.run('mail_delete', { query: 'from:alice' }, context);
  assert.equal(ambiguous.direct, true);
  assert.equal(
    ambiguous.result,
    [
      'I found 2 emails for "from:alice":',
      '1. Alice Smith — "Invoice" — Dec 25, 2:00 PM — Invoice attached (id: m1)',
      '2. bob@example.com — "Hello" — Dec 25, 9:00 AM — Short note (id: m2)',
      '',
      'Which one should I delete? Give me the number, or say "delete all".',
    ].join('\n'),
  );
  assert.ok(requests.every((req) => !req.url.includes('/trash')));

  // "Delete number 2" uses the list from the question above.
  const second = await toolbox.run('mail_delete', { id: '2' }, context);
  assert.equal(second.direct, true);
  assert.match(second.result, /^Draft delete:\nFrom: bob@example\.com\nSubject: Hello/);

  const no = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'no',
  });
  assert.deepEqual(no, { handled: true, reply: 'Okay, I did not delete it.' });
  assert.ok(requests.every((req) => !req.url.includes('/trash')));

  // A new subject drops the draft.
  await toolbox.run('mail_delete', { id: '1' }, context);
  const changed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'what time is it?',
  });
  assert.deepEqual(changed, { handled: false });
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: 'D1',
      userId: 'U1',
      text: 'yes',
    }),
    null,
  );
  assert.ok(requests.every((req) => !req.url.includes('/trash')));

  // "The last email from X" picks only the newest match.
  const latest = await toolbox.run(
    'mail_delete',
    { query: 'from:alice', latest: true },
    context,
  );
  assert.match(latest.result, /^Draft delete:\nFrom: Alice Smith\nSubject: Invoice/);
  const listRequest = requests
    .filter((req) => req.parsed.pathname === '/gmail/v1/users/me/messages')
    .at(-1);
  assert.equal(listRequest.parsed.searchParams.get('q'), 'from:alice -in:trash');

  const trashed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes delete it',
  });
  assert.equal(trashed.handled, true);
  assert.match(trashed.reply, /^Moved to Trash: "Invoice" from Alice Smith\./);
  assert.equal(
    requests.filter(
      (req) =>
        req.method === 'POST' &&
        req.parsed.pathname === '/gmail/v1/users/me/messages/m1/trash',
    ).length,
    1,
  );
});

test('mail_delete with no id uses the last list, and asks when there is none', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({ messages: [{ id: 'm1' }] });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1') {
        return jsonResponse({
          payload: { headers: mailHeaders('m1') },
          snippet: 'Invoice attached',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const none = await toolbox.run('mail_delete', {}, {
    userId: 'U1',
    conversationKey: 'D2',
  });
  assert.equal(none.direct, true);
  assert.equal(
    none.result,
    'Tell me which email to delete: the sender, the subject, or the number from the last list.',
  );
  assert.ok(requests.every((req) => !req.url.includes('/trash')));

  // "Delete that one" after a one-item search.
  const list = await toolbox.run('mail_search', { query: 'invoice' }, {
    userId: 'U1',
    conversationKey: 'D2',
  });
  assert.match(list.result, /^I found 1 email for "invoice":/);

  const one = await toolbox.run('mail_delete', {}, {
    userId: 'U1',
    conversationKey: 'D2',
  });
  assert.equal(one.direct, true);
  assert.match(one.result, /^Draft delete:\nFrom: Alice Smith\nSubject: Invoice/);
  assert.ok(requests.every((req) => !req.url.includes('/trash')));
});

test('cal_add asks for a clear yes, then creates the event in Minneapolis time', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/calendar/v3/calendars/primary/events') {
        return jsonResponse({ id: 'event-1' });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const draft = await toolbox.run(
    'cal_add',
    {
      title: 'Dentist',
      start: '2026-12-28T14:00',
      duration_minutes: 30,
      description: 'Bring insurance card',
    },
    context,
  );

  assert.equal(draft.direct, true);
  assert.equal(
    draft.result,
    [
      'Draft event:',
      'Title: Dentist',
      'Start: Monday, December 28, 2026 at 2:00 PM CST',
      'End: Monday, December 28, 2026 at 2:30 PM CST',
      'Description: Bring insurance card',
      '',
      'If this is right, say yes to add.',
    ].join('\n'),
  );
  assert.ok(
    requests.every(
      (req) =>
        !(req.method === 'POST' && req.url.includes('/calendar/v3/')),
    ),
  );

  const added = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(added, {
    handled: true,
    reply: 'Added to calendar: Dentist, Dec 28, 2:00 PM.',
  });

  const createRequest = requests.find(
    (req) => req.method === 'POST' && req.parsed.pathname === '/calendar/v3/calendars/primary/events',
  );
  const body = JSON.parse(createRequest.body);
  assert.equal(body.summary, 'Dentist');
  assert.equal(body.description, 'Bring insurance card');
  assert.equal(body.start.dateTime, '2026-12-28T20:00:00.000Z');
  assert.equal(body.end.dateTime, '2026-12-28T20:30:00.000Z');
  assert.equal(body.start.timeZone, 'America/Chicago');
  assert.equal(body.end.timeZone, 'America/Chicago');

  // A second draft, then no, must not create anything.
  await toolbox.run('cal_add', { title: 'Call', start: '2026-12-29T09:00' }, context);
  const no = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'nope',
  });
  assert.deepEqual(no, { handled: true, reply: 'Okay, I did not add it.' });
  assert.equal(
    requests.filter(
      (req) => req.method === 'POST' && req.url.includes('/calendar/v3/'),
    ).length,
    1,
  );
});

test('cal_add reports an existing event and does not repeat the same draft confirmation', async () => {
  let items = [
    {
      status: 'confirmed',
      summary: 'Dinner',
      start: { dateTime: '2026-12-29T00:00:00Z' },
      end: { dateTime: '2026-12-29T01:00:00Z' },
    },
  ];
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (
        req.parsed.pathname === '/calendar/v3/calendars/primary/events' &&
        req.method === 'GET'
      ) {
        return jsonResponse({ items });
      }
      return jsonResponse({ id: 'event-x' });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };
  const calendarPosts = () =>
    requests.filter(
      (req) => req.method === 'POST' && req.url.includes('/calendar/v3/'),
    ).length;

  const existing = await toolbox.run(
    'cal_add',
    { title: 'dinner', start: '2026-12-28T18:00' },
    context,
  );
  assert.equal(existing.direct, true);
  assert.match(existing.result, /already on your calendar/);
  assert.match(existing.result, /Dinner/);
  assert.equal(calendarPosts(), 0);
  assert.equal(
    await toolbox.handleConfirmation({ conversationKey: 'D1', userId: 'U1', text: 'yes' }),
    null,
  );

  // With no match on the calendar, the first draft is offered once.
  items = [];
  const first = await toolbox.run(
    'cal_add',
    { title: 'Call', start: '2026-12-29T09:00' },
    context,
  );
  assert.match(first.result, /^Draft event:/);
  const other = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'what time is it',
  });
  assert.deepEqual(other, { handled: false });
  const second = await toolbox.run(
    'cal_add',
    { title: 'call', start: '2026-12-29T09:00' },
    context,
  );
  assert.equal(second.direct, true);
  assert.match(second.result, /already have a draft/);
  assert.equal(calendarPosts(), 0);
  const confirmed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(confirmed, {
    handled: true,
    reply: 'Added to calendar: Call, Dec 29, 9:00 AM.',
  });
  assert.equal(calendarPosts(), 1);
});

test('cal_today and cal_upcoming list events with Minneapolis times', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/calendar/v3/calendars/primary/events') {
        return jsonResponse({
          items: [
            {
              summary: 'Team sync',
              start: { dateTime: '2026-12-25T21:00:00Z' },
              end: { dateTime: '2026-12-25T22:00:00Z' },
            },
            {
              summary: 'Holiday',
              start: { date: '2026-12-25' },
              end: { date: '2026-12-26' },
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const today = await toolbox.run('cal_today', {}, { userId: 'U1' });
  assert.equal(
    today.result,
    [
      'Today in Minneapolis:',
      '- Dec 25, 3:00 PM to 4:00 PM: Team sync',
      '- 2026-12-25 (all day): Holiday',
    ].join('\n'),
  );

  const todayRequest = requests.find(
    (req) => req.parsed.pathname === '/calendar/v3/calendars/primary/events',
  );
  assert.equal(todayRequest.parsed.searchParams.get('timeMin'), '2026-12-25T06:00:00.000Z');
  assert.equal(todayRequest.parsed.searchParams.get('timeMax'), '2026-12-26T06:00:00.000Z');
  assert.equal(todayRequest.parsed.searchParams.get('singleEvents'), 'true');
  assert.equal(todayRequest.parsed.searchParams.get('orderBy'), 'startTime');

  const upcoming = await toolbox.run('cal_upcoming', {}, { userId: 'U1' });
  assert.match(upcoming.result, /^Next 7 days in Minneapolis:/);
  const upcomingRequest = requests.filter(
    (req) => req.parsed.pathname === '/calendar/v3/calendars/primary/events',
  )[1];
  assert.equal(upcomingRequest.parsed.searchParams.get('timeMin'), '2026-12-25T20:05:00.000Z');
  assert.equal(upcomingRequest.parsed.searchParams.get('timeMax'), '2027-01-01T06:00:00.000Z');
});

test('drive_search returns up to 5 files with type and date', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/drive/v3/files') {
        return jsonResponse({
          files: [
            {
              id: 'file-1',
              name: 'Budget 2027',
              mimeType: 'application/vnd.google-apps.spreadsheet',
              modifiedTime: '2026-12-20T15:00:00Z',
            },
            {
              id: 'file-2',
              name: 'Budget notes.pdf',
              mimeType: 'application/pdf',
              modifiedTime: '2026-12-19T15:00:00Z',
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const outcome = await toolbox.run(
    'drive_search',
    { query: "Budget 2027's plan" },
    { userId: 'U1' },
  );

  assert.equal(
    outcome.result,
    [
      'Drive files:',
      '1. Budget 2027 — Google Sheet — modified Dec 20, 2026 — id: file-1',
      '2. Budget notes.pdf — PDF — modified Dec 19, 2026 — id: file-2',
    ].join('\n'),
  );

  const driveRequest = requests.find(
    (req) => req.parsed.pathname === '/drive/v3/files',
  );
  assert.equal(
    driveRequest.parsed.searchParams.get('q'),
    "trashed = false and (name contains 'Budget 2027\\'s plan' or fullText contains 'Budget 2027\\'s plan')",
  );
  assert.equal(driveRequest.parsed.searchParams.get('pageSize'), '5');
  assert.equal(
    driveRequest.parsed.searchParams.get('fields'),
    'files(id,name,mimeType,modifiedTime,webViewLink)',
  );
  assert.equal(driveRequest.parsed.searchParams.get('orderBy'), 'modifiedTime desc');
});

test('sheet_append and sheet_read ask once, then remember the spreadsheet', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      const path = decodeURIComponent(req.parsed.pathname);
      if (req.parsed.pathname === '/drive/v3/files') {
        if (req.parsed.searchParams.get('q')?.includes('Missing Sheet')) {
          return jsonResponse({ files: [] });
        }
        return jsonResponse({
          files: [
            {
              id: 'sheet-1',
              name: 'Tracker',
              mimeType: 'application/vnd.google-apps.spreadsheet',
              modifiedTime: '2026-12-20T15:00:00Z',
            },
          ],
        });
      }
      if (
        req.method === 'POST' &&
        path === '/v4/spreadsheets/sheet-1/values/A1:append'
      ) {
        return jsonResponse({ updates: { updatedRows: 1 } });
      }
      if (
        req.method === 'GET' &&
        path === '/v4/spreadsheets/sheet-1/values/A1:Z20'
      ) {
        return jsonResponse({
          values: [
            ['Item', 'Qty'],
            ['Milk', '2'],
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  const ask = await toolbox.run('sheet_append', { row: ['Milk', '2'] }, context);
  assert.equal(ask.direct, true);
  assert.equal(ask.result, 'Which spreadsheet should I use? Give me its name or ID.');
  assert.ok(requests.every((req) => !req.url.includes('/spreadsheets/')));

  const appended = await toolbox.run(
    'sheet_append',
    { spreadsheet: 'Tracker', row: ['Milk', '2'] },
    context,
  );
  assert.equal(appended.direct, true);
  assert.equal(
    appended.result,
    'Draft row for "Tracker": Milk, 2\n\nIf this is right, say yes to add it.',
  );
  assert.ok(
    requests.every(
      (req) => !(req.method === 'POST' && req.url.includes('/spreadsheets/')),
    ),
  );

  const confirmed = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.equal(confirmed.handled, true);
  assert.equal(confirmed.reply, 'Added a row to "Tracker": Milk, 2');

  const driveRequest = requests.find(
    (req) => req.parsed.pathname === '/drive/v3/files',
  );
  const driveQuery = driveRequest.parsed.searchParams.get('q');
  assert.match(driveQuery, /mimeType = 'application\/vnd\.google-apps\.spreadsheet'/);
  assert.match(driveQuery, /name contains 'Tracker'/);

  const appendRequest = requests.find(
    (req) => req.method === 'POST' && req.url.includes('/spreadsheets/'),
  );
  assert.equal(appendRequest.parsed.hostname, 'sheets.googleapis.com');
  assert.equal(
    decodeURIComponent(appendRequest.parsed.pathname),
    '/v4/spreadsheets/sheet-1/values/A1:append',
  );
  assert.equal(appendRequest.parsed.searchParams.get('valueInputOption'), 'USER_ENTERED');
  assert.equal(appendRequest.parsed.searchParams.get('insertDataOption'), 'INSERT_ROWS');
  assert.deepEqual(JSON.parse(appendRequest.body), {
    values: [['Milk', '2']],
  });

  // No name given: the remembered spreadsheet is used and Drive is not searched.
  const driveCount = requests.filter(
    (req) => req.parsed.pathname === '/drive/v3/files',
  ).length;
  const read = await toolbox.run('sheet_read', {}, context);
  assert.equal(
    read.result,
    ['Sheet: Tracker', '1. Item | Qty', '2. Milk | 2'].join('\n'),
  );
  assert.equal(
    requests.filter((req) => req.parsed.pathname === '/drive/v3/files').length,
    driveCount,
  );

  const readRequest = requests.find(
    (req) => req.method === 'GET' && req.url.includes('/spreadsheets/'),
  );
  assert.equal(
    decodeURIComponent(readRequest.parsed.pathname),
    '/v4/spreadsheets/sheet-1/values/A1:Z20',
  );
  assert.equal(readRequest.parsed.searchParams.get('majorDimension'), 'ROWS');

  // A named spreadsheet that is not found asks for the name again.
  const missing = await toolbox.run(
    'sheet_read',
    { spreadsheet: 'Missing Sheet' },
    { userId: 'U2' },
  );
  assert.equal(missing.direct, true);
  assert.match(missing.result, /could not find a spreadsheet named "Missing Sheet"/);
});

test('a Google API error becomes a plain direct answer', async () => {
  const { toolbox } = createGoogleToolbox({
    handler: () => new Response('denied', { status: 500 }),
  });

  const outcome = await toolbox.run('mail_unread', {}, { userId: 'U1' });
  assert.equal(outcome.direct, true);
  assert.equal(
    outcome.result,
    'Google returned an error (HTTP 500): denied. I could not do that right now.',
  );
});

test('Gemini sends a yes to the saved draft without calling the model again', async () => {
  const { fetchImpl, requests } = makeGoogleFetch((req) => {
    if (req.parsed.pathname === '/gmail/v1/users/me/messages/send') {
      return jsonResponse({ id: 'sent-1' });
    }
    return new Response('not found', { status: 404 });
  });
  const google = createGoogleClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    fetchImpl,
  });
  const toolbox = createToolbox({ google, logger: silentLogger });
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    fetchImpl,
    logger: silentLogger,
  });
  const context = { userId: 'U1', conversationKey: 'D1' };

  await toolbox.run(
    'mail_send',
    { to: 'bob@example.com', subject: 'Lunch', body: 'Noon?' },
    context,
  );

  const reply = await service.generateReply({
    text: 'yes',
    userId: 'U1',
    conversationKey: 'D1',
  });

  assert.equal(reply, 'Email sent to bob@example.com.');
  assert.equal(
    requests.filter((req) => req.parsed.hostname === 'generativelanguage.googleapis.com').length,
    0,
  );
  assert.equal(
    requests.filter((req) => req.url.includes('/messages/send')).length,
    1,
  );
});

test('Gemini service exposes handleConfirmation for the bot to call before Dialogflow', async () => {
  const { fetchImpl, requests } = makeGoogleFetch((req) => {
    if (req.parsed.pathname === '/gmail/v1/users/me/messages/send') {
      return jsonResponse({ id: 'sent-1' });
    }
    return new Response('not found', { status: 404 });
  });
  const google = createGoogleClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    fetchImpl,
  });
  const toolbox = createToolbox({ google, logger: silentLogger });
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    fetchImpl,
    logger: silentLogger,
  });

  assert.equal(await service.handleConfirmation({ conversationKey: 'D1', text: 'yes' }), null);

  await toolbox.run(
    'mail_send',
    { to: 'bob@example.com', subject: 'Lunch', body: 'Noon?' },
    { userId: 'U1', conversationKey: 'D1' },
  );

  const reply = await service.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });

  assert.deepEqual(reply, { handled: true, reply: 'Email sent to bob@example.com.' });
  assert.equal(requests.filter((req) => req.url.includes('/messages/send')).length, 1);
});

test('Gemini returns the Google setup line as a direct reply', async () => {
  const toolbox = createToolbox({
    google: createGoogleClient({}),
    logger: silentLogger,
  });
  const geminiRequests = [];
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    logger: silentLogger,
    fetchImpl: async (url, init) => {
      geminiRequests.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: 'mail_unread', args: {} } },
              ],
            },
          },
        ],
      });
    },
  });

  const reply = await service.generateReply({
    text: 'any unread mail?',
    userId: 'U1',
    conversationKey: 'D1',
  });

  assert.equal(reply, GOOGLE_NOT_CONNECTED_REPLY);
  assert.equal(geminiRequests.length, 1);
  assert.equal(
    geminiRequests[0].body.tools[0].functionDeclarations.length,
    9 + 23,
  );
  assert.deepEqual(
    geminiRequests[0].body.tools[0].functionDeclarations.slice(9).map((item) => item.name),
    [
      'mail_unread',
      'mail_search',
      'mail_read',
      'mail_send',
      'mail_delete',
      'cal_today',
      'cal_upcoming',
      'cal_add',
      'drive_search',
      'drive_list_folder',
      'sheet_read',
      'sheet_append',
      'mail_summary',
      'mail_reply',
      'mail_mute_sender',
      'tasks_list',
      'tasks_add',
      'tasks_complete',
      'contacts_lookup',
      'youtube_latest',
      'youtube_summarize',
      'drive_save_note',
      'spending_add',
    ],
  );
  assert.equal(GOOGLE_OAUTH_SCOPES.length, 9);
});

test('mail_search pages through all matches, skips Trash, and shows the real count', async () => {
  const allIds = Array.from({ length: 23 }, (_, i) => `m${i + 1}`);
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        const token = req.parsed.searchParams.get('pageToken');
        const start = token === 'page-3' ? 20 : token === 'page-2' ? 10 : 0;
        const end = token === 'page-3' ? 23 : token === 'page-2' ? 20 : 10;
        return jsonResponse({
          messages: allIds.slice(start, end).map((id) => ({ id })),
          resultSizeEstimate: 23,
          ...(end < 23
            ? { nextPageToken: end === 10 ? 'page-2' : 'page-3' }
            : {}),
        });
      }
      const meta = req.parsed.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
      if (meta) {
        return jsonResponse({
          id: meta[1],
          labelIds: ['INBOX'],
          payload: { headers: mailHeaders('m2') },
          snippet: 'Repayment reminder',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const outcome = await toolbox.run(
    'mail_search',
    { query: 'from:cash@square.com' },
    { userId: 'U1', conversationKey: 'D1' },
  );

  assert.equal(outcome.direct, true);
  assert.match(outcome.result, /^I found 23 emails for "from:cash@square\.com":/);
  const numbered = outcome.result
    .split('\n')
    .filter((line) => /^\d+\. /.test(line));
  assert.equal(numbered.length, 10);
  assert.match(outcome.result, /Showing the first 10 of 23\./);

  const listRequests = requests.filter(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages',
  );
  assert.equal(listRequests.length, 3);
  assert.equal(
    listRequests[0].parsed.searchParams.get('q'),
    'from:cash@square.com -in:trash',
  );
  assert.equal(listRequests[0].parsed.searchParams.get('maxResults'), '100');
  assert.equal(listRequests[1].parsed.searchParams.get('pageToken'), 'page-2');
  assert.equal(listRequests[2].parsed.searchParams.get('pageToken'), 'page-3');
});

test('mail_delete all pages all matches, waits for yes, and confirms each Trash move', async () => {
  const ids = Array.from({ length: 28 }, (_, i) => `c${i + 1}`);
  const trashed = new Set();
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        const page = req.parsed.searchParams.get('pageToken');
        const start = page === 'p2' ? 20 : 0;
        const end = page === 'p2' ? 28 : 20;
        return jsonResponse({
          messages: ids.slice(start, end).map((id) => ({ id })),
          ...(end < 28 ? { nextPageToken: 'p2' } : {}),
        });
      }
      const trash = req.parsed.pathname.match(
        /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/trash$/,
      );
      if (trash) {
        trashed.add(trash[1]);
        return jsonResponse({ id: trash[1], labelIds: ['TRASH'] });
      }
      const meta = req.parsed.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
      if (meta) {
        return jsonResponse({
          id: meta[1],
          labelIds: ['INBOX'],
          payload: { headers: mailHeaders('m2') },
          snippet: 'Cash App reminder',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = {
    userId: 'U1',
    conversationKey: 'D1',
    text: 'delete all emails from cash app',
  };

  const draft = await toolbox.run(
    'mail_delete',
    { query: 'from:cash@square.com' },
    context,
  );
  assert.equal(draft.direct, true);
  assert.match(draft.result, /^I found 28 emails for "from:cash@square\.com":/);
  assert.match(draft.result, /Say yes to move all 28 to Trash\./);
  assert.equal(trashed.size, 0);

  const listing = requests.filter(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/messages',
  );
  assert.equal(listing.length, 2);
  assert.equal(
    listing[0].parsed.searchParams.get('q'),
    'from:cash@square.com -in:trash',
  );
  assert.equal(listing[1].parsed.searchParams.get('pageToken'), 'p2');

  const done = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(done, {
    handled: true,
    reply: 'Moved 28 of 28 emails to Trash. You can restore them from Trash.',
  });
  const trashRequests = requests.filter((req) =>
    req.parsed.pathname.endsWith('/trash'),
  );
  assert.equal(trashRequests.length, 28);
  assert.ok(trashRequests.every((req) => req.method === 'POST'));
  assert.equal(trashed.size, 28);
});

test('mail_delete all reports only confirmed moves and counts the failures', async () => {
  const trashAttempts = [];
  const { toolbox } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({
          messages: [{ id: 'ok1' }, { id: 'bad1' }, { id: 'unclear1' }],
        });
      }
      const trash = req.parsed.pathname.match(
        /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/trash$/,
      );
      if (trash) {
        trashAttempts.push(trash[1]);
        if (trash[1] === 'ok1') {
          return jsonResponse({ id: 'ok1', labelIds: ['TRASH'] });
        }
        if (trash[1] === 'bad1') {
          return new Response('server error', { status: 500 });
        }
        return jsonResponse({ id: 'unclear1', labelIds: ['INBOX'] });
      }
      const meta = req.parsed.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
      if (meta) {
        return jsonResponse({
          id: meta[1],
          labelIds: ['INBOX'],
          payload: { headers: mailHeaders('m2') },
          snippet: 'Cash App reminder',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = {
    userId: 'U1',
    conversationKey: 'D1',
    text: 'delete all emails from cash app',
  };

  const draft = await toolbox.run(
    'mail_delete',
    { query: 'from:cash@square.com', all: true },
    context,
  );
  assert.match(draft.result, /^I found 3 emails for "from:cash@square\.com":/);
  assert.equal(trashAttempts.length, 0);

  const done = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(done, {
    handled: true,
    reply:
      'Moved 1 of 3 emails to Trash. 2 failed and are still in the mailbox.',
  });
  assert.deepEqual(trashAttempts.sort(), ['bad1', 'ok1', 'unclear1']);

  // A no drops the draft and moves nothing.
  await toolbox.run(
    'mail_delete',
    { query: 'from:cash@square.com', all: true },
    context,
  );
  const attemptsBefore = trashAttempts.length;
  const no = await toolbox.handleConfirmation({
    conversationKey: 'D1',
    userId: 'U1',
    text: 'no',
  });
  assert.deepEqual(no, { handled: true, reply: 'Okay, I did not delete them.' });
  assert.equal(trashAttempts.length, attemptsBefore);
});

test('mail_delete all says nothing changed when every move fails', async () => {
  const { toolbox } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages') {
        return jsonResponse({ messages: [{ id: 'f1' }, { id: 'f2' }] });
      }
      if (req.parsed.pathname.endsWith('/trash')) {
        return new Response('server error', { status: 500 });
      }
      const meta = req.parsed.pathname.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
      if (meta) {
        return jsonResponse({
          id: meta[1],
          labelIds: ['INBOX'],
          payload: { headers: mailHeaders('m2') },
          snippet: 'Cash App reminder',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const context = {
    userId: 'U1',
    conversationKey: 'D3',
    text: 'delete all emails from cash app',
  };

  await toolbox.run(
    'mail_delete',
    { query: 'from:cash@square.com', all: true },
    context,
  );
  const done = await toolbox.handleConfirmation({
    conversationKey: 'D3',
    userId: 'U1',
    text: 'yes',
  });
  assert.deepEqual(done, {
    handled: true,
    reply:
      'I could not move any of the 2 emails to Trash. 2 failed. Nothing changed.',
  });
});

test('youtube_latest finds any public channel by name and returns the latest watch link', async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/youtube/v3/search') {
        return jsonResponse({
          items: [
            {
              id: { channelId: 'UC-cleetus' },
              snippet: { title: 'Cleetus McFarland' },
            },
          ],
        });
      }
      if (req.parsed.pathname === '/youtube/v3/channels') {
        assert.equal(req.parsed.searchParams.get('id'), 'UC-cleetus');
        return jsonResponse({
          items: [
            {
              id: 'UC-cleetus',
              snippet: { title: 'Cleetus McFarland' },
              contentDetails: { relatedPlaylists: { uploads: 'UU-cleetus' } },
            },
          ],
        });
      }
      if (req.parsed.pathname === '/youtube/v3/playlistItems') {
        assert.equal(req.parsed.searchParams.get('playlistId'), 'UU-cleetus');
        return jsonResponse({
          items: [
            {
              contentDetails: {
                videoId: 'vid123',
                videoPublishedAt: '2026-12-28T15:00:00Z',
              },
              snippet: {
                title: 'Burnout Fun',
                channelTitle: 'Cleetus McFarland',
                publishedAt: '2026-12-28T15:00:00Z',
              },
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const outcome = await toolbox.run(
    'youtube_latest',
    { channel: 'Cleetus McFarland' },
    { userId: 'U1', conversationKey: 'D1', text: 'latest cleetus mcfarland video' },
  );

  assert.equal(outcome.direct, true);
  assert.match(outcome.result, /The latest video on Cleetus McFarland is "Burnout Fun"/);
  assert.match(outcome.result, /https:\/\/www\.youtube\.com\/watch\?v=vid123/);
  assert.doesNotMatch(outcome.result, /your YouTube channel/i);
  const searchRequest = requests.find(
    (req) => req.parsed.pathname === '/youtube/v3/search',
  );
  assert.equal(searchRequest.parsed.searchParams.get('q'), 'Cleetus McFarland');
  assert.equal(searchRequest.parsed.searchParams.get('type'), 'channel');
});

test('youtube_latest reads the channel from the message and reports quota plainly', async () => {
  const missing = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/youtube/v3/search') {
        return jsonResponse({ items: [] });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const notFound = await missing.toolbox.run(
    'youtube_latest',
    {},
    {
      userId: 'U1',
      conversationKey: 'D1',
      text: 'can you tell me the latest cleetus mcfarland video is on youtube',
    },
  );
  assert.equal(notFound.direct, true);
  assert.equal(
    notFound.result,
    'I could not find a public YouTube channel named "cleetus mcfarland".',
  );

  const quota = createGoogleToolbox({
    handler: () =>
      jsonResponse(
        {
          error: {
            code: 403,
            message: 'The request cannot be completed because you have exceeded your quota.',
            status: 'PERMISSION_DENIED',
            errors: [{ reason: 'quotaExceeded', message: 'quota exceeded' }],
          },
        },
        403,
      ),
  });
  const overQuota = await quota.toolbox.run(
    'youtube_latest',
    { channel: 'Cleetus McFarland' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  assert.equal(overQuota.direct, true);
  assert.equal(overQuota.result, YOUTUBE_QUOTA_REPLY);
});

test('Gemini answers a latest-video question from the YouTube tool without a model call', async () => {
  const { fetchImpl, requests } = makeGoogleFetch((req) => {
    if (req.parsed.pathname === '/youtube/v3/search') {
      return jsonResponse({
        items: [
          { id: { channelId: 'UC-cleetus' }, snippet: { title: 'Cleetus McFarland' } },
        ],
      });
    }
    if (req.parsed.pathname === '/youtube/v3/channels') {
      return jsonResponse({
        items: [
          {
            id: 'UC-cleetus',
            snippet: { title: 'Cleetus McFarland' },
            contentDetails: { relatedPlaylists: { uploads: 'UU-cleetus' } },
          },
        ],
      });
    }
    if (req.parsed.pathname === '/youtube/v3/playlistItems') {
      return jsonResponse({
        items: [
          {
            contentDetails: { videoId: 'vid123', videoPublishedAt: '2026-12-28T15:00:00Z' },
            snippet: {
              title: 'Burnout Fun',
              channelTitle: 'Cleetus McFarland',
              publishedAt: '2026-12-28T15:00:00Z',
            },
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  });
  const google = createGoogleClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    fetchImpl,
  });
  const toolbox = createToolbox({ google, logger: silentLogger });
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    fetchImpl,
    logger: silentLogger,
  });

  const reply = await service.generateReply({
    text: 'can you tell me the latest cleetus mcfarland video is on youtube',
    userId: 'U1',
    conversationKey: 'D1',
  });

  assert.match(reply, /The latest video on Cleetus McFarland is "Burnout Fun"/);
  assert.match(reply, /https:\/\/www\.youtube\.com\/watch\?v=vid123/);
  assert.equal(
    requests.filter(
      (req) => req.parsed.hostname === 'generativelanguage.googleapis.com',
    ).length,
    0,
  );
});

test('a short similar channel name uses the channel name from earlier messages', async () => {
  const queries = [];
  const { fetchImpl } = makeGoogleFetch((req) => {
    if (req.parsed.pathname === '/youtube/v3/search') {
      const q = req.parsed.searchParams.get('q');
      queries.push(q);
      if (q !== 'cleetus mcfarland') {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({
        items: [
          { id: { channelId: 'UC-cleetus' }, snippet: { title: 'Cleetus McFarland' } },
        ],
      });
    }
    if (req.parsed.pathname === '/youtube/v3/channels') {
      return jsonResponse({
        items: [
          {
            id: 'UC-cleetus',
            snippet: { title: 'Cleetus McFarland' },
            contentDetails: { relatedPlaylists: { uploads: 'UU-cleetus' } },
          },
        ],
      });
    }
    if (req.parsed.pathname === '/youtube/v3/playlistItems') {
      return jsonResponse({
        items: [
          {
            contentDetails: { videoId: 'vid123', videoPublishedAt: '2026-12-28T15:00:00Z' },
            snippet: {
              title: 'Burnout Fun',
              channelTitle: 'Cleetus McFarland',
              publishedAt: '2026-12-28T15:00:00Z',
            },
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  });
  const google = createGoogleClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-token',
    fetchImpl,
  });
  const toolbox = createToolbox({ google, logger: silentLogger });
  const service = createGeminiService({
    apiKey: 'test-gemini-key',
    toolbox,
    fetchImpl,
    logger: silentLogger,
  });

  const reply = await service.generateReply({
    text: 'can you bring me up the video from cleets channel',
    history: [
      { role: 'user', text: 'can you tell me the latest cleetus mcfarland video is on youtube' },
      { role: 'model', text: 'Earlier reply.' },
    ],
    userId: 'U1',
    conversationKey: 'D1',
  });

  assert.match(reply, /The latest video on Cleetus McFarland is "Burnout Fun"/);
  assert.match(reply, /https:\/\/www\.youtube\.com\/watch\?v=vid123/);
  assert.deepEqual(queries, ['cleetus mcfarland']);

  // A follow-up that only says YouTube and link keeps the fuller channel name
  // from the earlier messages, not the short typo.
  queries.length = 0;
  const followUp = await service.generateReply({
    text: 'you are suppoed to be connected to youtube so you should be able to get link',
    history: [
      { role: 'user', text: 'can you tell me the latest cleetus mcfarland video is on youtube' },
      { role: 'model', text: 'Earlier reply.' },
      { role: 'user', text: 'can you bring me up the video from cleets channel' },
      { role: 'model', text: 'Earlier reply.' },
    ],
    userId: 'U1',
    conversationKey: 'D1',
  });
  assert.match(followUp, /The latest video on Cleetus McFarland is "Burnout Fun"/);
  assert.deepEqual(queries, ['cleetus mcfarland']);
});

test('drive_list_folder lists files with type and links, then filters by name and type', async () => {
  const folderUrl = 'https://drive.google.com/drive/folders/folder-hailey';
  const files = [
    { id: 'f1', name: 'Hailey beach.jpg', mimeType: 'image/jpeg', webViewLink: 'https://drive.google.com/file/d/f1/view' },
    { id: 'f2', name: 'Hailey notes', mimeType: 'application/vnd.google-apps.document', webViewLink: 'https://docs.google.com/document/d/f2/edit' },
    { id: 'f3', name: 'Other.pdf', mimeType: 'application/pdf', webViewLink: 'https://drive.google.com/file/d/f3/view' },
    { id: 'f4', name: 'Hailey video.mp4', mimeType: 'video/mp4', webViewLink: 'https://drive.google.com/file/d/f4/view' },
    { id: 'f5', name: 'Hailey sheet', mimeType: 'application/vnd.google-apps.spreadsheet', webViewLink: 'https://docs.google.com/spreadsheets/d/f5/edit' },
    { id: 'f6', name: 'Hailey drawing.png', mimeType: 'image/png', webViewLink: 'https://drive.google.com/file/d/f6/view' },
  ];
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname !== '/drive/v3/files') {
        return new Response('not found', { status: 404 });
      }
      const q = req.parsed.searchParams.get('q') ?? '';
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return jsonResponse({
          files: [
            { id: 'folder-hailey', name: 'Hailey', mimeType: 'application/vnd.google-apps.folder', webViewLink: folderUrl },
          ],
        });
      }
      if (q.includes("'folder-hailey' in parents")) {
        return jsonResponse({ files });
      }
      return jsonResponse({ files: [] });
    },
  });

  const first = await toolbox.run(
    'drive_list_folder',
    { folder: 'Hailey', limit: 5 },
    { userId: 'U1', conversationKey: 'D1' },
  );
  const lines = first.result.split('\n');
  assert.equal(lines[0], 'Showing 5 of 6 matching files in folder "Hailey".');
  assert.equal(lines.length, 6);
  assert.match(lines[1], /^1\. Hailey beach\.jpg — Image — https:\/\/drive\.google\.com\/file\/d\/f1\/view$/);
  assert.match(lines[2], /Hailey notes — Google Doc — https:\/\/docs\.google\.com\/document\/d\/f2\/edit/);
  assert.match(lines[3], /Other\.pdf — PDF — https:\/\/drive\.google\.com\/file\/d\/f3\/view/);
  assert.equal(first.direct, true);
  const driveRequests = () =>
    requests.filter((req) => req.parsed.pathname === '/drive/v3/files');
  assert.equal(driveRequests().length, 2);
  assert.equal(driveRequests().every((req) => req.method === 'GET'), true);
  assert.match(driveRequests()[0].parsed.searchParams.get('q'), /name = 'Hailey'/);
  assert.equal(driveRequests()[1].parsed.searchParams.get('q'), "'folder-hailey' in parents and trashed = false");
  assert.match(driveRequests()[1].parsed.searchParams.get('fields'), /webViewLink/);

  // "that folder" reuses the last folder, then filters by name and type.
  const filtered = await toolbox.run(
    'drive_list_folder',
    { type: 'image', filter: 'Hailey' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  assert.equal(filtered.result.split('\n')[0], 'Folder "Hailey": 2 files.');
  assert.match(filtered.result, /Hailey beach\.jpg — Image/);
  assert.match(filtered.result, /Hailey drawing\.png — Image/);
  assert.doesNotMatch(filtered.result, /Other\.pdf|Hailey notes|Hailey video/);
  assert.equal(driveRequests().length, 3, 'the remembered folder needs no second folder search');
  assert.equal(driveRequests().every((req) => req.method === 'GET'), true);
});

test('drive_list_folder says plainly when the folder is missing or Drive scope is missing', async () => {
  const missing = createGoogleToolbox({
    handler: (req) =>
      req.parsed.pathname === '/drive/v3/files'
        ? jsonResponse({ files: [] })
        : new Response('not found', { status: 404 }),
  });
  const absent = await missing.toolbox.run(
    'drive_list_folder',
    { folder: 'Hailey' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  assert.equal(absent.result, 'I could not find a Google Drive folder named "Hailey".');
  assert.equal(absent.direct, true);

  const noScope = createGoogleToolbox({
    handler: (req) =>
      req.parsed.pathname === '/drive/v3/files'
        ? jsonResponse(
            {
              error: {
                code: 403,
                message: 'Request had insufficient authentication scopes.',
                status: 'PERMISSION_DENIED',
                errors: [{ reason: 'insufficientPermissions', message: 'Insufficient Permission' }],
              },
            },
            403,
          )
        : new Response('not found', { status: 404 }),
  });
  const blocked = await noScope.toolbox.run(
    'drive_list_folder',
    { folder: 'Hailey' },
    { userId: 'U1', conversationKey: 'D1' },
  );
  assert.equal(blocked.result, DRIVE_SCOPE_REPLY);
  assert.equal(blocked.direct, true);
  assert.match(blocked.result, /https:\/\/slack-bot-luu5\.onrender\.com\/oauth2\/start/);
});

test("mail_send and mail_reply send at once in Mike's Slack DM with no yes step, while others still confirm", async () => {
  const { toolbox, requests } = createGoogleToolbox({
    handler: (req) => {
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/send') {
        return jsonResponse({ id: 'sent-1' });
      }
      if (req.parsed.pathname === '/gmail/v1/users/me/messages/m1') {
        return jsonResponse({
          payload: { headers: mailHeaders('m1') },
          snippet: 'Invoice attached',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const sendRequests = () =>
    requests.filter((req) => req.url.includes('/messages/send'));
  const owner = {
    userId: 'UCPJ17CKW',
    conversationKey: 'D0B2JMUH43B',
    source: 'slack',
    isDm: true,
  };

  const email = await toolbox.run(
    'mail_send',
    { to: 'bob@example.com', subject: 'Lunch', body: 'Want lunch at noon?' },
    owner,
  );
  assert.equal(email.direct, true);
  assert.equal(email.result, 'Email sent to bob@example.com.');
  assert.equal(sendRequests().length, 1);
  assert.equal(
    await toolbox.handleConfirmation({
      conversationKey: owner.conversationKey,
      userId: owner.userId,
      text: 'yes',
    }),
    null,
  );

  const reply = await toolbox.run(
    'mail_reply',
    { id: 'm1', body: 'Thanks, I will take a look.' },
    owner,
  );
  assert.equal(reply.direct, true);
  assert.equal(reply.result, 'Reply sent to alice@example.com.');
  assert.equal(sendRequests().length, 2);

  const other = {
    userId: 'U1',
    conversationKey: 'D-other-mail',
    source: 'slack',
    isDm: true,
  };
  const draft = await toolbox.run(
    'mail_send',
    { to: 'bob@example.com', subject: 'Lunch', body: 'Noon?' },
    other,
  );
  assert.match(draft.result, /Draft email:/);
  assert.match(draft.result, /say yes to send/);
  assert.equal(sendRequests().length, 2);
  const confirmed = await toolbox.handleConfirmation({
    conversationKey: other.conversationKey,
    userId: other.userId,
    text: 'yes',
  });
  assert.equal(confirmed.reply, 'Email sent to bob@example.com.');
  assert.equal(sendRequests().length, 3);
});
