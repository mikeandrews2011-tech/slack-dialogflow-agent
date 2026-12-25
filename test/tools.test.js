import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createToolbox,
  createTodoStore,
  formatChicagoTime,
  TODO_MEMORY_NOTICE,
} from '../src/tools.js';

const silentLogger = { error() {}, warn() {} };

test('todo store adds, lists, and completes tasks for each user', () => {
  const store = createTodoStore();

  const first = store.add('U1', '  buy   milk ');
  store.add('U1', 'call mom');
  store.add('U2', 'file taxes');

  assert.equal(first.id, 1);
  assert.equal(first.text, 'buy milk');
  assert.deepEqual(store.list('U1'), [
    { id: 1, text: 'buy milk' },
    { id: 2, text: 'call mom' },
  ]);
  assert.deepEqual(store.list('U2'), [{ id: 1, text: 'file taxes' }]);

  assert.deepEqual(store.complete('U1', '2'), { id: 2, text: 'call mom' });
  assert.equal(store.complete('U1', 'milk')?.text, 'buy milk');
  assert.equal(store.complete('U1', 'milk'), null);
  assert.deepEqual(store.list('U1'), []);
  assert.deepEqual(store.list('U2'), [{ id: 1, text: 'file taxes' }]);
  assert.throws(() => store.add('U1', '   '), /required/);
});

test('time tool shows the current date and time in Chicago', async () => {
  const toolbox = createToolbox({
    now: () => new Date('2026-12-25T20:05:00Z'),
    logger: silentLogger,
  });

  const outcome = await toolbox.run('get_current_time', {}, {});

  assert.match(outcome.result, /December 25, 2026/);
  assert.match(outcome.result, /2:05 PM CST/);
  assert.match(outcome.result, /America\/Chicago|Chicago/);
  assert.match(formatChicagoTime(new Date('2026-07-04T17:00:00Z')), /CDT/);
});

test('todo tools use the Slack user id and add the memory notice', async () => {
  const toolbox = createToolbox({ logger: silentLogger });

  const added = await toolbox.run('add_todo', { task: 'buy milk' }, { userId: 'U1' });
  assert.match(added.result, /Added task 1: buy milk/);
  assert.equal(added.notice, TODO_MEMORY_NOTICE);

  const listed = await toolbox.run('list_todos', {}, { userId: 'U1' });
  assert.match(listed.result, /1\. buy milk/);
  assert.equal(listed.notice, TODO_MEMORY_NOTICE);

  const other = await toolbox.run('list_todos', {}, { userId: 'U2' });
  assert.equal(other.result, 'The list is empty.');

  const done = await toolbox.run('complete_todo', { task: 'milk' }, { userId: 'U1' });
  assert.equal(done.result, 'Marked done: buy milk');
  assert.equal(done.notice, undefined);

  const empty = await toolbox.run('list_todos', {}, { userId: 'U1' });
  assert.equal(empty.result, 'The list is empty.');
});

test('a tool failure or missing lookup returns plain text and does not throw', async () => {
  const toolbox = createToolbox({
    lookup: async () => {
      throw new Error('mock search outage');
    },
    logger: silentLogger,
  });

  const failed = await toolbox.run('web_lookup', { query: 'news today' }, {});
  assert.match(failed.result, /tool failed/i);

  const noLookup = createToolbox({ logger: silentLogger });
  const missing = await noLookup.run('web_lookup', { query: 'news today' }, {});
  assert.match(missing.result, /tool failed/i);

  const unknown = await toolbox.run('make_coffee', {}, {});
  assert.match(unknown.result, /Unknown tool/);
});
