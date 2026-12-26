// Audit the live Dialogflow ES agent: classify short answers, plan rewrites,
// list low-value intents to remove, and validate the refill list.
// Usage: node --env-file=.env.local tools/intents-audit.mjs [--report-only]
// Writes tools/intents-audit-report.json. Never changes the agent.
import { createSign } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const projectId = process.env.DIALOGFLOW_PROJECT_ID || 'slack-bot-518722';
const here = dirname(fileURLToPath(import.meta.url));
export const CAP = 2000;

export function wordCount(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
}

// Names that drive core behavior. The audit must never delete or rewrite these.
export const CORE_NAMES = new Set([
  'Default Fallback Intent',
  'Speak Text For Voice',
  'Greeting',
  'Greeting More',
  'How Does This Bot Work',
  'Who Are You',
  'Can You Help Me',
  'Can You Call Me',
  'Can You Send Email',
  'System Check',
  'Start A Project',
  'Test',
]);

// Low-value intents to remove: exact duplicates of another intent, trivial
// variations, or fixed "random" toy answers that waste a slot.
export const REMOVALS = {
  'Wait Up': 'duplicate of Hold On (same meaning and answer)',
  'Cooking Grams': 'duplicate of Convert Ounces To Grams (same phrase and answer)',
  'Cooking Eggs': 'duplicate of How To Boil An Egg (same phrase)',
  'Cooking Pasta': 'duplicate of How To Cook Pasta (same phrase)',
  'Cooking Rice': 'duplicate of How To Cook Rice (same phrase)',
  'Good Night Short': 'duplicate of Good Night Bot (same phrases night night, sweet dreams)',
  'Do You Sing': 'duplicate of Can You Sing (same phrase can you sing)',
  'Are You Listening': 'duplicate of Can You Hear Me (same phrases)',
  'Again Please': 'overlaps Say That Again, and its answer does not match a repeat request',
  'Repeat Last': 'duplicate of Say That Again (same phrases)',
  'How Is The Day': 'duplicate of How\'s Your Day (same phrase how is your day going)',
  'Do You Have A Name': 'duplicate of Who Are You / Your Name (overlapping name questions)',
  'Your Name': 'duplicate of Who Are You (same phrase what is your name)',
  'Pun Coffee': 'duplicate of Tell Me A Pun (shares give me a pun)',
  'Antonym': 'duplicate of Opposite big / hot / happy (same phrases, combined answer)',
  'Compliment Back': 'duplicate of Compliment (same meaning, shared phrase love you bot)',
  'Why Is The Sky Blue': 'duplicate of Fact Sky Blue (same phrase why is the sky blue)',
  'Trivia Animals': 'duplicate of Animal Fact octopus (same fact, octopuses have three hearts)',
  'Game Coin Flip': 'toy fixed answer "Heads!"; coin flip is covered by Heads Or Tails',
  'Heads Or Tails': 'kept: removed from REMOVALS below if needed',
  'Pick For Me': 'junk multi-toy intent with a fixed answer "Let us say 7"',
  'Game Spin Wheel': 'junk fixed answer "It lands on 7" (no real random pick)',
  'Game Dice': 'junk fixed answer "it lands on 4" (no real random roll)',
};
delete REMOVALS['Heads Or Tails'];

