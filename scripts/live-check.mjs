#!/usr/bin/env node
// Live link checks for the GitHub Actions live job.
//
// These checks are read-only or harmless:
//   - Render health endpoint
//   - Phone webhook with "what time is it" (no send, no call, no order)
//   - Slack auth.test
//   - Dialogflow agent read
//   - Google OAuth token refresh
//
// Secrets come from the environment only. Never print a secret or a token.

import { appendFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const DEFAULT_RENDER_URL = 'https://slack-bot-luu5.onrender.com';
const TIMEOUT_MS = 15000;

function env(name) {
  return String(process.env[name] ?? '').trim();
}

function requireEnv(name) {
  const value = env(name);
  if (!value) {
    throw new Error(`Missing secret ${name}.`);
  }
  return value;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function parseServiceAccount() {
  const raw = requireEnv('GOOGLE_SERVICE_ACCOUNT_JSON');
  let credentials;
  try {
    credentials = JSON.parse(raw);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }
  if (typeof credentials?.private_key === 'string') {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
  }
  if (!credentials?.client_email || !credentials?.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.');
  }
  return credentials;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { response, data };
}

async function googleServiceToken(credentials, scope) {
  const email = credentials.client_email;
  const key = String(credentials.private_key ?? '').replace(/\\n/g, '\n');
  const tokenUrl = credentials.token_uri || 'https://oauth2.googleapis.com/token';
  const iat = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: email,
      scope,
      aud: tokenUrl,
      iat,
      exp: iat + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(key).toString('base64url');
  const assertion = `${unsigned}.${signature}`;
  const { response, data } = await fetchJson(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  if (!response.ok) {
    throw new Error(`Google service token request returned HTTP ${response.status}.`);
  }
  if (!data?.access_token) {
    throw new Error('Google service token response had no access token.');
  }
  return data.access_token;
}

async function checkRenderHealth(baseUrl) {
  const { response, data } = await fetchJson(`${baseUrl}/healthz`);
  if (!response.ok) {
    throw new Error(`Render health returned HTTP ${response.status}.`);
  }
  if (data?.status !== 'ok') {
    throw new Error('Render health response did not say status ok.');
  }
  return `HTTP ${response.status}, status ok`;
}

async function checkPhoneWebhook(baseUrl) {
  const token = requireEnv('DIALOGFLOW_WEBHOOK_TOKEN');
  const { response, data } = await fetchJson(`${baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': token,
    },
    body: JSON.stringify({
      session: `live-check-${Date.now()}`,
      originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
      queryResult: {
        queryText: 'what time is it',
        languageCode: 'en',
        intent: { displayName: 'Live Check' },
      },
    }),
  });
  if (!response.ok) {
    throw new Error(`Phone webhook returned HTTP ${response.status}.`);
  }
  const reply = String(data?.fulfillmentText ?? '').trim();
  const telephony =
    data?.fulfillmentMessages?.some(
      (message) => message?.platform === 'TELEPHONY',
    ) === true;
  if (!reply || !telephony) {
    throw new Error('Phone webhook returned no spoken reply.');
  }
  return `HTTP ${response.status}, harmless time reply`;
}

async function checkSlackAuth() {
  const token = requireEnv('SLACK_BOT_TOKEN');
  const { response, data } = await fetchJson('https://slack.com/api/auth.test', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Slack auth.test returned HTTP ${response.status}.`);
  }
  if (data?.ok !== true) {
    throw new Error(`Slack auth.test failed: ${data?.error ?? 'unknown_error'}.`);
  }
  return 'auth.test ok';
}

async function checkDialogflowAgent() {
  const projectId = requireEnv('DIALOGFLOW_PROJECT_ID');
  const credentials = parseServiceAccount();
  const token = await googleServiceToken(
    credentials,
    'https://www.googleapis.com/auth/dialogflow',
  );
  const url =
    `https://dialogflow.googleapis.com/v2/projects/` +
    `${encodeURIComponent(projectId)}/agent`;
  const { response, data } = await fetchJson(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Dialogflow agent returned HTTP ${response.status}.`);
  }
  if (!data?.displayName && !data?.parent) {
    throw new Error('Dialogflow agent response was missing agent details.');
  }
  const name = String(data?.displayName ?? 'agent').trim() || 'agent';
  return `agent "${name}" reachable`;
}

async function checkGoogleTokenRefresh() {
  const clientId = requireEnv('GOOGLE_CLIENT_ID');
  const clientSecret = requireEnv('GOOGLE_CLIENT_SECRET');
  const refreshToken = requireEnv('GOOGLE_REFRESH_TOKEN');
  const { response, data } = await fetchJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!response.ok) {
    throw new Error(`Google token refresh returned HTTP ${response.status}.`);
  }
  if (!data?.access_token) {
    throw new Error('Google token refresh returned no access token.');
  }
  return `HTTP ${response.status}, token refreshed`;
}

function safeError(error) {
  return String(error?.message ?? error ?? 'Check failed.')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

async function main() {
  const baseUrl = (env('RENDER_URL') || DEFAULT_RENDER_URL).replace(/\/+$/, '');
  const checks = [
    ['Render health', () => checkRenderHealth(baseUrl)],
    ['Phone webhook', () => checkPhoneWebhook(baseUrl)],
    ['Slack auth.test', () => checkSlackAuth()],
    ['Dialogflow agent', () => checkDialogflowAgent()],
    ['Google token refresh', () => checkGoogleTokenRefresh()],
  ];
  const results = [];
  for (const [name, task] of checks) {
    try {
      const detail = await task();
      results.push({ name, ok: true, detail });
    } catch (error) {
      results.push({ name, ok: false, detail: safeError(error) });
    }
  }

  const lines = [
    '## Live link checks',
    '',
    `Render URL: ${baseUrl}`,
    '',
    '| Check | Result | Detail |',
    '| --- | --- | --- |',
    ...results.map(
      (item) =>
        `| ${item.name} | ${item.ok ? 'PASS' : 'FAIL'} | ${item.detail.replace(/\|/g, '\\|')} |`,
    ),
    '',
    'No real message, call, or order was sent.',
    '',
  ];
  const summary = lines.join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  console.log(summary);
  if (results.some((item) => !item.ok)) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
