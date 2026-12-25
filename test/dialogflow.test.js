import assert from 'node:assert/strict';
import test from 'node:test';

import { createDialogflowService } from '../src/dialogflow.js';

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
