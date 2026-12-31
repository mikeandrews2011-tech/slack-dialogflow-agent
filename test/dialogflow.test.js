import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDialogflowService,
  SPEAK_INTENT_NAME,
  stripSpeakPrefix,
  VOICE_SYNTH_TIMEOUT_MS,
} from '../src/dialogflow.js';

test('synthesizeVoice asks Dialogflow for agent-voice audio with outputAudioConfig', async () => {
  const requests = [];
  const audio = Buffer.from('ID3fake-mp3');
  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent(request) {
      requests.push(request);
      return [{ outputAudio: audio }];
    },
  };
  const service = createDialogflowService({
    projectId: 'demo-project',
    languageCode: 'en',
    client,
  });

  const clip = await service.synthesizeVoice('Hello there.');
  assert.equal(clip.mimeType, 'audio/mpeg');
  assert.equal(clip.filename, 'reply.mp3');
  assert.deepEqual(clip.audio, audio);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].queryInput.text.text,
    'speak this text: Hello there.',
  );
  assert.equal(requests[0].queryInput.text.languageCode, 'en');
  assert.deepEqual(requests[0].outputAudioConfig, {
    audioEncoding: 2,
    sampleRateHertz: 24000,
  });
  assert.equal(requests[0].outputAudioConfig.synthesizeSpeechConfig, undefined);
  assert.match(requests[0].session, /^projects\/demo-project\/agent\/sessions\/voice-synth-/);
});

test('synthesizeVoice returns null on failure, timeout, or empty text', async () => {
  const failing = createDialogflowService({
    projectId: 'demo-project',
    client: {
      projectAgentSessionPath(projectId, sessionId) {
        return `projects/${projectId}/agent/sessions/${sessionId}`;
      },
      async detectIntent() {
        throw new Error('mock Dialogflow outage');
      },
    },
  });
  assert.equal(await failing.synthesizeVoice('Hello.'), null);
  assert.equal(await failing.synthesizeVoice('   '), null);

  const silent = createDialogflowService({
    projectId: 'demo-project',
    client: {
      projectAgentSessionPath(projectId, sessionId) {
        return `projects/${projectId}/agent/sessions/${sessionId}`;
      },
      async detectIntent() {
        return [{ outputAudio: Buffer.alloc(0) }];
      },
    },
  });
  assert.equal(await silent.synthesizeVoice('Hello.'), null);

  const hanging = createDialogflowService({
    projectId: 'demo-project',
    client: {
      projectAgentSessionPath(projectId, sessionId) {
        return `projects/${projectId}/agent/sessions/${sessionId}`;
      },
      detectIntent() {
        return new Promise(() => {});
      },
    },
  });
  const startedAt = Date.now();
  assert.equal(await hanging.synthesizeVoice('Hello.', { timeoutMs: 30 }), null);
  assert.ok(Date.now() - startedAt < 1000);
  assert.ok(VOICE_SYNTH_TIMEOUT_MS >= 5000 && VOICE_SYNTH_TIMEOUT_MS <= 8000);
});

test('getContactAliases reads the contact entity once and caches it', async () => {
  const calls = [];
  const entityClient = {
    async listEntityTypes(request) {
      calls.push(request);
      return [
        [
          {
            displayName: 'contact',
            entities: [
              {
                value: 'Jeff Andrews',
                synonyms: ['Jeff', 'brother', '630-696-3304'],
              },
            ],
          },
        ],
      ];
    },
  };
  const service = createDialogflowService({
    projectId: 'demo-project',
    client: {
      projectAgentSessionPath(projectId, sessionId) {
        return `projects/${projectId}/agent/sessions/${sessionId}`;
      },
    },
    entityClient,
  });

  const aliases = await service.getContactAliases();
  assert.deepEqual(aliases, [
    { value: 'Jeff Andrews', synonyms: ['Jeff', 'brother', '630-696-3304'] },
  ]);
  assert.deepEqual(calls[0], {
    parent: 'projects/demo-project/agent',
    pageSize: 100,
  });
  await service.getContactAliases();
  assert.equal(calls.length, 1);
});

test('detectIntent marks its session as local for a short time', async () => {
  let current = Date.parse('2026-12-31T08:00:00Z');
  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent() {
      return [
        {
          queryResult: {
            fulfillmentText: 'Fallback.',
            fulfillmentMessages: [],
            intent: { displayName: 'Default Fallback Intent', isFallback: true },
            intentDetectionConfidence: 0.4,
          },
        },
      ];
    },
  };
  const service = createDialogflowService({
    projectId: 'slack-bot-518722',
    client,
    now: () => current,
  });

  assert.equal(service.isLocalSession('projects/slack-bot-518722/agent/sessions/abc'), false);
  await service.detectIntentDetailed({ sessionId: 'abc', text: 'im sending it to you' });
  assert.equal(service.isLocalSession('projects/slack-bot-518722/agent/sessions/abc'), true);
  assert.equal(service.isLocalSession('other'), false);

  current += 31 * 1000;
  assert.equal(service.isLocalSession('projects/slack-bot-518722/agent/sessions/abc'), false);
});

