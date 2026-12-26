import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import {
  buildSystemCheckReport,
  createSystemCheckScheduler,
  isSystemCheckRequest,
  runSystemCheck,
  SYSTEM_CHECK_FAILED_REPLY,
} from '../src/system-check.js';

const SIGNING_SECRET = 'test-signing-secret';
const silentLogger = { error() {}, warn() {}, log() {} };

test('isSystemCheckRequest matches the Slack system check commands', () => {
  for (const text of [
    'system check',
    'System Check',
    'system check please',
    'check bot health',
    'status check',
    '  status check  ',
  ]) {
    assert.equal(isSystemCheckRequest(text), true, text);
  }
  for (const text of ['hello', 'check my email', 'system', 'what is the status check', '']) {
    assert.equal(isSystemCheckRequest(text), false, text);
  }
});

test('buildSystemCheckReport builds counts, failures, slow rows, questions and averages', () => {
  const rows = [
    { kind: 'call', ok: 'false', error: 'Upstream  timeout', duration_ms: '500', question: 'phone: hi' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '4500', question: 'What is the capital of France?' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '950', question: '  hello ' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '1000', question: 'HELLO' },
    { kind: 'voice_web', ok: 'true', error: '', duration_ms: 'abc', question: 'hello' },
    { kind: 'error', ok: 'false', error: null, duration_ms: null, question: null },
    { kind: 'project_request', ok: 'true', error: null, duration_ms: null, question: 'start a project x' },
    { kind: 'webhook', ok: 'true', error: null, duration_ms: '100', question: 'speak this text: hi' },
    { kind: 'email_action', ok: 'true', error: null, duration_ms: null, question: 'mail' },
    { kind: 'voice_clip', ok: 'true', error: null, duration_ms: '200', question: 'hello' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '950', question: 'Hello' },
  ];
  const report = buildSystemCheckReport(rows);
  assert.match(report, /^System check, last 24 hours\./);
  assert.match(report, /Total events: 11/);
  assert.match(
    report,
    /By kind: chat 4, call 1, voice_web 1, voice_clip 1, email_action 1, webhook 1, project_request 1, error 1/,
  );
  assert.match(report, /Failures: 2\. Newest error: "Upstream timeout"/);
  assert.match(
    report,
    /Slow replies over 4000 ms: 1\. Newest: "What is the capital of France\?" took 4500 ms\./,
  );
  assert.match(report, /Top questions: "hello" 5 times/);
  assert.match(report, /Average duration by kind: chat 1850 ms, call 500 ms, voice_clip 200 ms, webhook 100 ms\./);
  assert.equal(report.includes('|'), false);
  assert.equal(report.includes('\t'), false);
});

test('buildSystemCheckReport handles empty rows, no failures, no slow rows and no repeats', () => {
  assert.equal(
    buildSystemCheckReport([]),
    'System check, last 24 hours.\nThere is no activity yet.',
  );
  const report = buildSystemCheckReport([
    { kind: 'chat', ok: 'true', error: null, duration_ms: '800', question: 'alpha' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '900', question: 'beta' },
  ]);
  assert.match(report, /Failures: none\./);
  assert.match(report, /Slow replies over 4000 ms: none\./);
  assert.match(report, /Top questions: no repeats\./);
  assert.match(report, /Average duration by kind: chat 850 ms\./);
});

