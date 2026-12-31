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
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/tasks',
    'https://www.googleapis.com/auth/contacts.readonly',
    'https://www.googleapis.com/auth/youtube.readonly',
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

test('listContactDirectory follows page tokens and returns every saved contact', async () => {
  const requests = [];
  const client = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    fetchImpl: async (url) => {
      requests.push(url);
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'token', expires_in: 3600 });
      }
      const parsed = new URL(url);
      if (!parsed.searchParams.get('pageToken')) {
        return jsonResponse({
          connections: [
            { names: [{ displayName: 'Jeff' }], phoneNumbers: [{ value: '+16306963304' }] },
          ],
          nextPageToken: 'page-2',
        });
      }
      assert.equal(parsed.searchParams.get('pageToken'), 'page-2');
      return jsonResponse({
        connections: [
          { names: [{ displayName: 'Mom' }], phoneNumbers: [{ value: '+15555550100' }] },
        ],
      });
    },
  });

  const people = await client.listContactDirectory();
  assert.equal(people.length, 2);
  assert.equal(people[0].names[0].displayName, 'Jeff');
  assert.equal(people[1].names[0].displayName, 'Mom');
  const peopleRequests = requests.filter((url) => url.includes('people.googleapis.com'));
  assert.equal(peopleRequests.length, 2);
  assert.match(peopleRequests[0], /phoneNumbers/);
  assert.match(peopleRequests[0], /pageSize=100/);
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

test('Google API errors log the real Google body and explain a 403 plainly', async () => {
  const logs = [];
  const apiClient = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    logger: { error(...parts) { logs.push(parts.join(' ')); } },
    fetchImpl: async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'token', expires_in: 3600 });
      }
      return jsonResponse(
        {
          error: {
            code: 403,
            message: 'Request had insufficient authentication scopes.',
            status: 'PERMISSION_DENIED',
            errors: [{ reason: 'insufficientPermissions', message: 'Insufficient Permission' }],
            details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
          },
        },
        403,
      );
    },
  });

  await assert.rejects(apiClient.getProfile(), (error) => {
    assert.equal(
      error.userMessage,
      'Google returned an error (HTTP 403): the Google sign-in token is missing the needed scope. I could not do that right now.',
    );
    return true;
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Google API call failed/);
  assert.match(logs[0], /gmail\.googleapis\.com\/gmail\/v1\/users\/me\/profile/);
  assert.match(logs[0], /"httpStatus":403/);
  assert.match(logs[0], /insufficient authentication scopes/);
  assert.match(logs[0], /PERMISSION_DENIED/);
  assert.match(logs[0], /ACCESS_TOKEN_SCOPE_INSUFFICIENT/);
  assert.doesNotMatch(logs[0], /"token"|Bearer|secret/);

  const disabledLogs = [];
  const disabledClient = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    logger: { error(...parts) { disabledLogs.push(parts.join(' ')); } },
    fetchImpl: async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'token', expires_in: 3600 });
      }
      return jsonResponse(
        {
          error: {
            code: 403,
            message: 'Google Tasks API has not been used in project 123 before or it is disabled.',
            status: 'PERMISSION_DENIED',
          },
        },
        403,
      );
    },
  });
  await assert.rejects(disabledClient.listTasks(), (error) => {
    assert.match(error.userMessage, /the API is not enabled for the Google project used by this sign-in/);
    return true;
  });
  assert.match(disabledLogs[0], /has not been used in project 123/);
});

test('failed token refresh logs the safe Google error and keeps a plain user message', async () => {
  const logs = [];
  const authClient = createGoogleClient({
    clientId: 'id',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    logger: { error(...parts) { logs.push(parts.join(' ')); } },
    fetchImpl: async () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'Bad Request' }, 400),
  });

  await assert.rejects(authClient.refreshAccessToken(), (error) => {
    assert.match(error.userMessage, /Google sign-in failed/);
    assert.match(error.userMessage, /oauth2\/start/);
    assert.doesNotMatch(error.userMessage, /refresh|secret/);
    return true;
  });
  assert.match(logs[0], /Google token refresh failed/);
  assert.match(logs[0], /invalid_grant/);
  assert.match(logs[0], /"httpStatus":400/);
  assert.doesNotMatch(logs[0], /"refresh"/);
});
