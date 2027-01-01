import assert from 'node:assert/strict';
import test from 'node:test';

import { buildVersionReply, isVersionQuestion } from '../src/version.js';
import { runPhoneFastPath } from '../src/phone.js';

const FULL_SHA = '0ed9b6256890d03c134a2e6dc4bd509220b4f9d2';

test('version questions match the supported phrases only', () => {
  for (const text of [
    'what version are you',
    'what version',
    'what is the current update',
    "what's the latest update?",
    'what update are you on',
    'what changed in the last update',
    'What changed in the latest update?',
  ]) {
    assert.equal(isVersionQuestion(text), true, text);
  }
  for (const text of [
    '',
    'what time is it',
    'what changed in the weather',
    'update my calendar tomorrow',
  ]) {
    assert.equal(isVersionQuestion(text), false, text);
  }
});

test('version reply reads package.json and the Render commit', () => {
  const reply = buildVersionReply({
    packageInfo: {
      version: '1.19.3',
      latestChange:
        'The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
    },
    env: { RENDER_GIT_COMMIT: FULL_SHA },
  });
  assert.equal(
    reply,
    'CASE11 bot v1.19.3.\nLive on Render, commit 0ed9b62.\nLatest change: The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
  );
});

test('version reply says the version without a commit when none is set', () => {
  const reply = buildVersionReply({
    packageInfo: {
      version: '1.19.3',
      latestChange:
        'The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
    },
    env: {},
  });
  assert.equal(
    reply,
    'CASE11 bot v1.19.3.\nLatest change: The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
  );
  assert.doesNotMatch(reply, /commit/i);
});

test('phone fast path answers version questions as text only from the build', async () => {
  const saved = process.env.RENDER_GIT_COMMIT;
  process.env.RENDER_GIT_COMMIT = FULL_SHA;
  try {
    const outcome = await runPhoneFastPath({
      text: 'what version are you',
      source: 'phone',
      conversationKey: 'call-1',
    });
    assert.equal(outcome.handled, true);
    assert.equal(
      outcome.reply,
      'CASE11 bot v1.19.3.\nLive on Render, commit 0ed9b62.\nLatest change: The PC bridge now clicks the Messenger photo button and waits for the hidden file input. Picture conversations now find earlier pictures and the files the bot posted.',
    );
    assert.equal(outcome.image, undefined);
    assert.equal(outcome.blocks, undefined);

    const changed = await runPhoneFastPath({
      text: 'what changed in the last update',
      source: 'slack',
      conversationKey: 'D-1',
    });
    assert.equal(changed.handled, true);
    assert.match(changed.reply, /^CASE11 bot v1\.19\.3\./);
  } finally {
    if (saved === undefined) {
      delete process.env.RENDER_GIT_COMMIT;
    } else {
      process.env.RENDER_GIT_COMMIT = saved;
    }
  }
});
