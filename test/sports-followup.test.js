import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createPreloadCache } from '../src/cache.js';
import { buildHistoryContext } from '../src/history.js';
import { createGroqService } from '../src/groq.js';
import {
  parseSportsQuestion,
  teamFromText,
  WHICH_TEAM_REPLY,
} from '../src/phone.js';
import {
  formatNextGame,
  lookupLastGame,
  lookupNextGame,
  SPORTS_SERVICE_FAILED_REPLY,
  SPORTS_STALE_REPLY,
  SPORTS_TEAMS,
} from '../src/sports.js';

const SIGNING_SECRET = 'test-signing-secret';
const WEBHOOK_TOKEN = 'test-webhook-token';
const silentLogger = { error() {}, warn() {}, log() {} };

const NEXT_VIKINGS =
  'The Vikings next play the Washington Commanders on Saturday, December 26 at 7:00 PM.';

test('sports follow-up phrases parse and team names resolve', () => {
  assert.deepEqual(parseSportsQuestion('can you tell me next time the vikings play'), {
    matched: true,
    team: 'vikings',
    nextGame: true,
    lastGame: false,
    followUp: false,
  });
  assert.equal(parseSportsQuestion('when did the vikings last play').lastGame, true);
  assert.equal(parseSportsQuestion('when did the vikings last play').nextGame, false);
  assert.equal(parseSportsQuestion('when did they last play').followUp, true);
  assert.equal(parseSportsQuestion('when did they last play').lastGame, true);
  assert.equal(parseSportsQuestion('who do the twins play next').nextGame, true);
  assert.equal(parseSportsQuestion('when is there next game').followUp, true);
  assert.equal(parseSportsQuestion('when is there next game').team, '');
  assert.equal(parseSportsQuestion('when is there next game').matched, true);
  assert.equal(parseSportsQuestion('who do they play next').followUp, true);
  assert.equal(parseSportsQuestion('who do they play next').nextGame, true);
  assert.equal(parseSportsQuestion('what about the twins').team, 'twins');
  assert.equal(parseSportsQuestion('what about the twins').followUp, true);
  assert.equal(parseSportsQuestion('how are the vikings doing').nextGame, false);
  assert.equal(parseSportsQuestion('what time is it').matched, false);
  assert.equal(parseSportsQuestion('what is the weather').matched, false);

  assert.equal(teamFromText('can you tell me next time the vikings play'), 'vikings');
  assert.equal(teamFromText('Can you tell me the Viking score?'), 'vikings');
  assert.equal(teamFromText('what is the vikings score'), 'vikings');
  assert.deepEqual(parseSportsQuestion('Can you tell me the Viking score?'), {
    matched: true,
    team: 'vikings',
    nextGame: false,
    lastGame: false,
    followUp: false,
  });
  assert.equal(teamFromText('The Twins next play the Tigers'), 'twins');
  assert.equal(teamFromText('hello there'), '');
});

function scheduleEvent(date, state, home, away, completed = false) {
  return {
    date,
    competitions: [
      {
        status: { type: { state, completed } },
        competitors: [
          { homeAway: 'home', score: '0', team: { abbreviation: home.abbr, displayName: home.name } },
          { homeAway: 'away', score: '0', team: { abbreviation: away.abbr, displayName: away.name } },
        ],
      },
    ],
  };
}

