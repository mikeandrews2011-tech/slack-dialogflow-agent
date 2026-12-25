import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildGoogleAuthUrl,
  createGoogleClient,
  DEFAULT_GOOGLE_REDIRECT_URI,
  exchangeCodeForTokens,
  GOOGLE_NOT_CONNECTED_REPLY,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_OAUTH_START_URL,
} from '../src/google.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('buildGoogleAuthUrl includes the scopes and offline consent flags', () => {
  const url = new URL(buildGoogleAuthUrl({ clientId: 'client-123' }));

  assert.equal(
    `${url.origin}${url.pathname}`,
    'https://accounts.google.com/o/oauth2/v2/auth',
  );
  assert.equal(url.searchParams.get('client_id'), 'client-123');
  assert.equal(url.searchParams.get('redirect_uri'), DEFAULT_GOOGLE_REDIRECT_URI);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.deepEqual(url.searchParams.get('scope').split(' '), GOOGLE_OAUTH_SCOPES);
  assert.deepEqual(url.searchParams.get('scope').split(' '), [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/spreadsheets',
  ]);

  const custom = new URL(
    buildGoogleAuthUrl({
      clientId: 'client-123',
      redirectUri: 'https://example.test/oauth2/callback',
    }),
  );
  assert.equal(
    custom.searchParams.get('redirect_uri'),
    'https://example.test/oauth2/callback',
  );
  assert.throws(() => buildGoogleAuthUrl({ clientId: '' }), /client ID/);
});

test('exchangeCodeForTokens posts the code and returns the token response', async () => {
  const requests = [];
  const tokens = await exchangeCodeForTokens({
    code: 'auth-code-1',
    clientId: 'client-123',
    clientSecret: 'client-secret',
    redirectUri: 'https://example.test/oauth2/callback',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ refresh_token: 'refresh-abc', access_token: 'a' });
    },
  });

  assert.equal(tokens.refresh_token, 'refresh-abc');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(requests[0].init.method, 'POST');
  const body = new URLSearchParams(requests[0].init.body);
  assert.equal(body.get('code'), 'auth-code-1');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(body.get('client_secret'), 'client-secret');
  assert.equal(body.get('redirect_uri'), 'https://example.test/oauth2/callback');
  assert.equal(body.get('grant_type'), 'authorization_code');

  await assert.rejects(
    exchangeCodeForTokens({
      code: 'bad',
      clientId: 'client-123',
      clientSecret: 'client-secret',
      fetchImpl: async () => new Response('no', { status: 400 }),
    }),
    /token exchange returned HTTP 400/,
  );
});

test('refreshAccessToken caches the token and refreshes near expiry', async () => {
  let nowMs = 1_000_000;
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({ access_token: 'access-1', expires_in: 3600 });
  };

  const client = createGoogleClient({
    clientId: 'client-123',
    clientSecret: 'client-secret',
    refreshToken: 'refresh-1',
    fetchImpl,
    now: () => nowMs,
  });

  assert.equal(client.configured, true);
  assert.equal(await client.refreshAccessToken(), 'access-1');
  nowMs += 1000;
  assert.equal(await client.refreshAccessToken(), 'access-1');
  assert.equal(requests.length, 1);

  assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(requests[0].init.method, 'POST');
  assert.doesNotMatch(requests[0].url, /client-secret|refresh-1/);
  const body = new URLSearchParams(requests[0].init.body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'refresh-1');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(body.get('client_secret'), 'client-secret');

  // 3600 seconds minus the 60 second safety window is the cache limit.
  nowMs = 1_000_000 + 3600 * 1000;
  assert.equal(await client.refreshAccessToken(), 'access-1');
  assert.equal(requests.length, 2);
});

test('missing Google credentials give the setup line and do not call fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({});
  };

  for (const config of [
    {},
    { clientId: 'id', clientSecret: 'secret' },
    { clientId: 'id', refreshToken: 'refresh' },
    { clientSecret: 'secret', refreshToken: 'refresh' },
  ]) {
    const client = createGoogleClient({ ...config, fetchImpl });
    assert.equal(client.configured, false);
    await assert.rejects(client.refreshAccessToken(), (error) => {
      assert.equal(error.userMessage, GOOGLE_NOT_CONNECTED_REPLY);
      return true;
    });
    await assert.rejects(client.getProfile(), (error) => {
      assert.match(error.userMessage, /oauth2\/start/);
      return true;
    });
  }

  assert.equal(calls, 0);
  assert.match(GOOGLE_NOT_CONNECTED_REPLY, new RegExp(GOOGLE_OAUTH_START_URL.replace(/\//g, '\\/')));
});

test('Google API errors and failed token refresh carry plain user messages', async () => {
  const apiClient = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    fetchImpl: async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'token', expires_in: 3600 });
      }
      return new Response('denied', { status: 403 });
    },
  });

  await assert.rejects(apiClient.getProfile(), (error) => {
    assert.equal(
      error.userMessage,
      'Google returned an error (HTTP 403). I could not do that right now.',
    );
    return true;
  });

  const authClient = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    fetchImpl: async () => new Response('invalid_grant', { status: 400 }),
  });

  await assert.rejects(authClient.refreshAccessToken(), (error) => {
    assert.match(error.userMessage, /Google sign-in failed/);
    assert.match(error.userMessage, /oauth2\/start/);
    assert.doesNotMatch(error.userMessage, /refresh|secret/);
    return true;
  });
});
