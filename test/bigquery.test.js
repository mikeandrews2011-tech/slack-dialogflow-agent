import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import {
  createBigQueryLogger,
  createNoopLogger,
  getGoogleAccessToken,
  runBigQueryQuery,
  toRow,
} from '../src/bigquery.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  client_email: 'slack-bot@slack-bot-518722.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.googleapis.com/token',
};

const silentLogger = { error() {}, warn() {}, log() {} };

function makeFetch({ failUploads = 0, failTokens = 0 } = {}) {
  const calls = { token: 0, upload: [], uploadBodies: [] };
  const fetchImpl = async (url, init = {}) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      calls.token += 1;
      if (calls.token <= failTokens) {
        return new Response('nope', { status: 500 });
      }
      return new Response(
        JSON.stringify({ access_token: 'tok-test', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/upload/bigquery/v2/projects/')) {
      calls.upload.push({ url, init });
      calls.uploadBodies.push(String(init.body));
      if (calls.upload.length <= failUploads) {
        return new Response('free tier said no', { status: 403 });
      }
      return new Response(JSON.stringify({ kind: 'bigquery#job' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  return { calls, fetchImpl };
}

function rowsFromUpload(body) {
  const marker = 'Content-Type: application/octet-stream\r\n\r\n';
  const start = body.indexOf(marker) + marker.length;
  const end = body.lastIndexOf('\r\n--bqlog_');
  return body
    .slice(start, end)
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test('getGoogleAccessToken signs a JWT and returns the access token', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response(
      JSON.stringify({ access_token: 'abc', expires_in: 3600 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const result = await getGoogleAccessToken(credentials, { fetchImpl });
  assert.equal(result.token, 'abc');
  assert.equal(result.expiresInMs, 3600000);
  const body = new URLSearchParams(requests[0].init.body);
  assert.equal(body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = body.get('assertion').split('.');
  assert.equal(
    JSON.parse(Buffer.from(header, 'base64url').toString()).alg,
    'RS256',
  );
  const payload = JSON.parse(Buffer.from(claims, 'base64url').toString());
  assert.equal(payload.iss, credentials.client_email);
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/bigquery');
  assert.ok(signature.length > 0);
});

test('toRow makes a valid row and shortens long text', () => {
  const long = 'x'.repeat(5000);
  const row = toRow({
    kind: 'chat',
    source: 'slack',
    sessionId: 's1',
    userId: 'U1',
    question: long,
    answer: long,
    intent: 'Greeting',
    durationMs: 12.6,
    ok: true,
    meta: { channel: 'D1' },
  });
  assert.equal(row.kind, 'chat');
  assert.equal(row.source, 'slack');
  assert.equal(row.question.length, 2000);
  assert.equal(row.answer.length, 2000);
  assert.equal(row.duration_ms, 13);
  assert.equal(row.ok, true);
  assert.deepEqual(row.meta, { channel: 'D1' });
  assert.ok(!Number.isNaN(Date.parse(row.ts)));

  const bare = toRow({});
  assert.equal(bare.kind, 'error');
  assert.equal(bare.source, null);
  assert.equal(bare.question, null);
  assert.equal(bare.meta, null);
  assert.equal(bare.duration_ms, null);
  assert.equal(bare.ok, true);

  const fromString = toRow({ meta: '{"path":"ai"}' });
  assert.deepEqual(fromString.meta, { path: 'ai' });
  assert.equal(toRow({ meta: {} }).meta, null);
  assert.equal(toRow({ meta: [1, 2] }).meta, null);
});

test('logger buffers rows, flushes on demand, and uploads multipart NDJSON', async () => {
  const { calls, fetchImpl } = makeFetch();
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: silentLogger,
    flushIntervalMs: 60000,
  });

  logger.logEvent({ kind: 'chat', source: 'slack', question: 'hello', answer: 'hi', meta: { channel: 'D1', path: 'ai' } });
  logger.logEvent({ kind: 'call', source: 'phone', question: 'time check', answer: '2:05' });
  assert.equal(logger.pendingCount(), 2);
  assert.equal(calls.upload.length, 0);

  assert.equal(await logger.flush(), true);
  assert.equal(logger.pendingCount(), 0);
  assert.equal(calls.upload.length, 1);
  assert.equal(calls.token, 1);
  const { url, init } = calls.upload[0];
  assert.equal(
    url,
    'https://bigquery.googleapis.com/upload/bigquery/v2/projects/slack-bot-518722/jobs?uploadType=multipart',
  );
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer tok-test');
  assert.match(init.headers['content-type'], /^multipart\/related; boundary=bqlog_/);
  const body = calls.uploadBodies[0];
  assert.match(body, /"destinationTable":\{"projectId":"slack-bot-518722","datasetId":"slack_bot_logs","tableId":"bot_events"\}/);
  assert.match(body, /"sourceFormat":"NEWLINE_DELIMITED_JSON"/);
  assert.match(body, /"writeDisposition":"WRITE_APPEND"/);
  assert.match(body, /"ignoreUnknownValues":true/);
  const rows = rowsFromUpload(body);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.source, row.question, row.answer]),
    [
      ['chat', 'slack', 'hello', 'hi'],
      ['call', 'phone', 'time check', '2:05'],
    ],
  );
  // The load job row carries meta as a JSON object, not a JSON string.
  assert.equal(typeof rows[0].meta, 'object');
  assert.deepEqual(rows[0].meta, { channel: 'D1', path: 'ai' });
  assert.equal(rows[0].meta.path, 'ai');
  assert.equal(rows[1].meta, null);
  await logger.stop();
});

test('logger flushes when the batch reaches 50 rows', async () => {
  const { calls, fetchImpl } = makeFetch();
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: silentLogger,
    flushIntervalMs: 60000,
  });
  for (let i = 0; i < 49; i += 1) {
    logger.logEvent({ kind: 'chat', question: `q${i}`, answer: 'a' });
  }
  assert.equal(calls.upload.length, 0);
  logger.logEvent({ kind: 'chat', question: 'q49', answer: 'a' });
  for (let i = 0; i < 50 && calls.upload.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls.upload.length, 1);
  assert.equal(rowsFromUpload(calls.uploadBodies[0]).length, 50);
  assert.equal(logger.pendingCount(), 0);
  await logger.stop();
});

test('logger flushes on the timer when fewer than 50 rows wait', async () => {
  const { calls, fetchImpl } = makeFetch();
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: silentLogger,
    flushIntervalMs: 20,
  });
  logger.logEvent({ kind: 'voice_web', question: 'hi', answer: 'hello' });
  assert.equal(calls.upload.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(calls.upload.length, 1);
  assert.equal(rowsFromUpload(calls.uploadBodies[0])[0].kind, 'voice_web');
  await logger.stop();
});

test('logger retries a failed flush once and succeeds', async () => {
  const { calls, fetchImpl } = makeFetch({ failUploads: 1 });
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: silentLogger,
    retryDelayMs: 5,
  });
  logger.logEvent({ kind: 'chat', question: 'q', answer: 'a' });
  assert.equal(await logger.flush(), true);
  assert.equal(calls.upload.length, 2);
  assert.equal(calls.token, 1);
  await logger.stop();
});