test('lookupNextGame reads the ESPN schedule and returns the next game', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return new Response(
      JSON.stringify({
        events: [
          scheduleEvent('2026-12-20T18:00:00Z', 'post', { abbr: 'MIN', name: 'Minnesota Vikings' }, { abbr: 'CHI', name: 'Chicago Bears' }, true),
          scheduleEvent('2026-12-27T01:00:00Z', 'pre', { abbr: 'MIN', name: 'Minnesota Vikings' }, { abbr: 'WSH', name: 'Washington Commanders' }),
          scheduleEvent('2027-01-03T18:00:00Z', 'pre', { abbr: 'NYJ', name: 'New York Jets' }, { abbr: 'MIN', name: 'Minnesota Vikings' }),
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const summary = await lookupNextGame('vikings', {
    fetchImpl,
    now: () => Date.parse('2026-12-26T08:00:00Z'),
  });
  assert.equal(summary, NEXT_VIKINGS);
  assert.match(requested[0], /\/football\/nfl\/teams\/min\/schedule$/);

  const seasonOver = formatNextGame(
    SPORTS_TEAMS[0],
    [scheduleEvent('2026-12-20T18:00:00Z', 'post', { abbr: 'MIN', name: 'Minnesota Vikings' }, { abbr: 'CHI', name: 'Chicago Bears' }, true)],
    () => Date.parse('2026-12-26T08:00:00Z'),
  );
  assert.equal(seasonOver, 'The Vikings have no next game on the schedule right now.');

  await assert.rejects(
    lookupNextGame('vikings', {
      fetchImpl: async () => new Response('nope', { status: 503 }),
    }),
    /ESPN API returned HTTP 503/,
  );
});

test('lookupLastGame reads the ESPN schedule and returns the last game with time', async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        events: [
          {
            date: '2026-12-20T18:00:00Z',
            competitions: [
              {
                status: { type: { state: 'post', completed: true } },
                competitors: [
                  { homeAway: 'home', score: '24', team: { abbreviation: 'MIN', displayName: 'Minnesota Vikings' } },
                  { homeAway: 'away', score: '17', team: { abbreviation: 'CHI', displayName: 'Chicago Bears' } },
                ],
              },
            ],
          },
          scheduleEvent('2026-12-27T01:00:00Z', 'pre', { abbr: 'MIN', name: 'Minnesota Vikings' }, { abbr: 'WSH', name: 'Washington Commanders' }),
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const summary = await lookupLastGame('vikings', {
    fetchImpl,
    now: () => Date.parse('2026-12-26T08:00:00Z'),
  });
  assert.equal(
    summary,
    'The Vikings last played the Chicago Bears on Sunday, December 20 at 12:00 PM and won 24 to 17.',
  );
});

test('sports cache fetches on demand and caches next games per team', async () => {
  let now = 1000;
  let sportsCalls = 0;
  let nextCalls = 0;
  const cache = createPreloadCache({
    now: () => now,
    sportsFetcher: async () => {
      sportsCalls += 1;
      return [
        { key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Bears.' },
        { key: 'twins', team: 'Twins', summary: 'The Twins last played the Tigers.' },
      ];
    },
    nextGameLookup: async (team) => {
      nextCalls += 1;
      return `${team} next game.`;
    },
    logger: silentLogger,
  });

  assert.equal(cache.readSports().fresh, false);
  const fetched = await cache.getSports({ timeoutMs: 100 });
  assert.equal(fetched.length, 2);
  assert.equal(sportsCalls, 1);
  assert.equal(cache.readSports().fresh, true);

  assert.equal(await cache.getNextGame('vikings'), 'vikings next game.');
  assert.equal(await cache.getNextGame('vikings'), 'vikings next game.');
  assert.equal(nextCalls, 1);
  assert.equal(
    cache.readSports().items.find((item) => item.key === 'vikings').summary,
    'vikings next game.',
  );
  await cache.getNextGame('twins');
  assert.equal(nextCalls, 2);
  now += 11 * 60 * 1000;
  await cache.getNextGame('vikings');
  assert.equal(nextCalls, 3);
});

async function startTestServer({
  ai,
  slackHistory,
  webhookOptions,
} = {}) {
  const events = [];
  const calls = { ai: [], postMessage: [], history: [], nextGame: [], sportsFetch: 0 };
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflowWebhookToken: WEBHOOK_TOKEN,
    dialogflow: {
      async detectIntent() {
        return 'Agent reply.';
      },
      async detectIntentDetailed() {
        return { reply: 'Fallback.', isFallback: true, intentName: 'Default Fallback Intent', confidence: 0.5 };
      },
    },
    ai: ai
      ? {
          async generateReply(input) {
            calls.ai.push(input);
            return ai(input);
          },
        }
      : {
          async generateReply(input) {
            calls.ai.push(input);
            return 'AI answer.';
          },
        },
    postMessage: async (message) => {
      calls.postMessage.push(message);
    },
    slackHistory: slackHistory
      ? {
          async load(userId) {
            calls.history.push(userId);
            return slackHistory(userId);
          },
        }
      : undefined,
    webhookOptions,
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return { app, events, calls, baseUrl, close };
}

async function sendSlack(baseUrl, text) {
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-sp-${Math.random().toString(36).slice(2)}`,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'UCPJ17CKW',
      text,
      ts: '1700000000.000100',
    },
  });
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  return fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature,
    },
    body: rawBody,
  });
}

async function postPhone(baseUrl, text) {
  const response = await fetch(`${baseUrl}/dialogflow-webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-token': WEBHOOK_TOKEN,
    },
    body: JSON.stringify({
      session: 'projects/slack-bot-518722/agent/sessions/sp-1',
      queryResult: {
        queryText: `phone: ${text}`,
        parameters: {},
        fulfillmentText: 'Fallback.',
        intent: { displayName: 'Default Fallback Intent' },
        intentDetectionConfidence: 1,
      },
      originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
    }),
  });
  return response.json();
}

test('Slack next-game question answers from ESPN even with a cold cache', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      nextGameLookup: async (team) => {
        ctx.calls.nextGame.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'can you tell me next time the vikings play');
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.nextGame, ['vikings']);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${NEXT_VIKINGS}`,
  );
  assert.equal(ctx.events[0].meta.path, 'fast_path');

  // A second question is served from the sports cache, not a new ESPN call.
  await sendSlack(ctx.baseUrl, 'when do the vikings play next');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.nextGame.length, 1);
  assert.equal(
    ctx.calls.postMessage[1].text,
    `${NEXT_VIKINGS}`,
  );
});

test('Slack sports question with a cold cache fetches fresh summaries on demand', async (t) => {
  let fetchCalls = 0;
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      sportsFetch: async () => {
        fetchCalls += 1;
        return [
          { key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Chicago Bears and won 24 to 17.' },
        ];
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'how are the vikings doing');
  await ctx.app.locals.waitForIdle();

  assert.equal(fetchCalls, 1);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'The Vikings last played the Chicago Bears and won 24 to 17.',
  );
  assert.equal(ctx.calls.postMessage[0].text.includes('fresh score'), false);
  assert.equal(ctx.events[0].meta.path, 'fast_path');

  await sendSlack(ctx.baseUrl, 'minnesota sports');
  await ctx.app.locals.waitForIdle();
  assert.equal(fetchCalls, 1, 'the on-demand fetch filled the cache');
});

test('Slack next-game failure says the score service did not answer', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      nextGameLookup: async () => {
        throw new Error('ESPN down');
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'can you tell me next time the vikings play');
  await ctx.app.locals.waitForIdle();

  assert.equal(
    ctx.calls.postMessage[0].text,
    `${SPORTS_SERVICE_FAILED_REPLY}`,
  );
  assert.notEqual(ctx.calls.postMessage[0].text, SPORTS_STALE_REPLY);
  assert.equal(ctx.calls.ai.length, 0);
});

test('teamless follow-up takes the team from BigQuery history', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    slackHistory: async () => ({
      ok: true,
      rows: [
        { question: 'can you tell me next time the vikings play', answer: NEXT_VIKINGS },
        { question: 'thanks', answer: 'You are welcome.' },
      ],
      context: '',
    }),
    webhookOptions: {
      nextGameLookup: async (team) => {
        ctx.calls.nextGame.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'when is there next game');
  await ctx.app.locals.waitForIdle();

  assert.deepEqual(ctx.calls.history, ['UCPJ17CKW']);
  assert.deepEqual(ctx.calls.nextGame, ['vikings']);
  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${NEXT_VIKINGS}`,
  );
  assert.equal(ctx.events[0].meta.path, 'fast_path');

  // The next follow-up uses the session memory, so history is not loaded again.
  await sendSlack(ctx.baseUrl, 'who do they play next');
  await ctx.app.locals.waitForIdle();
  assert.equal(ctx.calls.history.length, 1);
  assert.equal(
    ctx.calls.postMessage[1].text,
    `${NEXT_VIKINGS}`,
  );
});

