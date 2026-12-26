// Add tools/intents-more8.json to the live Dialogflow ES agent through the API.
// Usage: node --env-file=.env.local tools/df-add8.mjs [--dry] [--only=Name1,Name2]
// Keeps existing intents untouched, skips names or phrases already live,
// does not enable webhooks, and checks the live count before and after.
import { createSign } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}');
const projectId = process.env.DIALOGFLOW_PROJECT_ID || 'slack-bot-518722';
if (!credentials.client_email || !credentials.private_key) {
  console.error('GOOGLE_SERVICE_ACCOUNT_JSON is not set.');
  process.exit(1);
}

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',')) : null;
const limitArg = args.find((a) => a.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : 0;

const here = dirname(fileURLToPath(import.meta.url));
const partsDir = join(here, 'intents-more8');
const partFiles = (await readdir(partsDir)).filter((f) => /^part-\d+\.json$/.test(f)).sort();
const planned = (
  await Promise.all(partFiles.map(async (f) => JSON.parse(await readFile(join(partsDir, f), 'utf8'))))
).flat();

let cachedToken = '';
let tokenExpiry = 0;
async function accessToken() {
  if (cachedToken && Date.now() < tokenExpiry - 60000) return cachedToken;
  const iat = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(v).toString('base64url');
  const header = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64(
    JSON.stringify({
      iss: credentials.client_email,
      scope: 'https://www.googleapis.com/auth/dialogflow',
      aud: credentials.token_uri || 'https://oauth2.googleapis.com/token',
      iat,
      exp: iat + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  const assertion = `${unsigned}.${signer.sign(credentials.private_key).toString('base64url')}`;
  const res = await fetch(credentials.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  });
  if (!res.ok) throw new Error('token failed ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedToken;
}

async function api(url, options = {}, attempt = 0) {
  const token = await accessToken();
  const res = await fetch(url, {
    ...options,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(options.headers || {}) },
  });
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 12) {
      const wait = res.status === 429 ? 5000 * (attempt + 1) : 1500 * (attempt + 1);
      await new Promise((r) => setTimeout(r, wait + Math.random() * 500));
      return api(url, options, attempt + 1);
    }
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!res.ok) {
    const err = new Error(`${options.method || 'GET'} ${url} -> ${res.status} ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

const base = `https://dialogflow.googleapis.com/v2/projects/${projectId}/agent/intents`;

async function listLive() {
  const all = [];
  let pageToken = '';
  do {
    const url = new URL(base);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const data = await api(url);
    all.push(...(data.intents ?? []));
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);
  return all;
}

function phraseOf(p) {
  return (p.parts ?? []).map((x) => x.text ?? '').join('').trim().toLowerCase();
}

function toBody(it) {
  return {
    displayName: it.displayName,
    trainingPhrases: it.trainingPhrases.map((text) => ({ parts: [{ text }], type: 'EXAMPLE' })),
    messages: [{ text: { text: [it.answer] } }],
    webhookState: 'WEBHOOK_STATE_UNSPECIFIED',
  };
}

const before = await listLive();
console.log('live intents before:', before.length);

const liveNames = new Set(before.map((i) => i.displayName.toLowerCase()));
const livePhrases = new Set();
for (const i of before) for (const p of i.trainingPhrases ?? []) livePhrases.add(phraseOf(p));

const queue = [];
const skipped = [];
for (const it of planned) {
  if (only && !only.has(it.displayName)) continue;
  if (liveNames.has(it.displayName.toLowerCase())) {
    skipped.push(`${it.displayName} (name already live)`);
    continue;
  }
  const clash = it.trainingPhrases.find((p) => livePhrases.has(p.toLowerCase()));
  if (clash) {
    skipped.push(`${it.displayName} (phrase already live: "${clash}")`);
    continue;
  }
  queue.push(it);
}
console.log('planned:', planned.length, '| to create:', queue.length, '| skipped:', skipped.length);
if (skipped.length > 0) for (const s of skipped.slice(0, 30)) console.log('  skip:', s);
if (dry) {
  console.log('dry run only, nothing created');
  process.exit(0);
}

const toCreate = limit > 0 ? queue.slice(0, limit) : queue;
const created = [];
const failed = [];
let next = 0;
const CONCURRENCY = 2;

async function worker() {
  while (next < toCreate.length) {
    const it = toCreate[next++];
    await new Promise((r) => setTimeout(r, 150));
    try {
      const res = await api(base, { method: 'POST', body: JSON.stringify(toBody(it)) });
      created.push({ name: res.name, displayName: res.displayName });
      if (created.length % 25 === 0) console.log(`  created ${created.length}/${toCreate.length}`);
    } catch (e) {
      failed.push({ displayName: it.displayName, error: e.message });
      console.error(`  FAILED ${it.displayName}: ${e.message}`);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const after = await listLive();
console.log('created:', created.length, '| failed:', failed.length);
console.log('live intents after:', after.length, '| increase:', after.length - before.length);
if (failed.length > 0) {
  console.log('failures:', JSON.stringify(failed.slice(0, 10), null, 2));
  process.exitCode = 1;
}