// Hand-written longer answers for very short replies and exclamations.
export const MANUAL_REWRITES = {
  'Congratulations': 'Congratulations! That is great news. I am happy for you, and I hope it goes well.',
  'Pat On Back': 'Good job! You earned it. Take a moment to enjoy what you did.',
  'Gym Time': 'Nice, get moving! A short workout still counts, so do what you can today.',
  'Hey There': 'Hey! What do you need? Ask me anything, and I will do my best to help.',
  'Same Here': 'Got it, glad we agree. Tell me what you would like to do next.',
  "I Don't Care": 'No problem. Take your time, and tell me when you have a choice.',
  "That's Helpful": 'Glad it helped! Ask me anything else you need.',
  'Polite Reply To Nice To Meet You': 'Nice to meet you too! What can I help you with today?',
  'Nice To Meet You': 'Nice to meet you too! What can I do for you?',
  'Good Vibes': 'Sending good vibes your way! I hope your day turns out well.',
  'Test Results': 'Nice work! Celebrate a little. You did the hard part, so enjoy the result.',
  "That's Amazing": 'Love to hear it! Tell me more when you have a moment.',
  'Happy Valentine': "Happy Valentine's Day to you too! I hope you get to spend it with people you like.",
  'Say Goodbye': 'Goodbye! Come back soon. I will be here when you need me.',
  'Cheers': 'Cheers! Ask me again anytime, and I will find something for you.',
  "It's Fine": 'Good to know. What next? Tell me what you need and I will help.',
  'Hold On': 'Sure, take your time. I will stay right here until you are ready.',
  'Let Me See': 'Take your time. I will wait while you check.',
  "I'm At Lunch": 'Enjoy your lunch! Take a real break and come back when you are ready.',
  'Polite Reply To You Are Welcome': 'Happy to help! That is what I am here for, so ask anytime.',
  'Merry Christmas': 'Merry Christmas and happy holidays! I hope your day is warm and cheerful.',
  "You're Right": 'Thanks for the backup. I am glad we see it the same way.',
  'One Moment': 'Sure, I will wait. Tell me when you are ready to go on.',
  'Same To You': 'Thanks, you too! I hope the rest of your day is a good one.',
  'Polite Reply To Have A Good Day': 'Thanks, you too! I hope you have a good day.',
  'Have A Good Night': 'Good night! Sleep well, and I will see you tomorrow.',
  "I'm Going To Bed": 'Good night! Sleep well. I will be here when you wake up.',
  'Good Night Bot': 'Good night! Rest well. I will be here tomorrow when you need me.',
  'What Year Is It': 'This is 2026. We are in the year two thousand twenty-six.',
  'High Five': 'High five! Nicely done. Tell me what you want to do next.',
  'Go Team': 'Go team! I hope they win and you get to cheer.',
  'New Car': 'Enjoy the new ride! Take it easy for the first few drives.',
  'Say Hello': 'Hello! Hi there! Hey! It is good to hear from you, so tell me what you need.',
  'Got It': 'Good. What next? Tell me what you want to do and I will help.',
  'Thanks Short': 'You are welcome! I am glad I could help, so ask again anytime.',
  'Makes Sense': 'Nice, glad that clicked. Ask me if you want another example.',
  'Coffee Break': 'Sounds tasty. Enjoy your break! A short pause helps you focus later.',
  'Never Mind': 'Okay, dropped it. What next? Tell me if you want to try something else.',
  'Same As Always': 'Same old is okay sometimes. Tell me if you want to change things up.',
  'Job News': 'That is great news! Congratulations on the new job, and good luck in your first week.',
  'Book Finished': 'Nice. What was it about? Tell me your favorite part if you want.',
  'Wow': 'Right? Ask me another one anytime. I have plenty of facts and jokes.',
  "That's Interesting": 'Right? I thought so too. Ask me for another one when you are ready.',
  "I'm Surprised": 'I like a good surprise. Tell me what happened and I will listen.',
  'Great Day': 'That is wonderful to hear! I hope the rest of your day stays just as good.',
  'I Am Awesome': 'You are! Keep that energy. Tell me if I can help with anything today.',
  'Date Fact Decade': 'A decade is 10 years. Ten decades make a century.',
  'Date Fact Century': 'A century is 100 years. Ten centuries make a millennium.',
  'Date Fact Millennium': 'A millennium is 1,000 years. That is the same as 10 centuries.',
  'Date Fact Days In Week': 'A week has 7 days. In most places the weekend is Saturday and Sunday.',
  'Date Fact Seconds In Hour': 'An hour has 3,600 seconds. That is 60 minutes times 60 seconds.',
  'Date Fact Days In Year': 'A regular year has 365 days. A leap year has 366 days.',
  'Date Fact Hours In Year': 'A regular year has 8,760 hours. That is 365 days times 24 hours.',
  'Holiday Fact Christmas': 'Christmas is on December 25. It celebrates the birth of Jesus, and many families also share gifts and a special meal.',
  'Holiday Fact Halloween': 'Halloween is on October 31. People dress in costumes, carve pumpkins, and go trick-or-treating.',
  'Holiday Fact Earth Day': 'Earth Day is on April 22. People plant trees and clean up parks to help the planet.',
  'Abbrev DEPT': 'Dept. is short for "department." You often see it in addresses and business names.',
  'Abbrev VIP': 'VIP stands for "very important person." It is used for someone who gets special access or treatment.',
  'Abbrev ASAP': 'ASAP stands for "as soon as possible." It means do the task right away, without delay.',
  'Animal Fact octopus': 'Octopuses have three hearts. They also have blue blood.',
  'Animal Fact kangaroo': 'Kangaroos cannot walk backwards. Their strong tail and legs are built for hopping forward.',
  'Animal Fact butterfly': 'Butterflies taste with their feet. They land on plants to sense whether the leaves are good for laying eggs.',
  'Game Simon Says': 'Simon says wave your hand. In the game, you only follow a command when it starts with "Simon says."',
  'Heads Or Tails': 'Tails! The coin landed on tails. If you want another flip, just ask me again.',
};