test('teamless follow-up takes the team from the current session first', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    slackHistory: async () => {
      throw new Error('History should not be needed.');
    },
    webhookOptions: {
      sportsFetch: async () => [
        { key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Bears.' },
      ],
      nextGameLookup: async (team) => {
        ctx.calls.nextGame.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'how are the vikings doing');
  await ctx.app.locals.waitForIdle();
  await sendSlack(ctx.baseUrl, 'when is there next game');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.history.length, 0);
  assert.deepEqual(ctx.calls.nextGame, ['vikings']);
  assert.equal(
    ctx.calls.postMessage[1].text,
    `${NEXT_VIKINGS}`,
  );
});

test('teamless follow-up asks which team when history truly has none', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    slackHistory: async () => ({ ok: true, rows: [], context: '' }),
    webhookOptions: {
      nextGameLookup: async () => NEXT_VIKINGS,
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'when is there next game');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 0);
  assert.equal(
    ctx.calls.postMessage[0].text,
    `${WHICH_TEAM_REPLY}`,
  );
  assert.equal(ctx.events[0].meta.path, 'fast_path');
});

test('teamless follow-up falls back to the AI when the history lookup fails', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'The Vikings play the Commanders next.',
    slackHistory: async () => ({ ok: false, rows: [], context: '' }),
    webhookOptions: {
      nextGameLookup: async () => NEXT_VIKINGS,
    },
  });
  t.after(ctx.close);

  await sendSlack(ctx.baseUrl, 'when is there next game');
  await ctx.app.locals.waitForIdle();

  assert.equal(ctx.calls.ai.length, 1);
  assert.equal(
    ctx.calls.postMessage[0].text,
    'The Vikings play the Commanders next.',
  );
});

