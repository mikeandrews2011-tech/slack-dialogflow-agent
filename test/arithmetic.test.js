import assert from 'node:assert/strict';
import test from 'node:test';

import { parseArithmeticQuestion } from '../src/arithmetic.js';

test('plain arithmetic questions get a fast exact answer', () => {
  const cases = [
    ['what is 2 plus 2?', 'The answer is 4.'],
    ['what is 12 times 7?', 'The answer is 84.'],
    ['calculate 100 divided by 4', 'The answer is 25.'],
    ['what is 15 percent of 80', 'The answer is 12.'],
    ['what is (3 + 5) * 2', 'The answer is 16.'],
    ['what is 2 to the power of 3', 'The answer is 8.'],
  ];
  for (const [text, reply] of cases) {
    const result = parseArithmeticQuestion(text);
    assert.equal(result.matched, true, text);
    assert.equal(result.reply, reply, text);
  }
});

test('normal questions and unsafe expressions never match arithmetic', () => {
  for (const text of [
    'what is the capital of France?',
    'what is my favorite color?',
    'what is 5?',
    'what is the date 2026-12-29?',
    'delete all emails',
    'what is 1 divided by 0',
    'what is 2 +',
  ]) {
    assert.equal(parseArithmeticQuestion(text).matched, false, text);
  }
});