// Example sentences for the Meaning family (added after the definition).
export const MEANING_EXAMPLES = {
  witty: 'Her witty reply made everyone laugh.',
  quiet: 'The library was very quiet.',
  humble: 'He is humble and never brags about his wins.',
  enormous: 'The new stadium is enormous.',
  immense: 'The ocean feels immense from a small boat.',
  obvious: 'It was obvious that she was tired.',
  lonely: 'He felt lonely on his first night in the new city.',
  wise: 'My grandmother is wise and gives good advice.',
  reliable: 'My old bike is reliable and starts every time.',
  unusual: 'It is unusual to see snow in April here.',
  optimistic: 'She is optimistic and expects the team to win.',
  ancient: 'We saw ancient ruins in Rome.',
  curious: 'The curious child asked many questions.',
  grateful: 'I am grateful for your help today.',
  kind: 'It was kind of you to bring soup to your neighbor.',
  zealous: 'He is zealous about recycling and never misses a week.',
  vivid: 'I have a vivid memory of my first day at school.',
  nervous: 'I felt nervous before my first speech.',
  vast: 'The desert looks vast and empty.',
  unique: 'Every snowflake is unique.',
  weary: 'After the long hike, we were weary.',
  patient: 'A patient teacher waits for every student to answer.',
  jubilant: 'The jubilant fans cheered when the goal went in.',
  peculiar: 'There was a peculiar smell in the kitchen.',
  radiant: 'She looked radiant in the morning light.',
  baffled: 'I was baffled by the tricky puzzle.',
  abundant: 'Fresh fruit is abundant in summer.',
  modest: 'He is modest about his art and rarely shows it off.',
  joyful: 'The joyful news made everyone celebrate.',
  talented: 'She is a talented piano player.',
  imagine: 'Imagine a beach with warm sand and blue water.',
  scarce: 'Fresh water is scarce in the dry season.',
  timid: 'The timid puppy hid behind the chair.',
  frequent: 'Frequent short breaks help you stay focused.',
  keen: 'He has a keen eye for small mistakes.',
  brave: 'It was brave of her to speak up.',
  diligent: 'The diligent student finished every assignment on time.',
  brief: 'He gave a brief talk that lasted two minutes.',
  fragile: 'Please carry the fragile glass bowl with care.',
  generous: 'Our generous neighbor shared vegetables from her garden.',
  cautious: 'Be cautious when you cross the icy road.',
  delicious: 'The soup was delicious, so I had a second bowl.',
  noble: 'Helping a stranger is a noble thing to do.',
  valuable: 'That old watch is valuable to our family.',
  lethal: 'Some mushrooms are lethal, so never eat wild ones.',
  honest: 'Be honest and tell me what happened.',
  eager: 'The kids are eager to open their gifts.',
  mediocre: 'The movie was mediocre, so I would not watch it again.',
  sincere: 'Her apology was sincere, and he forgave her.',
};

const CITY_CONTINENT = {
  'the Netherlands': 'Europe',
  Sweden: 'Europe', Chile: 'South America', Netherlands: 'Europe', Iraq: 'Asia', Iran: 'Asia',
  Poland: 'Europe', Colombia: 'South America', Greece: 'Europe', 'New Zealand': 'Oceania',
  Vietnam: 'Asia', France: 'Europe', Thailand: 'Asia', Finland: 'Europe', Kenya: 'Africa',
  Japan: 'Asia', Ireland: 'Europe', Mexico: 'North America', India: 'Asia', Czechia: 'Europe',
  Norway: 'Europe', 'Saudi Arabia': 'Asia', Argentina: 'South America', Russia: 'both Europe and Asia',
  'United Kingdom': 'Europe', Brazil: 'South America', Denmark: 'Europe', 'South Korea': 'Asia',
  Canada: 'North America', China: 'Asia', Australia: 'Oceania', Italy: 'Europe', Indonesia: 'Asia',
  Austria: 'Europe', Peru: 'South America', Belgium: 'Europe', Spain: 'Europe', Germany: 'Europe',
  Portugal: 'Europe', Egypt: 'Africa', Cuba: 'North America',
};

