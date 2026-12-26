import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import {
  formatStationResults,
  IHEART_HOME_URL,
  lookupIheartStations,
  STATION_EMPTY_QUERY_REPLY,
  STATION_SEARCH_FAILED_REPLY,
} from './radio.js';
import { createWebBrowser } from './web.js';

export const CHICAGO_TIME_ZONE = 'America/Chicago';

export const TODO_MEMORY_NOTICE =
  'Note: the bot keeps your list in memory. It resets when the bot restarts.';

const MAX_TASKS_PER_USER = 50;
const MAX_USERS = 500;
const MAX_TASK_CHARS = 200;
const MAX_LIST_MEMORY = 500;
const PENDING_TTL_MS = 10 * 60 * 1000;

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

/**
 * Short in-memory pending actions that need a clear "yes" before they run.
 * Use one key per DM or channel thread. Items expire and the store is bounded.
 */
export function createPendingActions({
  ttlMs = PENDING_TTL_MS,
  max = 50,
  now = () => Date.now(),
} = {}) {
  const items = new Map();

  function prune() {
    const current = now();
    for (const [key, item] of items) {
      if (current - item.createdAt > ttlMs) {
        items.delete(key);
      }
    }
  }

  return {
    set(key, action) {
      if (!key) {
        return;
      }
      prune();
      items.delete(key);
      items.set(key, { ...action, createdAt: now() });
      while (items.size > max) {
        items.delete(items.keys().next().value);
      }
    },

    get(key) {
      if (!key) {
        return null;
      }
      prune();
      return items.get(key) ?? null;
    },

    clear(key) {
      items.delete(key);
    },
  };
}

const YES_REPLIES = new Set([
  'yes',
  'yep',
  'yeah',
  'yup',
  'yea',
  'ok',
  'okay',
  'sure',
  'send',
  'send it',
  'send it now',
  'do it',
  'go ahead',
  'go for it',
  'confirm',
  'confirmed',
  'yes please',
  'yes send it',
  'yes do it',
  'please send it',
  'please do',
  'ok send it',
  'okay send it',
  'yes add it',
  'yes delete it',
  'delete it',
  'trash it',
  'yes trash it',
  'yes move it to trash',
  'confirm delete',
]);

const NO_REPLIES = new Set([
  'no',
  'nope',
  'nah',
  'no thanks',
  'no thank you',
  'cancel',
  'cancel it',
  'stop',
  'do not',
  'do not send',
  'do not send it',
  'do not add',
  'do not add it',
  'do not delete',
  'do not delete it',
  'do not trash',
  'do not trash it',
  'don t delete',
  'don t delete it',
  'keep it',
  'don t',
  'don t send',
  'don t send it',
  'don t add',
  'don t add it',
  'never mind',
  'nevermind',
]);

function normalizeReply(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getZonedParts(date, timeZone = CHICAGO_TIME_ZONE) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = Number(part.value);
    }
  }
  return parts;
}

function getOffsetMs(date, timeZone = CHICAGO_TIME_ZONE) {
  const p = getZonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const wholeSeconds = date.getTime() - date.getMilliseconds();
  return asUtc - wholeSeconds;
}

export function zonedTimeToUtc(
  year,
  month,
  day,
  hour = 0,
  minute = 0,
  second = 0,
  timeZone = CHICAGO_TIME_ZONE,
) {
  const base = Date.UTC(year, month - 1, day, hour, minute, second);
  let result = base;
  for (let i = 0; i < 2; i += 1) {
    const offset = getOffsetMs(new Date(result), timeZone);
    result = base - offset;
  }
  return new Date(result);
}

export function chicagoDayStart(nowDate = new Date(), daysAhead = 0) {
  const p = getZonedParts(nowDate, CHICAGO_TIME_ZONE);
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day + daysAhead));
  return zonedTimeToUtc(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
  );
}