function makeBigQueryFetch(queryRows, { fail = false, delayMs = 0 } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentials = {
    client_email: 'slack-bot@slack-bot-518722.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth2.googleapis.com/token',
  };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    if (url === credentials.token_uri) {
      return new Response(
        JSON.stringify({ access_token: 'tok-s', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    calls.push({ url, init });
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (fail) {
      return new Response('nope', { status: 500 });
    }
    const fields = ['kind', 'ok', 'error', 'duration_ms', 'question', 'ts'];
    return new Response(
      JSON.stringify({
        schema: { fields: fields.map((name) => ({ name })) },
        rows: queryRows.map((row) => ({ f: fields.map((name) => ({ v: row[name] ?? null })) })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { credentials, calls, fetchImpl };
}

test('runSystemCheck queries the last 24 hours and returns a plain report', async () => {
  const { credentials, calls, fetchImpl } = makeBigQueryFetch([
    { kind: 'chat', ok: 'true', error: null, duration_ms: '600', question: 'hello', ts: '2026-12-26T14:00:00Z' },
    { kind: 'chat', ok: 'true', error: null, duration_ms: '700', question: 'hello', ts: '2026-12-26T13:00:00Z' },
  ]);
  const result = await runSystemCheck({ credentials, fetchImpl, logger: silentLogger });
  assert.equal(result.ok, true);
  assert.match(result.report, /Total events: 2/);
  assert.match(result.report, /By kind: chat 2/);
  assert.match(result.report, /"hello" 2 times/);
  const body = JSON.parse(calls[0].init.body);
  assert.match(body.query, /FROM `slack-bot-518722\.slack_bot_logs\.bot_events`/);
  assert.match(body.query, /INTERVAL 24 HOUR/);
  assert.match(body.query, /ORDER BY ts DESC/);
  assert.equal(body.maxResults, 5000);

  const emptyFetch = makeBigQueryFetch([]);
  const empty = await runSystemCheck({ credentials: emptyFetch.credentials, fetchImpl: emptyFetch.fetchImpl, logger: silentLogger });
  assert.equal(empty.ok, true);
  assert.match(empty.report, /There is no activity yet\./);
});

test('runSystemCheck says the check could not run on failure or timeout', async () => {
  const broken = makeBigQueryFetch([], { fail: true });
  const failed = await runSystemCheck({
    credentials: broken.credentials,
    fetchImpl: broken.fetchImpl,
    logger: silentLogger,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.report, SYSTEM_CHECK_FAILED_REPLY);
  assert.match(failed.error, /500/);

  const slow = makeBigQueryFetch([], { delayMs: 200 });
  const started = Date.now();
  const timed = await runSystemCheck({
    credentials: slow.credentials,
    fetchImpl: slow.fetchImpl,
    logger: silentLogger,
    timeoutMs: 20,
  });
  assert.ok(Date.now() - started < 180);
  assert.equal(timed.ok, false);
  assert.equal(timed.report, SYSTEM_CHECK_FAILED_REPLY);
});

async function startTestServer({ ai, systemCheck } = {}) {
  const events = [];
  const calls = { ai: [], postMessage: [], systemCheck: [] };
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Agent reply.'; } },
    ai: ai
      ? {
          async generateReply(input) {
            calls.ai.push(input);
            return ai(input);
          },
        }
      : undefined,
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    systemCheck: systemCheck
      ? async (text) => {
          calls.systemCheck.push(text);
          return systemCheck(text);
        }
      : undefined,
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { app, events, calls, baseUrl, close };
}

async function sendSlack(baseUrl, text) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-sc-${Math.random().toString(36).slice(2)}`,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'UCPJ17CKW',
      text,
      ts: '1700000000.000100',
    },
  });
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature,
    },
    body: rawBody,
  });
}

test('Slack "system check" answers from BigQuery and skips AI and Dialogflow', async (t) => {
  const report = 'System check, last 24 hours.\nTotal events: 3';
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    systemCheck: async () => ({ ok: true, report }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'system check please');
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.systemCheck, ['system check please']);
  assert.equal(ctx.calls.ai.length, 0);
  assert.deepEqual(ctx.calls.postMessage, [
    { channel: 'D1', text: report, threadTs: undefined },
  ]);
  const row = ctx.events[0];
  assert.equal(row.kind, 'system_check');
  assert.equal(row.source, 'slack');
  assert.equal(row.userId, 'UCPJ17CKW');
  assert.equal(row.question, 'system check please');
  assert.equal(row.answer, report);
  assert.equal(row.ok, true);
  assert.equal(row.meta.path, 'system_check');
});

test('Slack "system check" failure says it could not run and logs the error', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    systemCheck: async () => ({ ok: false, report: SYSTEM_CHECK_FAILED_REPLY, error: 'BigQuery down' }),
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'status check');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(ctx.calls.postMessage[0].text, SYSTEM_CHECK_FAILED_REPLY);
  assert.equal(ctx.events[0].kind, 'system_check');
  assert.equal(ctx.events[0].ok, false);
  assert.equal(ctx.events[0].error, 'BigQuery down');
  assert.equal(ctx.events[0].meta.path, 'system_check');

  const missing = await startTestServer({ ai: async () => 'AI should not answer.' });
  t.after(missing.close);
  await sendSlack(missing.baseUrl, 'check bot health');
  await missing.app.locals.waitForIdle();
  assert.equal(missing.calls.ai.length, 0);
  assert.equal(missing.calls.postMessage[0].text, SYSTEM_CHECK_FAILED_REPLY);
  assert.equal(missing.events[0].ok, false);
});

function chicagoDate(hour, minute, day = 26) {
  // December in Chicago is UTC-6.
  return new Date(Date.UTC(2026, 11, day, hour + 6, minute, 0));
}

test('daily system check runs once per day and only between 8:00 and 8:15 Chicago', async () => {
  const calls = { check: 0, send: [], record: [], hasRun: 0 };
  let current = chicagoDate(7, 55);
  let alreadyRan = false;
  const scheduler = createSystemCheckScheduler({
    now: () => current,
    hasRunToday: async () => {
      calls.hasRun += 1;
      return alreadyRan;
    },
    runCheck: async () => {
      calls.check += 1;
      return { ok: true, report: 'System check, last 24 hours.\nTotal events: 1' };
    },
    send: async (text) => {
      calls.send.push(text);
    },
    record: (event) => calls.record.push(event),
    logger: silentLogger,
  });

  // Outside the window: no BigQuery call and no send.
  for (const [hour, minute] of [[7, 59], [8, 15], [9, 0], [13, 30], [20, 0]]) {
    current = chicagoDate(hour, minute);
    await scheduler.tick();
  }
  assert.equal(calls.hasRun, 0);
  assert.equal(calls.check, 0);
  assert.equal(calls.send.length, 0);

  // First tick inside the window sends once and logs one scheduler row.
  current = chicagoDate(8, 5);
  await scheduler.tick();
  assert.equal(calls.check, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0], 'System check, last 24 hours.\nTotal events: 1');
  assert.equal(calls.record.length, 1);
  assert.equal(calls.record[0].kind, 'system_check');
  assert.equal(calls.record[0].source, 'scheduler');
  assert.equal(calls.record[0].meta.path, 'system_check');

  // The next tick in the same window does not send again.
  current = chicagoDate(8, 10);
  await scheduler.tick();
  assert.equal(calls.check, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.hasRun, 1);

  // New day: the window runs again.
  current = chicagoDate(8, 2, 27);
  await scheduler.tick();
  assert.equal(calls.check, 2);
  assert.equal(calls.send.length, 2);
  assert.equal(calls.record.length, 2);

  // A scheduler row already in BigQuery for today stops the send.
  alreadyRan = true;
  current = chicagoDate(8, 3, 28);
  await scheduler.tick();
  assert.equal(calls.check, 2);
  assert.equal(calls.send.length, 2);
  assert.equal(calls.hasRun, 3);
});

test('daily system check failures never throw and do not send', async () => {
  const sends = [];
  const records = [];
  const current = chicagoDate(8, 4);
  const base = {
    now: () => current,
    send: async (text) => sends.push(text),
    record: (event) => records.push(event),
    logger: silentLogger,
  };

  const lookupFails = createSystemCheckScheduler({
    ...base,
    hasRunToday: async () => {
      throw new Error('BigQuery down');
    },
    runCheck: async () => ({ ok: true, report: 'report' }),
  });
  await lookupFails.tick();
  assert.equal(sends.length, 0);

  const checkFails = createSystemCheckScheduler({
    ...base,
    hasRunToday: async () => false,
    runCheck: async () => ({ ok: false, report: SYSTEM_CHECK_FAILED_REPLY, error: 'timeout' }),
  });
  await checkFails.tick();
  assert.equal(sends.length, 0);
  assert.equal(records.length, 0);

  const checkThrows = createSystemCheckScheduler({
    ...base,
    hasRunToday: async () => false,
    runCheck: async () => {
      throw new Error('boom');
    },
  });
  await checkThrows.tick();
  assert.equal(sends.length, 0);

  // A failed send is not marked as sent, so a later tick can retry.
  let attempts = 0;
  let failSend = true;
  const retry = createSystemCheckScheduler({
    ...base,
    hasRunToday: async () => false,
    runCheck: async () => ({ ok: true, report: 'report' }),
    send: async (text) => {
      attempts += 1;
      if (failSend) {
        throw new Error('Slack down');
      }
      sends.push(text);
    },
  });
  await retry.tick();
  assert.equal(attempts, 1);
  assert.equal(sends.length, 0);
  assert.equal(records.length, 0);
  failSend = false;
  await retry.tick();
  assert.equal(attempts, 2);
  assert.equal(sends.length, 1);
  assert.equal(records.length, 1);
});