test('phone answers "can you tell me next time the vikings play" from ESPN, not the stale line', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      nextGameLookup: async (team) => {
        ctx.calls.nextGame.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  const reply = await postPhone(ctx.baseUrl, 'can you tell me next time the vikings play');
  assert.equal(reply.fulfillmentText, NEXT_VIKINGS);
  assert.notEqual(reply.fulfillmentText, SPORTS_STALE_REPLY);
  assert.deepEqual(ctx.calls.nextGame, ['vikings']);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone answers "when is there next game" with the team from recent messages', async (t) => {
  let sportsCalls = 0;
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      sportsFetch: async () => {
        sportsCalls += 1;
        return [{ key: 'vikings', team: 'Vikings', summary: 'The Vikings last played the Bears.' }];
      },
      nextGameLookup: async (team) => {
        ctx.calls.nextGame.push(team);
        return NEXT_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  const sports = await postPhone(ctx.baseUrl, 'how are the vikings doing');
  assert.equal(sports.fulfillmentText, 'The Vikings last played the Bears.');
  assert.equal(sportsCalls, 1);

  const followUp = await postPhone(ctx.baseUrl, 'when is there next game');
  assert.equal(followUp.fulfillmentText, NEXT_VIKINGS);
  assert.deepEqual(ctx.calls.nextGame, ['vikings']);
  assert.equal(ctx.calls.ai.length, 0);
});

test('phone last-game question gives the real team, time, and score from ESPN', async (t) => {
  const lastCalls = [];
  const LAST_VIKINGS =
    'The Vikings last played the Chicago Bears on Sunday, December 20 at 12:00 PM and won 24 to 17.';
  const ctx = await startTestServer({
    ai: async () => 'AI should not answer.',
    webhookOptions: {
      lastGameLookup: async (team) => {
        lastCalls.push(team);
        return LAST_VIKINGS;
      },
    },
  });
  t.after(ctx.close);

  const reply = await postPhone(ctx.baseUrl, 'when did the vikings last play');
  assert.equal(reply.fulfillmentText, LAST_VIKINGS);
  assert.deepEqual(lastCalls, ['vikings']);
  assert.equal(ctx.calls.ai.length, 0);

  // The next follow-up uses the team from recent messages and the 10-minute cache.
  const followUp = await postPhone(ctx.baseUrl, 'how did they do last game');
  assert.equal(followUp.fulfillmentText, LAST_VIKINGS);
  assert.deepEqual(lastCalls, ['vikings']);
});

test('phone keeps its Dialogflow-first order on a fallback intent', async (t) => {
  const ctx = await startTestServer({
    ai: async () => 'AI answer.',
  });
  t.after(ctx.close);

  // The webhook still uses the Dialogflow queryResult first, then the fast
  // lane, then the AI on a fallback intent.
  const followUp = await postPhone(ctx.baseUrl, 'what is the capital of France?');
  assert.equal(followUp.fulfillmentText, 'AI answer.');
  assert.equal(ctx.calls.ai.length, 1);
});

test('the AI prompt tells the model to resolve follow-ups from history', async () => {
  const context = buildHistoryContext([
    { question: 'can you tell me next time the vikings play', answer: NEXT_VIKINGS },
  ]);
  assert.match(context, /resolve short follow-ups/);
  assert.match(context, /"they", "there", "next game"/);
  assert.match(context, /Only ask which team or topic the user means when this history truly does not name it/);

  const bodies = [];
  const groq = createGroqService({
    apiKey: 'groq-key',
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'They play the Commanders next.' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await groq.generateReply({ text: 'when is there next game', context });
  assert.match(bodies[0].messages[0].content, /resolve short follow-ups/);
  assert.match(bodies[0].messages[0].content, /User: can you tell me next time the vikings play/);
});
