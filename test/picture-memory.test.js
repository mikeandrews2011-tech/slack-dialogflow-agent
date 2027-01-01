import assert from 'node:assert/strict';
import test from 'node:test';

import { processSlackEvent, createConversationMemory } from '../src/bot.js';
import {
  isPictureFollowUpText,
  pictureContextFromHistory,
  resolvePictureFollowUp,
} from '../src/picture-memory.js';

const silentLogger = { error() {}, warn() {}, log() {} };

const HISTORY_ROWS = [
  {
    kind: 'chat',
    question: 'Send the bee bop picture to jeff',
    answer: 'Sent the picture to Jeff Andrews on Messenger.',
  },
  {
    kind: 'chat',
    question: "No it's already been made",
    answer: 'Sent the picture to Jeff Andrews on Messenger.',
  },
];

const POSTED_FILES = [
  {
    fileName: 'beebop_picture.png',
    fileId: 'F0D18ESFTEH',
  },
  {
    fileName: 'beebop_manly.png',
    fileId: 'F0D1E6M9MS6',
  },
];

test('picture follow-up phrases resolve the earlier picture and contact from chat history', () => {
  for (const phrase of [
    "No it's already been made",
    'Nope the one from before',
    'It is in chat',
    'Send the one from before to Jeff',
    'The picture of Bee Bop',
  ]) {
    assert.equal(isPictureFollowUpText(phrase), true, phrase);
  }
  for (const phrase of [
    "No it's already been made",
    'Nope the one from before',
    'It is in chat',
  ]) {
    const resolved = resolvePictureFollowUp(phrase, {
      rows: HISTORY_ROWS,
      files: POSTED_FILES,
    });
    assert.ok(resolved, phrase);
    assert.match(resolved.recipient, /jeff/i, phrase);
    assert.match(resolved.pictureName, /bee bop/i, phrase);
    assert.match(resolved.sendText, /^Send the bee bop picture to jeff$/i, phrase);
  }

  const explicit = resolvePictureFollowUp('Send the one from before to Jeff', {
    rows: HISTORY_ROWS,
    files: POSTED_FILES,
  });
  assert.equal(explicit.recipient, 'Jeff');
  assert.match(explicit.pictureName, /bee bop/i);

  const context = pictureContextFromHistory(HISTORY_ROWS, POSTED_FILES);
  assert.match(context.recipient, /jeff/i);
  assert.match(context.pictureName, /bee bop/i);
});

test('picture follow-up falls back to the newest bot posted file name and id', () => {
  const resolved = resolvePictureFollowUp('Send the one you posted to Jeff', {
    rows: [
      {
        kind: 'chat',
        question: 'Send that picture to Jeff',
        answer: 'The picture was not sent.',
      },
    ],
    files: POSTED_FILES,
  });
  assert.ok(resolved);
  assert.equal(resolved.recipient, 'Jeff');
  assert.equal(resolved.fileName, 'beebop_manly.png');
  assert.equal(resolved.fileId, 'F0D1E6M9MS6');
  assert.match(resolved.pictureName, /beebop manly/i);
});

test('the bot logs every posted Slack file with its file name and file id', async () => {
  const events = [];
  const uploads = [];
  const shared = {
    dialogflow: {
      async detectIntentDetailed() {
        return { reply: 'Fallback.', isFallback: true, intentName: '' };
      },
    },
    ai: { async generateReply() { return 'A spoken answer.'; } },
    memory: createConversationMemory(),
    postMessage: async () => {},
    uploadFile: async (file) => {
      uploads.push(file);
      return {
        ok: true,
        files: [{ id: 'F0D1E6M9MS6', name: file.filename }],
      };
    },
    speech: {
      async speak() {
        return {
          audio: Buffer.from('wav'),
          mimeType: 'audio/wav',
          filename: 'reply.wav',
        };
      },
    },
    eventLogger: { logEvent: (event) => events.push(event) },
    logger: silentLogger,
  };
  const dm = (text, id) => ({
    type: 'event_callback',
    team_id: 'T1',
    event_id: id,
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'UCPJ17CKW',
      text,
      ts: '1700000000.000100',
    },
  });

  await processSlackEvent(dm('what is the time?', 'Ev-post-1'), shared);
  await processSlackEvent(dm('say that out loud', 'Ev-post-2'), shared);

  assert.equal(uploads.length, 1);
  const posted = events.find((event) => event.kind === 'bot_posted_file');
  assert.ok(posted);
  assert.equal(posted.source, 'slack');
  assert.equal(posted.userId, 'UCPJ17CKW');
  assert.equal(posted.question, 'reply.wav');
  assert.equal(posted.answer, 'F0D1E6M9MS6');
  assert.equal(posted.meta.channel, 'D1');
  assert.equal(posted.meta.fileName, 'reply.wav');
  assert.equal(posted.meta.fileId, 'F0D1E6M9MS6');
  assert.equal(posted.meta.title, 'Voice reply');
});
