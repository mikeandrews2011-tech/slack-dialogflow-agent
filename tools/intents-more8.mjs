// Validate tools/intents-more8.json: batch 2 of 5 of new canned Dialogflow intents.
// The JSON list is the source of truth for tools/df-add8.mjs.
// Run: node tools/intents-more8.mjs
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const MAX_TOTAL = 550;
export const TARGET_MIN = 500;

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'intents-more8.json');
const partsDir = join(here, 'intents-more8');
const partFiles = (await readdir(partsDir)).filter((f) => /^part-\d+\.json$/.test(f)).sort();
const raw = (
  await Promise.all(partFiles.map(async (f) => JSON.parse(await readFile(join(partsDir, f), 'utf8'))))
).flat();

const intents = [];
const names = new Set();
const phrases = new Set();
const errors = [];

for (const row of raw) {
  const name = String(row.displayName ?? '').trim();
  const answerText = String(row.answer ?? '').trim();
  const list = (row.trainingPhrases ?? []).map((p) => String(p).trim()).filter(Boolean);
  if (!name) errors.push('empty display name');
  if (names.has(name.toLowerCase())) errors.push(`duplicate display name: ${name}`);
  names.add(name.toLowerCase());
  if (list.length < 2 || list.length > 4) errors.push(`${name}: ${list.length} phrases (need 2-4)`);
  if (!answerText) errors.push(`${name}: empty answer`);
  const seen = new Set();
  for (const p of list) {
    const key = p.toLowerCase();
    if (seen.has(key)) errors.push(`${name}: repeated phrase "${p}"`);
    seen.add(key);
    if (phrases.has(key)) errors.push(`${name}: phrase used twice "${p}"`);
    phrases.add(key);
  }
  intents.push({ displayName: name, trainingPhrases: list, answer: answerText });
}

if (intents.length < TARGET_MIN || intents.length > MAX_TOTAL) {
  errors.push(`total ${intents.length} is outside the allowed range ${TARGET_MIN}-${MAX_TOTAL}`);
}
if (errors.length > 0) {
  console.error('Intent list problems:');
  for (const e of errors) console.error(' - ' + e);
  process.exit(1);
}

await writeFile(out, '[\n' + intents.map((x) => JSON.stringify(x)).join(',\n') + '\n]\n');
const byGroup = {};
const groups = ['Country Language', 'City Country', 'State Largest City', 'River Fact', 'Mountain Fact',
  'Ocean Fact', 'Continent Fact', 'Animal Group', 'Animal Fact2', 'Plant Fact', 'Health Fact', 'First Aid',
  'Pet Safety', 'Safety Tip', 'Travel Tip', 'Money Term', 'Time Zone', 'Holiday Fact', 'Abbrev',
  'Calendar Term', 'Grammar', 'Small Talk', 'How To2', 'Sports Fact', 'Music Fact', 'Art Fact',
  'Math Term', 'Weather Fact', 'Garden Tip', 'Cleaning Tip'];
for (const it of intents) {
  const key = groups.find((g) => it.displayName === g || it.displayName.startsWith(g + ' ')) || 'Other';
  byGroup[key] = (byGroup[key] || 0) + 1;
}
console.log(`valid intents: ${intents.length}`);
console.log('by group:', JSON.stringify(byGroup));