export function parseChicagoDateTime(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  const text = String(value ?? '').trim();
  if (!text) {
    return null;
  }

  const dateOnly = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    return zonedTimeToUtc(Number(dateOnly[1]), month, day, 9, 0);
  }

  const local = text.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/,
  );
  if (local) {
    const month = Number(local[2]);
    const day = Number(local[3]);
    const hour = Number(local[4]);
    const minute = Number(local[5]);
    const second = Number(local[6] ?? 0);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }
    return zonedTimeToUtc(
      Number(local[1]),
      month,
      day,
      hour,
      minute,
      second,
    );
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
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

function formatChicagoCompact(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TIME_ZONE,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function formatChicagoTimeOnly(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function formatChicagoDate(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: CHICAGO_TIME_ZONE,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
}

function chicagoDayKey(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CHICAGO_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function collapse(text, max = 120) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function headerValue(headers, name) {
  const target = name.toLowerCase();
  const item = (headers ?? []).find(
    (header) => String(header?.name ?? '').toLowerCase() === target,
  );
  return typeof item?.value === 'string' ? item.value.trim() : '';
}

function shortSender(from) {
  const raw = String(from ?? '').trim();
  if (!raw) {
    return 'Unknown sender';
  }
  const match = raw.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/);
  const name = match?.[1]?.trim();
  return name || raw.replace(/^<|>$/g, '') || 'Unknown sender';
}

function formatMailDate(value) {
  if (!value) {
    return '';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return collapse(value, 40);
  }
  return formatChicagoCompact(date);
}

function extractGmailBody(payload) {
  const parts = [];
  const walk = (part) => {
    if (!part) {
      return;
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
    const mime = String(part.mimeType ?? '').toLowerCase();
    const data = part.body?.data;
    if (typeof data === 'string' && data) {
      if (mime === 'text/plain' || mime === 'text/html') {
        parts.push({ mime, data });
      }
    }
  };
  walk(payload);

  const chosen =
    parts.find((part) => part.mime === 'text/plain') ??
    parts.find((part) => part.mime === 'text/html');
  if (!chosen) {
    return '';
  }

  let text = Buffer.from(chosen.data, 'base64url').toString('utf8');
  if (chosen.mime === 'text/html') {
    text = text
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
  }

  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatCalendarEvent(event) {
  const title = String(event?.summary ?? '').trim() || '(no title)';
  const startRaw = event?.start?.dateTime ?? event?.start?.date;
  const endRaw = event?.end?.dateTime ?? event?.end?.date;

  if (typeof event?.start?.date === 'string' && !event?.start?.dateTime) {
    return `${event.start.date} (all day): ${title}`;
  }

  const start = new Date(startRaw);
  if (Number.isNaN(start.getTime())) {
    return `${title} (time unknown)`;
  }

  const startText = formatChicagoCompact(start);
  const end = endRaw ? new Date(endRaw) : null;
  if (end && !Number.isNaN(end.getTime())) {
    const endText =
      chicagoDayKey(start) === chicagoDayKey(end)
        ? formatChicagoTimeOnly(end)
        : formatChicagoCompact(end);
    return `${startText} to ${endText}: ${title}`;
  }

  return `${startText}: ${title}`;
}

function fileTypeLabel(mimeType) {
  const mime = String(mimeType ?? '');
  if (mime === 'application/vnd.google-apps.document') {
    return 'Google Doc';
  }
  if (mime === 'application/vnd.google-apps.spreadsheet') {
    return 'Google Sheet';
  }
  if (mime === 'application/vnd.google-apps.presentation') {
    return 'Google Slides';
  }
  if (mime === 'application/vnd.google-apps.folder') {
    return 'Folder';
  }
  if (mime === 'application/pdf') {
    return 'PDF';
  }
  if (mime.startsWith('image/')) {
    return 'Image';
  }
  if (mime.startsWith('video/')) {
    return 'Video';
  }
  if (mime.startsWith('audio/')) {
    return 'Audio';
  }
  return mime ? collapse(mime.split('/').pop(), 20) : 'File';
}

function formatDriveDate(value) {
  if (!value) {
    return 'unknown date';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'unknown date' : formatChicagoDate(date);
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
      'Get the current date and time in America/Chicago (Minneapolis time).',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'web_open',
    description:
      'Open a web page and return its title, a short summary, and a numbered list of links. Use for "open example.com" or "go to news.ycombinator.com" with url. Use for "open link 3" with link_number. When the user says "open a website" with no address, call it with no url to open https://www.iheart.com. The page history is kept in memory per Slack conversation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: {
          type: 'STRING',
          description:
            'Web address to open, for example example.com or https://example.com/page.',
        },
        link_number: {
          type: 'NUMBER',
          description:
            'Number from the link list on the current page, for example 3.',
        },
      },
    },
  },
  {
    name: 'web_back',
    description:
      'Go back to the previous web page in this Slack conversation and show it again.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'iheart_station',
    description:
      'Find iHeartRadio stations and return tappable Slack links with the station name, city, and frequency. Use for "play z100 chicago" or "iheart z100". Pass the station name, call sign, or city as the query.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description:
            'Station name, call sign, or city, for example z100 chicago or WHTZ.',
        },
      },
      required: ['query'],
    },
  },
];