const COUNTRY_CONTINENT = {
  Greece: 'Europe', Thailand: 'Asia', Morocco: 'Africa', China: 'Asia', Kenya: 'Africa',
  Spain: 'Europe', France: 'Europe', Ireland: 'Europe', Nigeria: 'Africa', Germany: 'Europe',
  Japan: 'Asia', Iceland: 'Europe', Vietnam: 'Asia', Portugal: 'Europe', Egypt: 'Africa',
  Italy: 'Europe', Norway: 'Europe', Sweden: 'Europe', India: 'Asia', Peru: 'South America',
  Canada: 'North America', Argentina: 'South America', Chile: 'South America',
  'Saudi Arabia': 'Asia', Brazil: 'South America', 'South Korea': 'East Asia',
  'South Africa': 'Africa', Mexico: 'North America', Jamaica: 'the Caribbean', Cuba: 'the Caribbean',
};

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

function expandMultiply(name) {
  const m = name.match(/^Multiply (\d+) by (\d+)$/);
  if (!m) return '';
  const a = Number(m[1]);
  const b = Number(m[2]);
  const p = a * b;
  const sum = Array.from({ length: a }, () => b).join(' + ');
  return `${a} times ${b} is ${p}. That is the same as adding ${b} ${NUMBER_WORDS[a]} times: ${sum} = ${p}.`;
}

// Returns { rewrites, removals, errors }. Pure function over a live snapshot.
export function buildPlan(live) {
  const errors = [];
  const byName = new Map(live.map((i) => [i.displayName, i]));
  const rewrites = [];
  const removals = [];

  for (const [name, reason] of Object.entries(REMOVALS)) {
    const it = byName.get(name);
    if (!it) { errors.push(`removal target not live: ${name}`); continue; }
    if (CORE_NAMES.has(name) || it.isFallback) errors.push(`refusing to remove core intent: ${name}`);
    removals.push({ displayName: name, reason, answer: it.answer, phrases: it.phrases });
  }

  function addRewrite(it, after) {
    if (!after || after === it.answer) return;
    if (after.split(/\s+/).length < 8) errors.push(`${it.displayName}: new answer is still short`);
    rewrites.push({ displayName: it.displayName, before: it.answer, after });
  }

  const capitalOf = {};
  for (const it of live) {
    const m = it.displayName.match(/^Country Capital (.+)$/);
    if (!m) continue;
    const c = it.answer.match(/^The capital of .+ is (.+)\.$/);
    if (c) capitalOf[m[1]] = c[1];
  }

  const short = [];
  for (const it of live) {
    const name = it.displayName;
    if (REMOVALS[name] || CORE_NAMES.has(name) || it.isFallback) continue;
    const wc = wordCount(it.answer);
    if (wc > 5) continue;
    short.push(name);

    if (MANUAL_REWRITES[name]) { addRewrite(it, MANUAL_REWRITES[name]); continue; }

    if (/^Multiply \d+ by \d+$/.test(name)) { addRewrite(it, expandMultiply(name)); continue; }

    const city = name.match(/^City Country (.+)$/);
    if (city) {
      const c = city[1];
      if (c === 'Istanbul') { addRewrite(it, 'Istanbul is the largest city in Turkey. The capital of Turkey is Ankara.'); continue; }
      const country = it.answer.match(/ is (?:the capital of [^,]+|in) (.+)\.$/)?.[1];
      const cont = CITY_CONTINENT[country];
      if (!cont) { errors.push(`${name}: no continent for city ${c} (${country})`); continue; }
      addRewrite(it, `${c} is the capital of ${country}. ${country} is in ${cont}.`);
      continue;
    }

    const cc = name.match(/^Country Continent (.+)$/);
    if (cc) {
      const c = cc[1];
      if (c === 'South Africa') {
        addRewrite(it, 'South Africa is a country at the southern tip of Africa. It has three capitals: Pretoria, Cape Town, and Bloemfontein.');
        continue;
      }
      const cont = COUNTRY_CONTINENT[c];
      const cap = capitalOf[c];
      if (!cont || !cap) { errors.push(`${name}: missing continent or capital (${cont} / ${cap})`); continue; }
      const lead = cont.startsWith('the ') ? `an island country in ${cont}` : `a country in ${cont}`;
      addRewrite(it, `${c} is ${lead}. Its capital is ${cap}.`);
      continue;
    }

    const meaning = name.match(/^Meaning (.+)$/);
    if (meaning && MEANING_EXAMPLES[meaning[1]]) {
      addRewrite(it, `${it.answer} For example: "${MEANING_EXAMPLES[meaning[1]]}"`);
      continue;
    }

    // Translation and conversion answers are already complete, appropriate sentences.
    if (/^(Spanish|Convert) /.test(name)) continue;

    errors.push(`${name}: short answer not covered by any rewrite (${JSON.stringify(it.answer)})`);
  }

  return { rewrites, removals, short, errors };
}

