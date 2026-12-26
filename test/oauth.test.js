import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { DEFAULT_GOOGLE_REDIRECT_URI, GOOGLE_OAUTH_SCOPES } from '../src/google.js';

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const CLIENT_SECRET = 'client-secret-456';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetch(handler) {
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
    return handler(record);
  };
  return { fetchImpl, requests };
}

async function startOAuthServer({ googleAuth, fetchImpl, logger } = {}) {
  const logs = [];
  const app = createApp({
    signingSecret: 'test-signing-secret',
    dialogflow: { async detectIntent() { return 'ok'; } },
    postMessage: async () => {},
    googleAuth: { fetchImpl, ...googleAuth },
    logger: logger ?? {
      error() {},
      warn() {},
      log(line) {
        logs.push(String(line));
      },
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

  return { baseUrl, close, logs };
}

test('GET /oauth2/start redirects to the Google consent URL', async (t) => {
  const ctx = await startOAuthServer({
    googleAuth: {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/start`, {
    redirect: 'manual',
  });

  assert.equal(response.status, 302);
  const location = response.headers.get('location');
  assert.ok(location);
  const url = new URL(location);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.pathname, '/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), DEFAULT_GOOGLE_REDIRECT_URI);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.deepEqual(url.searchParams.get('scope').split(' '), GOOGLE_OAUTH_SCOPES);
  assert.doesNotMatch(location, new RegExp(CLIENT_SECRET));
});

test('GET /oauth2/start uses GOOGLE_REDIRECT_URI when it is set', async (t) => {
  const ctx = await startOAuthServer({
    googleAuth: {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: 'https://example.test/oauth2/callback',
    },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/start`, {
    redirect: 'manual',
  });
  const url = new URL(response.headers.get('location'));
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://example.test/oauth2/callback',
  );
});

test('GET /oauth2/start explains when GOOGLE_CLIENT_ID is missing', async (t) => {
  const ctx = await startOAuthServer({ googleAuth: {} });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/start`, {
    redirect: 'manual',
  });
  assert.equal(response.status, 500);
  assert.match(await response.text(), /GOOGLE_CLIENT_ID is not set/);
});

test('GET /oauth2/callback exchanges the code and shows the refresh token', async (t) => {
  const { fetchImpl, requests } = makeFetch(() =>
    jsonResponse({
      refresh_token: 'refresh-abc-123',
      access_token: 'access-xyz-999',
      expires_in: 3600,
      token_type: 'Bearer',
      scope:
        'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/tasks ' +
        'https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/youtube.readonly',
    }),
  );
  const ctx = await startOAuthServer({
    googleAuth: {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: 'https://example.test/oauth2/callback',
    },
    fetchImpl,
  });
  t.after(ctx.close);

  const response = await fetch(
    `${ctx.baseUrl}/oauth2/callback?code=auth-code-1`,
  );
  const page = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(page, /refresh-abc-123/);
  assert.match(page, /GOOGLE_REFRESH_TOKEN=refresh-abc-123/);
  assert.match(page, /font-family: monospace/);
  assert.match(page, /Copy this into GOOGLE_REFRESH_TOKEN/);
  assert.match(page, /Refresh token ID \(not secret\): <code>[a-f0-9]{12}<\/code>/);
  assert.match(page, /Scopes Google granted: <code>[^<]*auth\/tasks[^<]*auth\/contacts\.readonly[^<]*auth\/youtube\.readonly[^<]*<\/code>/);
  assert.doesNotMatch(page, /client-secret-456/);
  assert.doesNotMatch(page, /access-xyz-999/);

  assert.ok(ctx.logs.includes('GOOGLE_REFRESH_TOKEN=refresh-abc-123'));
  assert.ok(ctx.logs.some((line) => /Google callback refresh token ID [a-f0-9]{12}; scopes: .*auth\/tasks/.test(line)));
  assert.ok(ctx.logs.every((line) => !line.includes(CLIENT_SECRET)));
  assert.ok(ctx.logs.every((line) => !line.includes('access-xyz-999')));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
  const body = new URLSearchParams(requests[0].body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'auth-code-1');
  assert.equal(body.get('client_id'), CLIENT_ID);
  assert.equal(body.get('client_secret'), CLIENT_SECRET);
  assert.equal(
    body.get('redirect_uri'),
    'https://example.test/oauth2/callback',
  );
});

test('GET /oauth2/callback handles a missing refresh token and errors', async (t) => {
  const tokenFetch = makeFetch(() =>
    jsonResponse({ access_token: 'only-access', expires_in: 3600 }),
  );
  const ctx = await startOAuthServer({
    googleAuth: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    fetchImpl: tokenFetch.fetchImpl,
  });
  t.after(ctx.close);

  const noRefresh = await fetch(`${ctx.baseUrl}/oauth2/callback?code=c1`);
  assert.equal(noRefresh.status, 200);
  assert.match(await noRefresh.text(), /did not return a refresh token/);
  assert.ok(
    ctx.logs.every((line) => !line.startsWith('GOOGLE_REFRESH_TOKEN=')),
  );

  const denied = await fetch(
    `${ctx.baseUrl}/oauth2/callback?error=access_denied`,
  );
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /access_denied/);

  const missingCode = await fetch(`${ctx.baseUrl}/oauth2/callback`);
  assert.equal(missingCode.status, 400);
  assert.match(await missingCode.text(), /Missing code/);

  assert.equal(tokenFetch.requests.length, 1);
});

test('GET /oauth2/status reports when GOOGLE_REFRESH_TOKEN is not set', async (t) => {
  const ctx = await startOAuthServer({
    googleAuth: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/status`);
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.match(text, /GOOGLE_REFRESH_TOKEN: not set/);
  assert.match(text, /https:\/\/slack-bot-luu5\.onrender\.com\/oauth2\/start/);
});

test('GET /oauth2/status refreshes the token and checks the Gmail profile', async (t) => {
  const { fetchImpl, requests } = makeFetch((req) => {
    if (req.parsed.origin === 'https://oauth2.googleapis.com' && req.parsed.pathname === '/token') {
      return jsonResponse({ access_token: 'access-1', expires_in: 3600 });
    }
    if (req.parsed.origin === 'https://oauth2.googleapis.com' && req.parsed.pathname === '/tokeninfo') {
      return jsonResponse({
        scope:
          'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/tasks ' +
          'https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/youtube.readonly',
      });
    }
    if (req.parsed.pathname === '/gmail/v1/users/me/profile') {
      return jsonResponse({ emailAddress: 'mikeandrews2011@gmail.com' });
    }
    return new Response('not found', { status: 404 });
  });
  const ctx = await startOAuthServer({
    googleAuth: {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: 'refresh-secret-value',
    },
    fetchImpl,
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/status`);
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.match(text, /GOOGLE_REFRESH_TOKEN: set/);
  assert.match(text, /Token refresh: ok/);
  assert.match(text, /mikeandrews2011@gmail\.com/);
  assert.match(text, /Token scopes: tasks yes, contacts yes, youtube yes/);
  assert.match(text, /Token scope string: .*auth\/tasks .*auth\/contacts\.readonly .*auth\/youtube\.readonly/);
  assert.match(text, /Refresh token ID \(not secret\): [a-f0-9]{12}/);
  assert.match(text, /Server process started: \d{4}-/);
  assert.doesNotMatch(text, /refresh-secret-value/);
  assert.doesNotMatch(text, /access-1/);

  const profileRequest = requests.find(
    (req) => req.parsed.pathname === '/gmail/v1/users/me/profile',
  );
  assert.equal(profileRequest.headers.Authorization, 'Bearer access-1');
  const tokenBody = new URLSearchParams(requests[0].body);
  assert.equal(tokenBody.get('grant_type'), 'refresh_token');
  assert.equal(tokenBody.get('refresh_token'), 'refresh-secret-value');
});

test('GET /oauth2/status reports a failed token refresh without secrets', async (t) => {
  const { fetchImpl } = makeFetch(
    () => new Response('invalid_grant', { status: 400 }),
  );
  const ctx = await startOAuthServer({
    googleAuth: {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: 'refresh-secret-value',
    },
    fetchImpl,
  });
  t.after(ctx.close);

  const response = await fetch(`${ctx.baseUrl}/oauth2/status`);
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.match(text, /GOOGLE_REFRESH_TOKEN: set/);
  assert.match(text, /Token refresh: failed/);
  assert.match(text, /HTTP 400/);
  assert.match(text, /invalid_grant/);
  assert.doesNotMatch(text, /refresh-secret-value/);
  assert.doesNotMatch(text, /client-secret-456/);
});