const GOOGLE_TOOL_DECLARATIONS = [
  {
    name: 'mail_unread',
    description:
      'Get the count of unread Gmail and the latest 5 unread messages with sender, subject, and a one-line summary.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'mail_search',
    description:
      'Search Gmail with words or a Gmail query such as from:boss, invoice, or newer_than:7d. Return up to 5 short results.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Words to find or a Gmail search query.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'mail_read',
    description:
      'Read one email. Pass the message id from the last mail list, or its list number such as 1.',
    parameters: {
      type: 'OBJECT',
      properties: {
        id: {
          type: 'STRING',
          description: 'Message id from the last list, or its number such as 1.',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'mail_send',
    description:
      'Draft a plain-text email. It does not send. It returns the exact draft with "say yes to send" so the user can confirm. Use only after the user gives to, subject, and body.',
    parameters: {
      type: 'OBJECT',
      properties: {
        to: { type: 'STRING', description: 'Recipient email address.' },
        subject: { type: 'STRING', description: 'Email subject.' },
        body: { type: 'STRING', description: 'Plain-text email body.' },
      },
      required: ['to', 'subject', 'body'],
    },
  },
  {
    name: 'mail_delete',
    description:
      'Draft moving one Gmail message to Trash. It does not delete yet. It returns the sender and subject with "say yes to move it to Trash" so the user can confirm. Pass id from the last mail list or its number, or query words (add latest true for the newest match). If several match and latest is not true, it asks which one.',
    parameters: {
      type: 'OBJECT',
      properties: {
        id: {
          type: 'STRING',
          description: 'Message id from the last list, or its number such as 1.',
        },
        query: {
          type: 'STRING',
          description:
            'Gmail search words or query, for example from:alice or invoice.',
        },
        latest: {
          type: 'BOOLEAN',
          description: 'True to pick only the newest match.',
        },
      },
    },
  },
  {
    name: 'cal_today',
    description: "List today's calendar events with title and Minneapolis time.",
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'cal_upcoming',
    description:
      'List calendar events for the next 7 days with title and Minneapolis time.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'cal_add',
    description:
      'Draft a calendar event. It does not add. It returns the exact draft with "say yes to add" so the user can confirm. Use Minneapolis local time like 2026-12-26T15:00.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Event title.' },
        start: {
          type: 'STRING',
          description:
            'Start time in Minneapolis, ISO 8601, for example 2026-12-26T15:00.',
        },
        end: {
          type: 'STRING',
          description:
            'End time in Minneapolis, ISO 8601. Optional when duration_minutes is given.',
        },
        duration_minutes: {
          type: 'NUMBER',
          description: 'Length in minutes when no end time is given.',
        },
        description: {
          type: 'STRING',
          description: 'Optional event notes.',
        },
      },
      required: ['title', 'start'],
    },
  },
  {
    name: 'drive_search',
    description:
      'Find Google Drive files by name or words. Return up to 5 files with name, type, modified date, and id.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'File name or words to find.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'sheet_read',
    description:
      'Read the first rows of a Google Sheet. Pass a spreadsheet name or ID if the user names one.',
    parameters: {
      type: 'OBJECT',
      properties: {
        spreadsheet: {
          type: 'STRING',
          description:
            'Spreadsheet name or ID. Optional after the user names one.',
        },
        sheet: {
          type: 'STRING',
          description: 'Optional tab name.',
        },
      },
    },
  },
  {
    name: 'sheet_append',
    description:
      'Add one row to the bottom of a Google Sheet. Pass a spreadsheet name or ID if the user names one.',
    parameters: {
      type: 'OBJECT',
      properties: {
        spreadsheet: {
          type: 'STRING',
          description:
            'Spreadsheet name or ID. Optional after the user names one.',
        },
        sheet: {
          type: 'STRING',
          description: 'Optional tab name.',
        },
        row: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'The cells of the new row, in order.',
        },
      },
      required: ['row'],
    },
  },
];

