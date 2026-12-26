import assert from 'node:assert/strict';
import test from 'node:test';

import { HELP_REPLY, isHelpRequest } from '../src/help.js';

test('help requests match commands and help questions', () => {
  const yes = [
    'help',
    'Help!',
    'commands',
    'show commands',
    'what are your commands',
    'What are the commands to open website',
    'what can you do',
    'What can you do?',
    'what can I ask you',
    'how do I use this bot',
    'can you help me',
  ];
  for (const text of yes) {
    assert.equal(isHelpRequest(text), true, `expected help for: ${text}`);
  }

  const no = [
    '',
    'hello',
    'help me write an email to bob',
    'what time is it',
    'open example.com',
    'search for current news',
  ];
  for (const text of no) {
    assert.equal(isHelpRequest(text), false, `expected no help for: ${text}`);
  }
});

test('help reply lists the real commands with example phrases', () => {
  assert.match(HELP_REPLY, /open example\.com/i);
  assert.match(HELP_REPLY, /open link 3/i);
  assert.match(HELP_REPLY, /"back"/i);
  assert.match(HELP_REPLY, /open a website/i);
  assert.match(HELP_REPLY, /search for Minneapolis weather/i);
  assert.match(HELP_REPLY, /current news/i);
  assert.match(HELP_REPLY, /play z100 chicago/i);
  assert.match(HELP_REPLY, /any unread mail/i);
  assert.match(HELP_REPLY, /delete the last email from alice/i);
  assert.match(HELP_REPLY, /add milk to my list/i);
  assert.match(HELP_REPLY, /show my list/i);
  assert.match(HELP_REPLY, /say that out loud/i);
  assert.match(HELP_REPLY, /what time is it/i);
  assert.ok(HELP_REPLY.length < 2000);
});