test('a failed flush drops the batch, logs to console, and never throws', async () => {
  const errors = [];
  const { calls, fetchImpl } = makeFetch({ failUploads: 5 });
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: { error: (...args) => errors.push(args.join(' ')), warn() {} },
    retryDelayMs: 1,
  });
  assert.doesNotThrow(() => {
    logger.logEvent({ kind: 'chat', question: 'q', answer: 'a' });
  });
  assert.equal(await logger.flush(), false);
  assert.equal(calls.upload.length, 2);
  assert.equal(logger.pendingCount(), 0);
  assert.ok(errors.some((line) => line.includes('BigQuery flush failed')));
  await logger.stop();
});

test('logger stop flushes pending rows and noop logger is safe', async () => {
  const { calls, fetchImpl } = makeFetch();
  const logger = createBigQueryLogger({
    credentials,
    fetchImpl,
    logger: silentLogger,
    flushIntervalMs: 60000,
  });
  logger.logEvent({ kind: 'call', question: 'q', answer: 'a' });
  await logger.stop();
  assert.equal(calls.upload.length, 1);

  const noop = createNoopLogger();
  assert.equal(noop.enabled, false);
  noop.logEvent({ kind: 'chat' });
  assert.equal(await noop.flush(), true);
  await noop.stop();
});

test('runBigQueryQuery posts a SELECT to the jobs.query endpoint', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url === credentials.token_uri) {
      return new Response(
        JSON.stringify({ access_token: 'tok-q', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        schema: { fields: [{ name: 'kind' }, { name: 'count' }] },
        rows: [{ f: [{ v: 'chat' }, { v: '3' }] }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const rows = await runBigQueryQuery({
    credentials,
    fetchImpl,
    projectId: 'slack-bot-518722',
    query: 'SELECT kind, COUNT(*) AS count FROM t GROUP BY kind',
  });
  assert.deepEqual(rows, [{ kind: 'chat', count: '3' }]);
  const queryRequest = requests[1];
  assert.equal(
    queryRequest.url,
    'https://bigquery.googleapis.com/bigquery/v2/projects/slack-bot-518722/queries',
  );
  assert.equal(queryRequest.init.headers.authorization, 'Bearer tok-q');
  const body = JSON.parse(queryRequest.init.body);
  assert.equal(body.useLegacySql, false);
  assert.match(body.query, /^SELECT kind/);
});
