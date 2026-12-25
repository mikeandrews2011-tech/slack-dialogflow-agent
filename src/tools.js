export const CHICAGO_TIME_ZONE = 'America/Chicago';

export const TODO_MEMORY_NOTICE =
  'Note: the bot keeps your list in memory. It resets when the bot restarts.';

const MAX_TASKS_PER_USER = 50;
const MAX_USERS = 500;
const MAX_TASK_CHARS = 200;

/**
 * Small in-memory to-do list for each Slack user. It is per-process and bounded.
 */
export function createTodoStore({
  maxTasksPerUser = MAX_TASKS_PER_USER,
  maxUsers = MAX_USERS,
} = {}) {
  const users = new Map();

  function getState(userId, create = false) {
    if (!userId) {
      return null;
    }

    let state = users.get(userId);
    if (!state) {
      if (!create) {
        return null;
      }

      state = { tasks: [], nextId: 1 };
      users.set(userId, state);
      while (users.size > maxUsers) {
        users.delete(users.keys().next().value);
      }
      return state;
    }

    // Move the user to the end so the oldest user is removed first.
    users.delete(userId);
    users.set(userId, state);
    return state;
  }

  return {
    add(userId, text) {
      const value = String(text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_TASK_CHARS);
      if (!userId || !value) {
        throw new Error('A user and a task are required.');
      }

      const state = getState(userId, true);
      if (state.tasks.length >= maxTasksPerUser) {
        throw new Error('The to-do list is full.');
      }

      const task = { id: state.nextId++, text: value };
      state.tasks.push(task);
      return { ...task };
    },

    list(userId) {
      const state = getState(userId);
      if (!state) {
        return [];
      }

      return state.tasks.map((task) => ({ ...task }));
    },

    complete(userId, query) {
      const state = getState(userId);
      if (!state) {
        return null;
      }

      const q = String(query ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      if (!q) {
        return null;
      }

      let task = null;
      if (/^\d+$/.test(q)) {
        task = state.tasks.find((item) => item.id === Number(q));
      }
      if (!task) {
        task = state.tasks.find((item) => item.text.toLowerCase() === q);
      }
      if (!task) {
        task = state.tasks.find(
          (item) =>
            item.text.toLowerCase().includes(q) ||
            q.includes(item.text.toLowerCase()),
        );
      }
      if (!task) {
        return null;
      }

      state.tasks = state.tasks.filter((item) => item !== task);
      return { ...task };
    },
  };
}

export function formatChicagoTime(date = new Date(), timeZone = CHICAGO_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

const TOOL_DECLARATIONS = [
  {
    name: 'web_lookup',
    description:
      'Look up current or factual information on the web with Google Search. Use this for news, weather, prices, sports, recent events, or facts you are not sure about.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'A short search question, in plain words.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'add_todo',
    description: 'Add one task to the Slack user to-do list.',
    parameters: {
      type: 'OBJECT',
      properties: {
        task: {
          type: 'STRING',
          description: 'The task to add, in a few words.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_todos',
    description: 'List the open tasks on the Slack user to-do list.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'complete_todo',
    description: 'Mark one task on the Slack user to-do list as done.',
    parameters: {
      type: 'OBJECT',
      properties: {
        task: {
          type: 'STRING',
          description:
            'The task number from the list, or words from the task text.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'get_current_time',
    description:
      'Get the current date and time in America/Chicago (Chicago time).',
    parameters: { type: 'OBJECT', properties: {} },
  },
];

/**
 * Tool declarations and a safe runner for the AI model. A tool error becomes a
 * plain text result so the model can still answer the user.
 */
export function createToolbox({
  todoStore = createTodoStore(),
  lookup,
  now = () => new Date(),
  timeZone = CHICAGO_TIME_ZONE,
  logger = console,
} = {}) {
  async function execute(name, args, context) {
    const userId = context?.userId;

    switch (name) {
      case 'web_lookup': {
        if (typeof lookup !== 'function') {
          throw new Error('Web lookup is not configured.');
        }
        const query = String(args?.query ?? '').trim();
        if (!query) {
          throw new Error('A search question is required.');
        }
        const result = await lookup(query);
        return { result: String(result ?? '').trim() || 'No search result.' };
      }

      case 'get_current_time': {
        const formatted = formatChicagoTime(now(), timeZone);
        return {
          result: `The current date and time in Chicago is ${formatted}.`,
        };
      }

      case 'add_todo': {
        if (!userId) {
          throw new Error('A Slack user ID is required.');
        }
        const task = todoStore.add(userId, args?.task);
        return {
          result: `Added task ${task.id}: ${task.text}`,
          notice: TODO_MEMORY_NOTICE,
        };
      }

      case 'list_todos': {
        if (!userId) {
          throw new Error('A Slack user ID is required.');
        }
        const tasks = todoStore.list(userId);
        const result =
          tasks.length > 0
            ? tasks.map((task) => `${task.id}. ${task.text}`).join('\n')
            : 'The list is empty.';
        return { result, notice: TODO_MEMORY_NOTICE };
      }

      case 'complete_todo': {
        if (!userId) {
          throw new Error('A Slack user ID is required.');
        }
        const task = todoStore.complete(userId, args?.task);
        return {
          result: task
            ? `Marked done: ${task.text}`
            : 'No open task matches that.',
        };
      }

      default:
        return { result: `Unknown tool: ${name}.` };
    }
  }

  return {
    declarations: TOOL_DECLARATIONS,

    async run(name, args, context = {}) {
      try {
        return await execute(name, args, context);
      } catch (error) {
        logger.error('Tool %s failed: %s', name, error?.message ?? error);
        return {
          result:
            'The tool failed. Tell the user plainly that you could not do that right now.',
        };
      }
    },
  };
}
