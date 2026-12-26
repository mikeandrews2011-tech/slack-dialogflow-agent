#!/usr/bin/env node
// Send one simulated Dialogflow phone webhook turn to a local or live server.
//
// Usage:
//   WEBHOOK_URL=https://your-host/dialogflow-webhook \
//   DIALOGFLOW_WEBHOOK_TOKEN=... \
//   node tools/phone-sim.mjs "what is the weather"
//
// It sends the same body shape that Google Telephony sends to
// POST /dialogflow-webhook and prints the JSON reply. No tokens are printed.

const url =
  process.env.WEBHOOK_URL ||
  `${process.env.BOT_BASE_URL || 'http://127.0.0.1:3000'}/dialogflow-webhook`;
const token = process.env.DIALOGFLOW_WEBHOOK_TOKEN || '';
const text = process.argv.slice(2).join(' ').trim() || 'what is the weather';
const session =
  process.env.PHONE_SESSION ||
  `projects/slack-bot-518722/agent/sessions/phone-sim-${Date.now()}`;

if (!token) {
  console.error('DIALOGFLOW_WEBHOOK_TOKEN is not set.');
  process.exit(1);
}

const body = {
  session,
  responseId: `phone-sim-${Date.now()}`,
  queryResult: {
    queryText: `phone: ${text}`,
    parameters: {},
    fulfillmentText: 'Fallback.',
    intent: { displayName: 'Default Fallback Intent', isFallback: true },
    intentDetectionConfidence: 1,
  },
  originalDetectIntentRequest: { source: 'GOOGLE_TELEPHONY' },
};

const startedAt = Date.now();
const response = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-webhook-token': token,
  },
  body: JSON.stringify(body),
});
const elapsed = Date.now() - startedAt;
const data = await response.json().catch(() => ({}));
console.log(`status: ${response.status} (${elapsed} ms)`);
console.log(JSON.stringify(data, null, 2));