function contextKey(context) {
  return context?.conversationKey || context?.userId || '';
}

function rememberInMap(map, key, value, max = MAX_LIST_MEMORY) {
  if (!key) {
    return;
  }
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    map.delete(map.keys().next().value);
  }
}

function parseRowValues(input) {
  if (Array.isArray(input)) {
    return input
      .map((value) => String(value ?? '').trim().slice(0, 200))
      .slice(0, 30);
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((value) => value.trim().slice(0, 200))
      .slice(0, 30);
  }
  return [];
}

/**
 * Tool declarations and a safe runner for the AI model. A tool error becomes a
 * plain text result so the model can still answer the user.
 */
export function createToolbox({
  todoStore = createTodoStore(),
  pendingActions = createPendingActions(),
  lookup,
  browser = createWebBrowser(),
  iheartSearch = lookupIheartStations,
  google,
  now = () => new Date(),
  timeZone = CHICAGO_TIME_ZONE,
  eventLogger,
  logger = console,
} = {}) {
  const lastMailIds = new Map();
  const spreadsheets = new Map();

  // Email rows keep only the action and short details, never full bodies.
  function logEmail(action, details, ok = true, error, userId) {
    if (typeof eventLogger?.logEvent !== 'function') {
      return;
    }
    try {
      eventLogger.logEvent({
        kind: 'email_action',
        source: 'tool',
        userId: userId ?? details?.userId,
        question: action,
        intent: action,
        ok,
        error: error ? String(error?.message ?? error).slice(0, 200) : undefined,
        meta: {
          action,
          ...(details?.query ? { query: details.query } : {}),
          ...(details?.id ? { id: details.id } : {}),
          ...(details?.to ? { to: details.to } : {}),
          ...(details?.subject
            ? { subject: String(details.subject).slice(0, 120) }
            : {}),
          ...(details?.count !== undefined ? { count: details.count } : {}),
        },
      });
    } catch {
      // Logging must never break a tool result.
    }
  }

  function ensureGoogle() {
    if (!google || !google.configured) {
      const error = new Error('Google is not connected.');
      error.userMessage = GOOGLE_NOT_CONNECTED_REPLY;
      throw error;
    }
    return google;
  }

  async function describeMessage(id) {
    const data = await google.getMessageMetadata(id);
    const headers = data?.payload?.headers ?? [];
    return {
      id,
      from: shortSender(headerValue(headers, 'From')),
      subject: headerValue(headers, 'Subject') || '(no subject)',
      date: formatMailDate(headerValue(headers, 'Date')),
      summary: collapse(data?.snippet ?? '', 120),
    };
  }

  async function mailListLines(ids) {
    const items = await Promise.all(ids.map((id) => describeMessage(id)));
    return items.map(
      (item, index) =>
        `${index + 1}. ${item.from} — "${item.subject}" — ${item.date} — ${item.summary} (id: ${item.id})`,
    );
  }

  async function resolveSpreadsheet(userId, nameArg) {
    const name = String(nameArg ?? '').trim();
    const memoryKey = userId || 'shared';

    if (!name) {
      const saved = spreadsheets.get(memoryKey);
      if (saved) {
        return { info: saved };
      }
      return {
        question: 'Which spreadsheet should I use? Give me its name or ID.',
      };
    }

    const info = await ensureGoogle().findSpreadsheet({ name });
    if (!info) {
      return {
        question: `I could not find a spreadsheet named "${collapse(name, 80)}". Give its name or ID.`,
      };
    }

    rememberInMap(spreadsheets, memoryKey, info);
    return { info };
  }

  async function handleConfirmation({ conversationKey, userId, text } = {}) {
    const key = conversationKey || userId;
    if (!key) {
      return null;
    }

    const pending = pendingActions.get(key);
    if (!pending) {
      return null;
    }

    const reply = normalizeReply(text);

    if (YES_REPLIES.has(reply)) {
      pendingActions.clear(key);
      try {
        if (pending.kind === 'mail_send') {
          try {
            await ensureGoogle().sendMessage(pending.args);
          } catch (error) {
            logEmail('mail_send', { to: pending.args.to, subject: pending.args.subject }, false, error, userId);
            throw error;
          }
          logEmail('mail_send', { to: pending.args.to, subject: pending.args.subject }, true, null, userId);
          return {
            handled: true,
            reply: `Email sent to ${pending.args.to}.`,
          };
        }
        if (pending.kind === 'cal_add') {
          await ensureGoogle().createCalendarEvent(pending.args);
          return {
            handled: true,
            reply: `Added to calendar: ${pending.summary}.`,
          };
        }
        if (pending.kind === 'mail_delete') {
          try {
            await ensureGoogle().trashMessage(pending.args.id);
          } catch (error) {
            logEmail('mail_delete', { id: pending.args.id, subject: pending.args.subject }, false, error, userId);
            throw error;
          }
          logEmail('mail_delete', { id: pending.args.id, subject: pending.args.subject }, true, null, userId);
          for (const [listKey, ids] of lastMailIds) {
            const next = ids.filter((id) => id !== pending.args.id);
            if (next.length > 0) {
              lastMailIds.set(listKey, next);
            } else {
              lastMailIds.delete(listKey);
            }
          }
          return {
            handled: true,
            reply: `Moved to Trash: "${pending.args.subject}" from ${pending.args.from}. You can restore it from Trash.`,
          };
        }
      } catch (error) {
        if (typeof error?.userMessage === 'string') {
          return { handled: true, reply: error.userMessage };
        }
        logger.error(
          'Confirmed action failed: %s',
          error?.message ?? error,
        );
        return {
          handled: true,
          reply: 'Sorry, I could not finish that right now. Please try again.',
        };
      }
    }

    if (NO_REPLIES.has(reply)) {
      pendingActions.clear(key);
      return {
        handled: true,
        reply:
          pending.kind === 'cal_add'
            ? 'Okay, I did not add it.'
            : pending.kind === 'mail_delete'
              ? 'Okay, I did not delete it.'
              : 'Okay, I did not send it.',
      };
    }

    // Any other message drops the pending action and is handled as a new request.
    pendingActions.clear(key);
    return { handled: false };
  }

  async function execute(name, args, context) {
    const userId = context?.userId;
    const key = contextKey(context);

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
          result: `The current date and time in Minneapolis is ${formatted}.`,
        };
      }

      case 'web_open': {
        const url = typeof args?.url === 'string' ? args.url.trim() : '';
        const rawLink = args?.link_number ?? args?.link ?? args?.number;
        const hasLink =
          rawLink !== undefined && rawLink !== null && rawLink !== '';
        // "open a website" with no address opens iHeartRadio by default.
        const targetUrl = url || (hasLink ? '' : IHEART_HOME_URL);
        const sessionKey = `${userId || 'user'}:${context?.conversationKey || userId || 'chat'}`;
        const result = await browser.open({
          key: sessionKey,
          url: targetUrl,
          link: hasLink ? rawLink : undefined,
        });
        return { result, direct: true };
      }

      case 'web_back': {
        const sessionKey = `${userId || 'user'}:${context?.conversationKey || userId || 'chat'}`;
        const result = await browser.back({ key: sessionKey });
        return { result, direct: true };
      }

      case 'iheart_station': {
        const query = String(args?.query ?? '').trim();
        if (!query) {
          return { result: STATION_EMPTY_QUERY_REPLY, direct: true };
        }
        let stations;
        try {
          stations = await iheartSearch(query);
        } catch (error) {
          logger.warn?.(
            'iHeart station lookup failed: %s',
            error?.message ?? error,
          );
          return { result: STATION_SEARCH_FAILED_REPLY, direct: true };
        }
        return { result: formatStationResults(stations), direct: true };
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

      case 'mail_unread': {
        ensureGoogle();
        const list = await google.listMessages({
          query: 'is:unread',
          maxResults: 5,
        });
        const ids = (list?.messages ?? [])
          .map((item) => item?.id)
          .filter(Boolean);
        const estimate = Number(list?.resultSizeEstimate);
        const count = Math.max(
          Number.isFinite(estimate) ? estimate : 0,
          ids.length,
        );
        if (ids.length === 0) {
          return { result: `Unread: ${count}. No unread mail.` };
        }
        rememberInMap(lastMailIds, key, ids);
        const lines = await mailListLines(ids);
        return {
          result: `Unread: ${count}\n${lines.join('\n')}`,
        };
      }

      case 'mail_search': {
        ensureGoogle();
        const query = String(args?.query ?? '').trim();
        if (!query) {
          return {
            result: 'Tell me what to search for in Gmail.',
            direct: true,
          };
        }
        const list = await google.listMessages({ query, maxResults: 5 });
        const ids = (list?.messages ?? [])
          .map((item) => item?.id)
          .filter(Boolean);
        if (ids.length === 0) {
          return {
            result: `No mail matches "${collapse(query, 80)}".`,
            direct: true,
          };
        }
        rememberInMap(lastMailIds, key, ids);
        const lines = await mailListLines(ids);
        return {
          result: `Mail matches for "${collapse(query, 80)}":\n${lines.join('\n')}`,
        };
      }

      case 'mail_read': {
        ensureGoogle();
        const rawId = String(args?.id ?? '').trim();
        let id = rawId;
        if (/^[1-9]\d?$/.test(rawId)) {
          const list = lastMailIds.get(key) ?? [];
          if (list[Number(rawId) - 1]) {
            id = list[Number(rawId) - 1];
          }
        }
        if (!id) {
          return {
            result:
              'Give me a message number from the last list, or ask me to search first.',
            direct: true,
          };
        }

        const data = await google.getMessage(id);
        const headers = data?.payload?.headers ?? [];
        const from = headerValue(headers, 'From') || 'Unknown sender';
        const subject =
          headerValue(headers, 'Subject') || '(no subject)';
        const dateRaw = headerValue(headers, 'Date');
        const bodyText =
          extractGmailBody(data?.payload) ||
          collapse(data?.snippet ?? '', 500);
        const trimmed =
          bodyText.length > 1500
            ? `${bodyText.slice(0, 1500).trimEnd()}…`
            : bodyText;

        return {
          result: `From: ${from}\nSubject: ${subject}\nDate: ${formatMailDate(dateRaw) || dateRaw}\n\n${trimmed || '(no text body)'}`,
        };
      }

      case 'mail_send': {
        ensureGoogle();
        const to = collapse(args?.to, 200);
        const subject = collapse(args?.subject, 200);
        const body = String(args?.body ?? '').trim().slice(0, 4000);
        if (!to || !to.includes('@') || !subject || !body) {
          return {
            result:
              'I need a recipient email, a subject, and a body to draft the email.',
            direct: true,
          };
        }

        if (key) {
          pendingActions.set(key, {
            kind: 'mail_send',
            args: { to, subject, body },
          });
        }

        return {
          result: `Draft email:\nTo: ${to}\nSubject: ${subject}\nBody: ${body}\n\nIf this is right, say yes to send.`,
          direct: true,
        };
      }

      case 'mail_delete': {
        ensureGoogle();
        const rawId = String(args?.id ?? '').trim();

        const draft = (info) => {
          if (key) {
            pendingActions.set(key, {
              kind: 'mail_delete',
              args: { id: info.id, from: info.from, subject: info.subject },
            });
          }
          return {
            result: `Draft delete:\nFrom: ${info.from}\nSubject: ${info.subject}${info.date ? `\nDate: ${info.date}` : ''}\n\nIf this is right, say yes to move it to Trash. You can restore it from Trash.`,
            direct: true,
          };
        };

        if (rawId) {
          let id = rawId;
          if (/^[1-9]\d?$/.test(rawId)) {
            const list = lastMailIds.get(key) ?? [];
            if (list[Number(rawId) - 1]) {
              id = list[Number(rawId) - 1];
            }
          }
          return draft(await describeMessage(id));
        }

        const query = String(args?.query ?? '').trim();
        const wantLatest =
          args?.latest === true || String(args?.latest).toLowerCase() === 'true';

        if (query || wantLatest) {
          const list = await google.listMessages({
            query: query || 'in:inbox',
            maxResults: 5,
          });
          const ids = (list?.messages ?? [])
            .map((item) => item?.id)
            .filter(Boolean);
          if (ids.length === 0) {
            return {
              result: query
                ? `No mail matches "${collapse(query, 80)}".`
                : 'No mail in the inbox.',
              direct: true,
            };
          }
          rememberInMap(lastMailIds, key, ids);
          if (wantLatest || ids.length === 1) {
            return draft(await describeMessage(ids[0]));
          }
          const lines = await mailListLines(ids);
          return {
            result: `I found ${ids.length} emails:\n${lines.join('\n')}\n\nWhich one should I delete? Give me the number.`,
            direct: true,
          };
        }

        // No id or query: use the last mail list from this conversation.
        const list = lastMailIds.get(key) ?? [];
        if (list.length === 1) {
          return draft(await describeMessage(list[0]));
        }
        if (list.length > 1) {
          const lines = await mailListLines(list);
          return {
            result: `Which email should I delete? Give me the number from the last list:\n${lines.join('\n')}`,
            direct: true,
          };
        }
        return {
          result:
            'Tell me which email to delete: the sender, the subject, or the number from the last list.',
          direct: true,
        };
      }

      case 'cal_today': {
        ensureGoogle();
        const nowDate = now();
        const data = await google.listCalendarEvents({
          timeMin: chicagoDayStart(nowDate, 0),
          timeMax: chicagoDayStart(nowDate, 1),
        });
        const events = (data?.items ?? []).filter(
          (event) => event?.status !== 'cancelled',
        );
        if (events.length === 0) {
          return { result: 'No events today.' };
        }
        return {
          result: `Today in Minneapolis:\n${events
            .slice(0, 15)
            .map((event) => `- ${formatCalendarEvent(event)}`)
            .join('\n')}`,
        };
      }

      case 'cal_upcoming': {
        ensureGoogle();
        const nowDate = now();
        const data = await google.listCalendarEvents({
          timeMin: nowDate,
          timeMax: chicagoDayStart(nowDate, 7),
        });
        const events = (data?.items ?? []).filter(
          (event) => event?.status !== 'cancelled',
        );
        if (events.length === 0) {
          return { result: 'No events in the next 7 days.' };
        }
        return {
          result: `Next 7 days in Minneapolis:\n${events
            .slice(0, 15)
            .map((event) => `- ${formatCalendarEvent(event)}`)
            .join('\n')}`,
        };
      }

      case 'cal_add': {
        ensureGoogle();
        const title = collapse(args?.title, 200);
        const start = parseChicagoDateTime(args?.start);
        if (!title || !start) {
          return {
            result:
              'I need a title and a start time in Minneapolis time to draft the event.',
            direct: true,
          };
        }

        let end = parseChicagoDateTime(args?.end);
        if (!end) {
          const minutes = Number(args?.duration_minutes);
          const length =
            Number.isFinite(minutes) && minutes > 0
              ? Math.min(minutes, 24 * 60)
              : 60;
          end = new Date(start.getTime() + length * 60000);
        }
        if (end.getTime() <= start.getTime()) {
          return {
            result: 'The end time must be after the start time.',
            direct: true,
          };
        }

        const description = String(args?.description ?? '')
          .trim()
          .slice(0, 1000);
        const startText = formatChicagoTime(start);
        const endText = formatChicagoTime(end);
        const summary = `${title}, ${formatChicagoCompact(start)}`;

        if (key) {
          pendingActions.set(key, {
            kind: 'cal_add',
            args: { title, start, end, description },
            summary,
          });
        }

        return {
          result: `Draft event:\nTitle: ${title}\nStart: ${startText}\nEnd: ${endText}${description ? `\nDescription: ${description}` : ''}\n\nIf this is right, say yes to add.`,
          direct: true,
        };
      }

      case 'drive_search': {
        ensureGoogle();
        const query = String(args?.query ?? '').trim();
        if (!query) {
          return {
            result: 'Tell me a file name or words to search for.',
            direct: true,
          };
        }
        const data = await google.searchDrive({ query, maxResults: 5 });
        const files = data?.files ?? [];
        if (files.length === 0) {
          return {
            result: `No Drive files match "${collapse(query, 80)}".`,
            direct: true,
          };
        }
        return {
          result: `Drive files:\n${files
            .slice(0, 5)
            .map(
              (file, index) =>
                `${index + 1}. ${collapse(file.name, 80)} — ${fileTypeLabel(file.mimeType)} — modified ${formatDriveDate(file.modifiedTime)} — id: ${file.id}`,
            )
            .join('\n')}`,
        };
      }

      case 'sheet_read': {
        ensureGoogle();
        const resolved = await resolveSpreadsheet(
          userId || key,
          args?.spreadsheet,
        );
        if (!resolved.info) {
          return { result: resolved.question, direct: true };
        }

        const sheet = String(args?.sheet ?? '').trim();
        const data = await google.readSheet({
          spreadsheetId: resolved.info.id,
          sheet: sheet || undefined,
        });
        const rows = data?.values ?? [];
        if (rows.length === 0) {
          return {
            result: `The sheet "${resolved.info.name}" has no data in the first rows.`,
          };
        }

        const lines = rows
          .slice(0, 20)
          .map(
            (row, index) =>
              `${index + 1}. ${row
                .map((cell) => collapse(cell, 60))
                .join(' | ')}`,
          );
        return {
          result: `Sheet: ${resolved.info.name}\n${lines.join('\n')}`,
        };
      }

      case 'sheet_append': {
        ensureGoogle();
        const resolved = await resolveSpreadsheet(
          userId || key,
          args?.spreadsheet,
        );
        if (!resolved.info) {
          return { result: resolved.question, direct: true };
        }

        const values = parseRowValues(args?.row ?? args?.values);
        if (values.length === 0 || values.every((value) => !value)) {
          return {
            result: 'Tell me what to put in the new row.',
            direct: true,
          };
        }

        const sheet = String(args?.sheet ?? '').trim();
        await google.appendSheetRow({
          spreadsheetId: resolved.info.id,
          sheet: sheet || undefined,
          values,
        });
        return {
          result: `Added a row to "${resolved.info.name}": ${values.join(', ')}`,
        };
      }

      default:
        return { result: `Unknown tool: ${name}.` };
    }
  }

  return {
    declarations: google
      ? [...TOOL_DECLARATIONS, ...GOOGLE_TOOL_DECLARATIONS]
      : TOOL_DECLARATIONS,

    handleConfirmation,

    async run(name, args, context = {}) {
      const emailAction = typeof name === 'string' && name.startsWith('mail_');
      const details = {
        query: args?.query,
        id: args?.id,
        to: args?.to,
        subject: args?.subject,
        userId: context?.userId,
      };
      try {
        const result = await execute(name, args, context);
        if (emailAction) {
          logEmail(name, details, true, null, context?.userId);
        }
        return result;
      } catch (error) {
        if (emailAction) {
          logEmail(name, details, false, error, context?.userId);
        }
        if (typeof error?.userMessage === 'string') {
          return { result: error.userMessage, direct: true };
        }
        logger.error('Tool %s failed: %s', name, error?.message ?? error);
        return {
          result:
            'The tool failed. Tell the user plainly that you could not do that right now.',
        };
      }
    },
  };
}