test('stripSpeakPrefix removes the trigger words and colon', () => {
  assert.equal(SPEAK_INTENT_NAME, 'Speak Text For Voice');
  assert.equal(stripSpeakPrefix('speak this text: Hello there.'), 'Hello there.');
  assert.equal(stripSpeakPrefix('Speak this text   Good morning'), 'Good morning');
  assert.equal(stripSpeakPrefix('speak this text'), '');
  assert.equal(stripSpeakPrefix('Plain words'), 'Plain words');
});

test('detectIntent sends the message and returns fulfillmentText', async () => {
  const requests = [];
  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent(request) {
      requests.push(request);
      return [
        {
          queryResult: {
            fulfillmentText: 'Hi from the mocked agent.',
            fulfillmentMessages: [],
          },
        },
      ];
    },
  };

  const service = createDialogflowService({
    projectId: 'demo-project',
    languageCode: 'en',
    client,
  });

  const reply = await service.detectIntent({
    sessionId: 'session-1',
    text: '  hello  ',
  });

  assert.equal(reply, 'Hi from the mocked agent.');
  assert.deepEqual(requests, [
    {
      session: 'projects/demo-project/agent/sessions/session-1',
      queryInput: {
        text: {
          text: 'hello',
          languageCode: 'en',
        },
      },
    },
  ]);
});

test('detectIntent reads fulfillmentMessages and has a safe default', async () => {
  let queryResult = {
    fulfillmentText: '',
    fulfillmentMessages: [
      { text: { text: ['Line one', 'Line two'] } },
      { text: { text: [''] } },
    ],
  };

  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent() {
      return [{ queryResult }];
    },
  };

  const service = createDialogflowService({
    projectId: 'demo-project',
    languageCode: 'en',
    client,
  });

  assert.equal(
    await service.detectIntent({ sessionId: 'session-1', text: 'hello' }),
    'Line one\nLine two',
  );

  queryResult = { fulfillmentText: '', fulfillmentMessages: [] };

  assert.equal(
    await service.detectIntent({ sessionId: 'session-1', text: 'hello' }),
    "I don't have a reply for that yet.",
  );
});

test('detectIntentDetailed marks the Default Fallback intent and low confidence', async () => {
  let queryResult = {
    fulfillmentText: 'Fallback text',
    intent: { displayName: 'Default Fallback Intent', isFallback: true },
    intentDetectionConfidence: 1,
  };

  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent() {
      return [{ queryResult }];
    },
  };

  const service = createDialogflowService({
    projectId: 'demo-project',
    languageCode: 'en',
    client,
  });

  let result = await service.detectIntentDetailed({
    sessionId: 'session-1',
    text: 'hello',
  });
  assert.equal(result.reply, 'Fallback text');
  assert.equal(result.isFallback, true);
  assert.equal(result.intentName, 'Default Fallback Intent');

  queryResult = {
    fulfillmentText: 'Low confidence reply',
    intent: { displayName: 'Help', isFallback: false },
    intentDetectionConfidence: 0.2,
  };
  result = await service.detectIntentDetailed({
    sessionId: 'session-1',
    text: 'something else',
  });
  assert.equal(result.reply, 'Low confidence reply');
  assert.equal(result.isFallback, true);
  assert.equal(result.confidence, 0.2);

  queryResult = {
    fulfillmentText: 'Hello!',
    intent: { displayName: 'Greeting', isFallback: false },
    intentDetectionConfidence: 0.98,
  };
  result = await service.detectIntentDetailed({
    sessionId: 'session-1',
    text: 'hi',
  });
  assert.equal(result.reply, 'Hello!');
  assert.equal(result.isFallback, false);
  assert.equal(result.intentName, 'Greeting');
});

test('detectIntentDetailed treats the Default Fallback text as a fallback', async () => {
  const client = {
    projectAgentSessionPath(projectId, sessionId) {
      return `projects/${projectId}/agent/sessions/${sessionId}`;
    },
    async detectIntent() {
      return [
        {
          queryResult: {
            fulfillmentText:
              'Sorry, I could not answer that right now. Please try again.',
            intent: { displayName: 'Chat Time Yesterday - How About', isFallback: false },
            intentDetectionConfidence: 1,
          },
        },
      ];
    },
  };
  const service = createDialogflowService({
    projectId: 'demo-project',
    languageCode: 'en',
    client,
  });
  const result = await service.detectIntentDetailed({
    sessionId: 'session-1',
    text: 'Read above',
  });
  assert.equal(result.isFallback, true);
});