export async function fetchLive() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}');
  if (!credentials.client_email || !credentials.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set.');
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
  const { access_token: token } = await res.json();
  const base = `https://dialogflow.googleapis.com/v2/projects/${projectId}/agent/intents`;
  const all = [];
  let pageToken = '';
  do {
    const url = new URL(base);
    url.searchParams.set('pageSize', '100');
    url.searchParams.set('intentView', 'INTENT_VIEW_FULL');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const r = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error('list failed ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const d = await r.json();
    all.push(...(d.intents ?? []));
    pageToken = d.nextPageToken ?? '';
  } while (pageToken);
  return all.map((i) => ({
    id: i.name,
    displayName: i.displayName,
    phrases: (i.trainingPhrases ?? []).map((p) => (p.parts ?? []).map((x) => x.text ?? '').join('').trim()),
    answer: (i.messages ?? []).flatMap((m) => m.text?.text ?? []).join(' '),
    isFallback: !!i.isFallback,
  }));
}

export async function loadRefill() {
  const dir = join(here, 'intents-refill');
  const files = (await readdir(dir)).filter((f) => /^part-\d+\.json$/.test(f)).sort();
  const parts = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), 'utf8'))));
  return parts.flat();
}

export function validateRefill(refill, remaining) {
  const errors = [];
  const names = new Set(remaining.map((i) => i.displayName.toLowerCase()));
  const phrases = new Set();
  for (const i of remaining) for (const p of i.phrases) phrases.add(p.toLowerCase());
  const newNames = new Set();
  const newPhrases = new Set();
  for (const it of refill) {
    const n = it.displayName.toLowerCase();
    const list = it.trainingPhrases ?? [];
    if (names.has(n) || newNames.has(n)) errors.push(`refill duplicate display name: ${it.displayName}`);
    newNames.add(n);
    if (list.length < 2 || list.length > 4) errors.push(`${it.displayName}: needs 2-4 phrases`);
    if (wordCount(it.answer) < 8 || !/[.!?]$/.test(it.answer.trim())) errors.push(`${it.displayName}: answer is short or not a full sentence`);
    for (const p of list) {
      const k = p.toLowerCase();
      if (phrases.has(k) || newPhrases.has(k)) errors.push(`${it.displayName}: phrase already used "${p}"`);
      newPhrases.add(k);
    }
  }
  return errors;
}

async function main() {
  const live = await fetchLive();
  const plan = buildPlan(live);
  const refill = await loadRefill();
  const removedSet = new Set(Object.keys(REMOVALS));
  const remaining = live.filter((i) => !removedSet.has(i.displayName));
  const refillErrors = validateRefill(refill, remaining);
  const errors = [...plan.errors, ...refillErrors];
  if (refill.length !== plan.removals.length) {
    errors.push(`refill has ${refill.length} intents but removals free ${plan.removals.length} slots`);
  }
  const bands = { oneWord: 0, veryShort: 0, short: 0, ok: 0 };
  for (const i of live) {
    const wc = wordCount(i.answer);
    if (wc <= 1) bands.oneWord++; else if (wc <= 4) bands.veryShort++; else if (wc === 5) bands.short++; else bands.ok++;
  }
  const report = {
    generatedAt: new Date().toISOString(),
    liveBefore: live.length,
    cap: CAP,
    counts: {
      oneWord: bands.oneWord,
      veryShort2to4: bands.veryShort,
      fiveWords: bands.short,
      sixPlus: bands.ok,
      expanded: plan.rewrites.length,
      removed: plan.removals.length,
      newIntents: refill.length,
    },
    removed: plan.removals.map((r) => ({ displayName: r.displayName, reason: r.reason, answer: r.answer })),
    expanded: plan.rewrites.map((r) => r.displayName),
    newIntents: refill.map((r) => r.displayName),
    errors,
  };
  await writeFile(join(here, 'intents-audit-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('live', live.length, '| expanded', plan.rewrites.length, '| removed', plan.removals.length, '| new', refill.length);
  if (errors.length) { console.error('PROBLEMS:'); for (const e of errors) console.error(' - ' + e); process.exit(1); }
  console.log('audit plan OK');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
