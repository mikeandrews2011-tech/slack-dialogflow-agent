// Apply the intent audit to the live Dialogflow ES agent:
// 1. PATCH the weak short answers with longer ones (same meaning).
// 2. DELETE the low-value duplicate intents listed in intents-audit.mjs.
// 3. Add the new intents from tools/intents-refill/part-*.json into the freed slots.
// Never goes above the 2,000 intent cap and never touches core intents.
// Usage: node --env-file=.env.local tools/df-audit-apply.mjs [--dry]
import { createSign } from 'node:crypto';
import { CAP, CORE_NAMES, REMOVALS, buildPlan, fetchLive, loadRefill, validateRefill } from './intents-audit.mjs';

const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}');
const projectId = process.env.DIALOGFLOW_PROJECT_ID || 'slack-bot-518722';
const dry = process.argv.includes('--dry');
const base = `https://dialogflow.googleapis.com/v2/projects/${projectId}/agent/intents`;

let cachedToken = '';
let tokenExpiry = 0;
async function accessToken() {
  if (cachedToken && Date.now() < tokenExpiry - 60000) return cachedToken;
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
    if (attempt < 10) {
      await new Promise((r) => setTimeout(r, (res.status === 429 ? 4000 : 1200) * (attempt + 1) + Math.random() * 400));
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

function toBody(it) {
  return {
    displayName: it.displayName,
    trainingPhrases: it.trainingPhrases.map((text) => ({ parts: [{ text }], type: 'EXAMPLE' })),
    messages: [{ text: { text: [it.answer] } }],
    webhookState: 'WEBHOOK_STATE_UNSPECIFIED',
  };
}

const before = await fetchLive();
const plan = buildPlan(before);
const refill = await loadRefill();
const removedSet = new Set(plan.removals.map((r) => r.displayName));
const remaining = before.filter((i) => !removedSet.has(i.displayName));
const errors = [
  ...plan.errors,
  ...validateRefill(refill, remaining),
];
if (refill.length !== plan.removals.length) errors.push(`refill ${refill.length} != removals ${plan.removals.length}`);
if (before.length - plan.removals.length + refill.length > CAP) errors.push('plan would go over the 2,000 cap');
for (const name of removedSet) if (CORE_NAMES.has(name)) errors.push(`core intent in removal list: ${name}`);
if (errors.length) { console.error('PROBLEMS:\n - ' + errors.join('\n - ')); process.exit(1); }

console.log(`live before: ${before.length} | rewrites: ${plan.rewrites.length} | removals: ${plan.removals.length} | refill: ${refill.length}`);
if (dry) { console.log('dry run only, nothing changed'); process.exit(0); }

const byNameBefore = new Map(before.map((i) => [i.displayName, i]));
let patched = 0;
for (const r of plan.rewrites) {
  const it = byNameBefore.get(r.displayName);
  await api(`${base}/${it.id.split('/').pop().replace(/^.*\/intents\//, '')}?updateMask=messages`, {
    method: 'PATCH',
    body: JSON.stringify({ messages: [{ text: { text: [r.after] } }] }),
  });
  patched++;
  if (patched % 25 === 0) console.log(`  patched ${patched}/${plan.rewrites.length}`);
}
console.log(`patched: ${patched}`);

let deleted = 0;
for (const r of plan.removals) {
  const it = byNameBefore.get(r.displayName);
  await api(`https://dialogflow.googleapis.com/v2/${it.id}`, { method: 'DELETE' });
  deleted++;
  console.log(`  deleted: ${r.displayName} (${r.reason})`);
}
console.log(`deleted: ${deleted}`);

const afterDelete = await fetchLive();
console.log(`live after deletes: ${afterDelete.length}`);
const liveNames = new Set(afterDelete.map((i) => i.displayName.toLowerCase()));
const livePhrases = new Set();
for (const i of afterDelete) for (const p of i.phrases) livePhrases.add(p.toLowerCase());

let added = 0;
const skipped = [];
for (const it of refill) {
  if (liveNames.has(it.displayName.toLowerCase())) { skipped.push(`${it.displayName} (name live)`); continue; }
  const clash = it.trainingPhrases.find((p) => livePhrases.has(p.toLowerCase()));
  if (clash) { skipped.push(`${it.displayName} (phrase live: ${clash})`); continue; }
  if (afterDelete.length + added >= CAP) { skipped.push(`${it.displayName} (cap reached)`); continue; }
  await new Promise((r) => setTimeout(r, 200));
  await api(base, { method: 'POST', body: JSON.stringify(toBody(it)) });
  added++;
  liveNames.add(it.displayName.toLowerCase());
  for (const p of it.trainingPhrases) livePhrases.add(p.toLowerCase());
  console.log(`  added: ${it.displayName}`);
}
console.log(`added: ${added} | skipped: ${skipped.length}`);
for (const s of skipped) console.log('  skip:', s);

const after = await fetchLive();
const afterByName = new Map(after.map((i) => [i.displayName, i]));
let wrongRewrite = 0;
let missingRefill = 0;
let wrongRefill = 0;
let coreMissing = 0;
for (const r of plan.rewrites) {
  const cur = afterByName.get(r.displayName);
  if (!cur || cur.answer !== r.after) { wrongRewrite++; if (wrongRewrite <= 5) console.log('REWRITE NOT APPLIED:', r.displayName); }
}
for (const it of refill) {
  const cur = afterByName.get(it.displayName);
  if (!cur) { missingRefill++; console.log('REFILL MISSING:', it.displayName); continue; }
  if (cur.answer !== it.answer) { wrongRefill++; console.log('REFILL ANSWER DIFF:', it.displayName); }
}
for (const n of CORE_NAMES) {
  if (n === 'System Check' || n === 'Start A Project') continue; // not necessarily intents
  if (!afterByName.has(n)) { coreMissing++; console.log('CORE MISSING:', n); }
}
for (const it of after) {
  if (REMOVALS[it.displayName]) console.log('STILL LIVE (removed target):', it.displayName);
}
const raw = await api(base + '?pageSize=100&intentView=INTENT_VIEW_FULL');
console.log('live after:', after.length, '| cap:', CAP, '| over cap:', after.length > CAP);
console.log(`rewrites ok: ${plan.rewrites.length - wrongRewrite}/${plan.rewrites.length} | refill found: ${refill.length - missingRefill}/${refill.length} | refill answer diff: ${wrongRefill} | core missing: ${coreMissing} | webhook on first page: ${(raw.intents ?? []).filter((i) => i.webhookState && i.webhookState !== 'WEBHOOK_STATE_UNSPECIFIED').length}`);

const samples = [
  'where does the word salary come from',
  'how many senators does each state have',
  'what is a glacier',
  'what country is paris in',
  'what is 3 times 12',
];
for (const text of samples) {
  const res = await fetch(`${base.replace(/\/intents$/, '')}/sessions/audit-${Date.now()}:detectIntent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ queryInput: { text: { text, languageCode: 'en' } } }),
  });
  const data = await res.json();
  const qr = data.queryResult ?? {};
  console.log(`SAMPLE "${text}" -> [${qr.intent?.displayName}] score ${qr.intentDetectionConfidence} -> ${qr.fulfillmentText}`);
}
if (after.length > CAP || wrongRewrite || missingRefill || wrongRefill || coreMissing) process.exitCode = 1;
