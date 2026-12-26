// Verify batch 2 of 5 in the live Dialogflow agent: count, presence of every
// new intent with its reply, and 3 live detectIntent samples.
// Usage: node --env-file=.env.local tools/df-verify8.mjs
import { createSign } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}');
const projectId = process.env.DIALOGFLOW_PROJECT_ID || 'slack-bot-518722';
const here = dirname(fileURLToPath(import.meta.url));
const partsDir = join(here, 'intents-more8');
const partFiles = (await readdir(partsDir)).filter((f) => /^part-\d+\.json$/.test(f)).sort();
const planned = (
  await Promise.all(partFiles.map(async (f) => JSON.parse(await readFile(join(partsDir, f), 'utf8'))))
).flat();

let cached = '';
let expiry = 0;
async function token() {
  if (cached && Date.now() < expiry - 60000) return cached;
  const iat = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(v).toString('base64url');
  const header = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64(JSON.stringify({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/dialogflow',
    aud: credentials.token_uri || 'https://oauth2.googleapis.com/token',
    iat, exp: iat + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  const assertion = `${unsigned}.${signer.sign(credentials.private_key).toString('base64url')}`;
  const res = await fetch(credentials.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  });
  if (!res.ok) throw new Error('token failed ' + res.status);
  const data = await res.json();
  cached = data.access_token;
  expiry = Date.now() + (data.expires_in || 3600) * 1000;
  return cached;
}

const base = `https://dialogflow.googleapis.com/v2/projects/${projectId}/agent`;
const live = [];
let pageToken = '';
do {
  const url = new URL(base + '/intents');
  url.searchParams.set('pageSize', '100');
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  const res = await fetch(url, { headers: { authorization: `Bearer ${await token()}` } });
  if (!res.ok) throw new Error('list failed ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const data = await res.json();
  live.push(...(data.intents ?? []));
  pageToken = data.nextPageToken ?? '';
} while (pageToken);

const byName = new Map(live.map((i) => [i.displayName, i]));
let missing = 0;
let wrongReply = 0;
let webhookOn = 0;
for (const it of planned) {
  const found = byName.get(it.displayName);
  if (!found) { missing++; if (missing <= 10) console.log('MISSING', it.displayName); continue; }
  const reply = (found.messages ?? []).flatMap((m) => m.text?.text ?? []).join(' ');
  if (reply !== it.answer) { wrongReply++; if (wrongReply <= 5) console.log('REPLY DIFF', it.displayName); }
  if (found.webhookState && found.webhookState !== 'WEBHOOK_STATE_UNSPECIFIED') webhookOn++;
}
console.log('live intents total:', live.length);
console.log('planned:', planned.length, '| found:', planned.length - missing, '| missing:', missing, '| reply mismatch:', wrongReply, '| webhook enabled:', webhookOn);

const samples = [
  'what country is paris in',
  'what is the largest city in california',
  'what language do they speak in brazil'
];
for (const text of samples) {
  const res = await fetch(`${base}/sessions/verify-batch2-${Date.now()}:detectIntent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ queryInput: { text: { text, languageCode: 'en' } } }),
  });
  const data = await res.json();
  if (!res.ok) { console.log('SAMPLE FAILED', text, res.status, JSON.stringify(data).slice(0, 200)); continue; }
  const qr = data.queryResult ?? {};
  console.log(`SAMPLE "${text}" -> intent [${qr.intent?.displayName}] score ${qr.intentDetectionConfidence} -> ${qr.fulfillmentText}`);
}
