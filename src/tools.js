import {
  formatContactOutcome,
  rememberContactLookup,
  resolveContacts,
} from './contacts.js';
import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import { hasMessengerChatLink } from './messaging.js';
import { isMutedSender, normalizeMuteEntry, senderEmail } from './mail.js';
import { formatDirectionsReply, MAPS_SETUP_REPLY } from './maps.js';
import {
  formatReminderConfirmation,
  parseReminderPhrase,
  parseReminderWhen,
} from './reminders.js';
import { createStateStore } from './state-store.js';
import { formatTranslationReply } from './translate.js';
import { extractYouTubeVideoId, fetchYouTubeTranscript } from './youtube.js';
import {
  createStationListStore,
  formatStationResults,
  IHEART_HOME_URL,
  lookupIheartStations,
  STATION_EMPTY_QUERY_REPLY,
  STATION_SEARCH_FAILED_REPLY,
} from './radio.js';
import {
  formatSongFallback,
  formatSongResults,
  isSongRequest,
  searchSongs,
} from './songs.js';
import { createWebBrowser } from './web.js';

export const CHICAGO_TIME_ZONE = 'America/Chicago';

export const TODO_MEMORY_NOTICE =
  'Note: the bot keeps your list in memory. It resets when the bot restarts.';

const MAX_TASKS_PER_USER = 50;
const MAX_USERS = 500;
const MAX_TASK_CHARS = 200;
const MAX_LIST_MEMORY = 500;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAIL_SEARCH_DISPLAY_LIMIT = 10;
const MAIL_SEARCH_MAX_RESULTS = 500;
const MAIL_DELETE_BATCH_SIZE = 25;
const DELETE_ALL_RE =
  /\b(?:delete|trash|remove|clear)\s+(?:all|every|everything)\b|\b(?:all|every)\s+(?:the\s+)?(?:e-?mails?|mails?|messages?)\b/i;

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
  'yes move them to trash',
  'move them to trash',
  'yes delete them',
  'delete them',
  'yes trash them',
  'trash them',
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

function normalizeCalendarTitle(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function formatCalendarEvent(event) {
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
    name: 'song_search',
    description:
      'Find songs and return tappable Slack links to each song, with a free 30-second preview when one is available. Always use this first for any song request, for example "i need a link to a song" or "play song by Queen". Pass the song title or artist as the query; leave query empty for a general song.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description:
            'Song title or artist, for example happy or Queen. Leave empty for a general song request.',
        },
      },
    },
  },
  {
    name: 'iheart_station',
    description:
      'Find iHeartRadio stations and return tappable Slack links with the station name, city, and frequency. Use for station requests such as "play z100 chicago", "play iheart edm", or "play 90s". Do not use for song requests; use song_search for those. Pass the station name, call sign, or city as the query.',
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
      'Search Gmail with words or a Gmail query such as from:boss, invoice, or newer_than:7d. Pages through all matching emails, skips Trash, and returns the real count with a short list.',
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
      'Send a plain-text email. In Mike\'s Slack DM it sends right away and returns the result with no yes step. In other chats or on the phone it returns the exact draft with "say yes to send" so the user can confirm. Use only after the user gives to, subject, and body.',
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
      'Draft moving a Gmail message or all matching messages to Trash. It does not delete yet. It returns the sender and subject, or the real match count, with "say yes to move ... to Trash" so the user can confirm. Pass id from the last mail list or its number. To delete every match for a request such as "delete all emails from cash app", pass query and all true. Pass query with latest true for only the newest match. If several match and all and latest are not true, it asks which one.',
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
        all: {
          type: 'BOOLEAN',
          description: 'True to draft moving every email that matches the query to Trash.',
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
    name: 'drive_list_folder',
    description:
      'List the files inside a Google Drive folder by folder name. Returns file names, type, and links, newest first. Read only. Use for "what is inside folder Hailey", "show me the first 5 in that folder", and "find a picture of Hailey in my Drive". Pass folder when named; leave folder empty to reuse the last folder. For pictures or photos, pass type image and no filter: it lists every image file in the folder by mime type, newest first, even when file names do not contain the person name.',
    parameters: {
      type: 'OBJECT',
      properties: {
        folder: {
          type: 'STRING',
          description: 'Drive folder name. Leave empty for "that folder" from the earlier message.',
        },
        filter: {
          type: 'STRING',
          description: 'Optional word or words in the file name.',
        },
        type: {
          type: 'STRING',
          description: 'Optional file type: image, document, spreadsheet, presentation, pdf, video, audio, or folder.',
        },
        limit: {
          type: 'NUMBER',
          description: 'How many files to show, from 1 to 50. Use 5 for "first 5".',
        },
      },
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
      'Draft adding one row to the bottom of a Google Sheet. It writes only after the user says yes. Pass a spreadsheet name or ID if the user names one.',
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
  {
    name: 'mail_summary',
    description:
      'Summarize unread Gmail: count, top senders, and short subjects. Leave out senders marked as muted. Use for "summarize my unread mail".',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: {
          type: 'NUMBER',
          description: 'How many recent unread messages to inspect, up to 25.',
        },
      },
    },
  },
  {
    name: 'mail_reply',
    description:
      'Send a reply to one Gmail message. In Mike\'s Slack DM it sends right away and returns the result with no yes step. In other chats or on the phone it returns the exact draft with "say yes to send" so the user can confirm. Pass id or query and the reply body.',
    parameters: {
      type: 'OBJECT',
      properties: {
        id: { type: 'STRING', description: 'Message id from the last list, or its list number such as 1.' },
        query: { type: 'STRING', description: 'Gmail search words or sender to find the message.' },
        body: { type: 'STRING', description: 'Plain-text reply body.' },
      },
      required: ['body'],
    },
  },
  {
    name: 'mail_mute_sender',
    description:
      'Remember a sender Mike never wants to hear from. Muted senders are filtered out of mail summaries and the daily briefing. Pass an email address or name.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sender: { type: 'STRING', description: 'Sender email address or name.' },
      },
      required: ['sender'],
    },
  },
  {
    name: 'tasks_list',
    description:
      'List open tasks on Google Tasks. Use for "read my tasks" and "show my Google Tasks". The Slack to-do list is a separate tool.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'tasks_add',
    description:
      'Add one task to Google Tasks. Use for "add milk to my tasks".',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Task text, in a few words.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'tasks_complete',
    description:
      'Mark a Google Task as complete. Pass a task number or words from the task text. Use for "tick off milk".',
    parameters: {
      type: 'OBJECT',
      properties: {
        task: { type: 'STRING', description: 'Task number or words from the task text.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'contacts_lookup',
    description:
      'Look up a person in Google Contacts by full or partial name, first name, nickname, relation such as brother or mom, phone number, or email. Use for any question about a person in Mike\'s contacts. Returns the saved phone and email, says plainly when a field is empty, or asks which contact is meant when more than one matches.',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: {
          type: 'STRING',
          description:
            'Name, partial name, nickname, relation like brother, phone number, or email.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'youtube_latest',
    description:
      'Get the latest YouTube video title and full watch link for any public YouTube channel by name, or for Mike\'s own channel when channel is empty. Use for any question about the latest video from a channel or YouTuber.',
    parameters: {
      type: 'OBJECT',
      properties: {
        channel: {
          type: 'STRING',
          description: 'Channel name, for example Cleetus McFarland. Leave empty only for Mike\'s own channel.',
        },
      },
    },
  },
  {
    name: 'youtube_summarize',
    description:
      'Get a YouTube video transcript so you can summarize it. Pass a video URL or ID, or leave video empty to use Mike\'s latest video. If no transcript is available, say so plainly.',
    parameters: {
      type: 'OBJECT',
      properties: {
        video: { type: 'STRING', description: 'YouTube URL, video ID, or empty for the latest video.' },
      },
    },
  },
  {
    name: 'drive_save_note',
    description:
      'Draft a new Google Doc in Drive. It does not create the file yet. It returns the draft with "say yes to save" so the user can confirm. Use for "save this note to drive".',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Document title.' },
        text: { type: 'STRING', description: 'Note text to put in the document.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'spending_add',
    description:
      'Draft adding a row to a spending Google Sheet. It writes only after the user says yes. Use for "add 20 dollars to my spending sheet". If the named sheet does not exist, it asks before creating a new sheet.',
    parameters: {
      type: 'OBJECT',
      properties: {
        amount: { type: 'STRING', description: 'Amount, for example 20 or 20 dollars.' },
        description: { type: 'STRING', description: 'Optional note for the row.' },
        date: { type: 'STRING', description: 'Optional date, for example 2026-12-26. Default is today in Minneapolis.' },
        spreadsheet: { type: 'STRING', description: 'Sheet name. Default is Spending.' },
        sheet: { type: 'STRING', description: 'Optional tab name.' },
        row: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Optional full row cells instead of amount and description.' },
      },
    },
  },
];

const REMINDER_TOOL_DECLARATION = {
  name: 'reminder_add',
  description:
    'Schedule a real Slack DM reminder for Mike. Use for "remind me in 20 minutes to take the pizza out" or "remind me at 6 to leave". Pass text and either when or minutes. Times use Minneapolis (Chicago) time.',
  parameters: {
    type: 'OBJECT',
    properties: {
      text: { type: 'STRING', description: 'What to remind Mike about.' },
      when: { type: 'STRING', description: 'Natural time, for example in 20 minutes or at 6 PM.' },
      minutes: { type: 'NUMBER', description: 'Minutes from now, for example 20.' },
      at: { type: 'STRING', description: 'Clock time or Chicago local ISO time, for example 6pm or 2026-12-26T18:00.' },
    },
    required: ['text'],
  },
};

const MAPS_TOOL_DECLARATION = {
  name: 'maps_directions',
  description:
    'Get driving distance and travel time with Google Maps. Use for "how long to the airport from here". Start is Minneapolis, MN by default when no origin is given.',
  parameters: {
    type: 'OBJECT',
    properties: {
      destination: { type: 'STRING', description: 'Destination place or address.' },
      origin: { type: 'STRING', description: 'Optional start place. Default is Minneapolis, MN.' },
      mode: { type: 'STRING', description: 'Optional travel mode: DRIVE, WALK, BICYCLE, or TRANSIT.' },
    },
    required: ['destination'],
  },
};

const TRANSLATE_TOOL_DECLARATION = {
  name: 'translate_text',
  description:
    'Translate text into another language. Use for "how do you say good morning in Spanish" and "translate this to French". Pass the words and target language.',
  parameters: {
    type: 'OBJECT',
    properties: {
      text: { type: 'STRING', description: 'Words to translate.' },
      target_language: { type: 'STRING', description: 'Language name, for example Spanish or French.' },
    },
    required: ['text', 'target_language'],
  },
};

const MESSAGE_TOOL_DECLARATION = {
  name: 'message_send',
  description:
    'Send a text on TextNow, a Messenger message, or a Messenger picture to a saved Google Contact. Use this tool for every request to text, message, or send a picture to someone, even when the user leaves out words like saying. A Facebook message means Messenger. Pass the contact name the user typed, the channel (textnow or messenger), and the message body when known. For a picture send like "send the picture of Hailey to Jeff" pass contact Jeff and picture_of Hailey. For a named picture already in Mike\'s Slack chat, like "send the Bee Bop picture to Jeff", pass contact Jeff and picture_name Bee Bop. If the history shows a Bot posted file or Mike points to an earlier picture like "the one from before" or "it is in chat", pass that file name as picture_name. Never say you do not have a picture the bot posted earlier. Never use a web or stock photo for a named picture and never send a stock photo to a contact; pictures only go on Messenger and go with no confirmation step for Mike in his Slack direct message. It asks for a missing body, channel, or Messenger link, and it reuses a Messenger link saved on the contact card. Never ask the user to confirm a text, Messenger message, or picture and never offer to send it via Messenger instead yourself. Never send a picture to anyone the user did not name.',
  parameters: {
    type: 'OBJECT',
    properties: {
      contact: {
        type: 'STRING',
        description: 'The name of the person to message, as the user typed it.',
      },
      channel: {
        type: 'STRING',
        description:
          'textnow for a text message, or messenger for a Messenger or Facebook message. Leave empty when unclear.',
      },
      body: {
        type: 'STRING',
        description:
          'The exact message text to send. Leave empty when the user did not give it.',
      },
      picture_of: {
        type: 'STRING',
        description:
          'For a picture send, the person whose picture from Google Drive should be sent. Leave empty when the picture is attached in Slack or the user names a picture from the chat.',
      },
      picture_name: {
        type: 'STRING',
        description:
          'For a picture send, the name of a picture already in Mike\'s Slack chat, such as "Bee Bop" for "the Bee Bop picture", or a file name from a Bot posted file row. Leave empty for a Slack attachment or a Drive person.',
      },
    },
    required: ['contact'],
  },
};

const LINK_TOOL_DECLARATIONS = [
  {
    name: 'link_summary',
    description:
      'Fetch a web page from a URL and return a short plain summary. Use when the user pastes a link or asks to summarize a page.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: { type: 'STRING', description: 'Web address to summarize.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'link_followup',
    description:
      'Read the page text for the link the user pasted earlier so you can answer a follow-up question about that page.',
    parameters: { type: 'OBJECT', properties: {} },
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

/** True when the text asks for the latest video from a YouTube channel. */
export function isYouTubeLatestQuestion(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) {
    return false;
  }
  if (/\b(?:summarize|summary|transcript)\b/i.test(value)) {
    return false;
  }
  if (/https?:\/\//i.test(value)) {
    return false;
  }
  if (/\b(?:latest|newest|most\s+recent)\b[^.!?\n]{0,60}\b(?:video|upload)\b/i.test(value)) {
    return true;
  }
  if (/\bvideo\b[^.!?\n]{0,40}\bchannel\b/i.test(value)) {
    return true;
  }
  if (/\byoutube\b/i.test(value) && /\b(?:latest|newest|video|upload|link|connected|get)\b/i.test(value)) {
    return true;
  }
  return false;
}

export function extractYouTubeChannelName(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) {
    return '';
  }
  if (/\bmy\s+(?:own\s+)?(?:youtube\s+)?(?:latest\s+)?(?:video|channel)\b/i.test(value)) {
    return '';
  }
  const patterns = [
    /\blatest\s+(.+?)\s+(?:youtube\s+)?video\b/i,
    /\bvideo\s+from\s+(.+?)(?:\s+channel)?(?:\s+on\s+youtube)?(?:[?.!,]|$)/i,
    /\b(?:from|on|by)\s+([A-Za-z0-9][\w\s'.-]{1,40}?)(?:'s|\s+channel)\b/i,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    let name = match?.[1]?.trim() ?? '';
    name = name
      .replace(/^(?:the|a|an)\s+/i, '')
      .replace(/\b(?:youtube|channel)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (name && !/^(?:my|your|his|her|their)\b/i.test(name)) {
      return name.slice(0, 80);
    }
  }
  return '';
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
  stationListStore = createStationListStore(),
  songSearch = searchSongs,
  google,
  contactAliases,
  maps,
  translator,
  reminderService,
  linkSummaries,
  stateStore,
  messaging,
  ownerSlackUserId = 'UCPJ17CKW',
  youtubeTranscript = fetchYouTubeTranscript,
  now = () => new Date(),
  timeZone = CHICAGO_TIME_ZONE,
  eventLogger,
  logger = console,
} = {}) {
  const lastMailIds = new Map();
  const calDrafts = new Map();
  const spreadsheets = new Map();
  const driveFolders = new Map();

  function driveTypeMatches(mimeType, wantedType) {
    const type = String(wantedType ?? '').trim().toLowerCase();
    if (!type || type === 'any' || type === 'all' || type === 'file' || type === 'files') {
      return true;
    }
    const mime = String(mimeType ?? '').toLowerCase();
    if (
      type === 'image' ||
      type === 'images' ||
      type === 'picture' ||
      type === 'pictures' ||
      type === 'photo' ||
      type === 'photos' ||
      type === 'pic' ||
      type === 'pics'
    ) {
      return (
        mime.startsWith('image/') ||
        mime === 'application/vnd.google-apps.drawing'
      );
    }
    if (type === 'document' || type === 'doc' || type === 'google doc') {
      return (
        mime === 'application/vnd.google-apps.document' ||
        mime === 'application/msword' ||
        mime.includes('wordprocessingml') ||
        mime === 'text/plain'
      );
    }
    if (type === 'spreadsheet' || type === 'sheet' || type === 'excel') {
      return (
        mime === 'application/vnd.google-apps.spreadsheet' ||
        mime.includes('spreadsheetml') ||
        mime === 'application/vnd.ms-excel' ||
        mime === 'text/csv'
      );
    }
    if (type === 'presentation' || type === 'slides' || type === 'slide') {
      return (
        mime === 'application/vnd.google-apps.presentation' ||
        mime.includes('presentationml') ||
        mime === 'application/vnd.ms-powerpoint'
      );
    }
    if (type === 'pdf') {
      return mime === 'application/pdf';
    }
    if (type === 'video') {
      return mime.startsWith('video/');
    }
    if (type === 'audio') {
      return mime.startsWith('audio/');
    }
    if (type === 'folder') {
      return mime === 'application/vnd.google-apps.folder';
    }
    return fileTypeLabel(mime).toLowerCase().includes(type) || mime.includes(type);
  }

  function driveNameMatches(name, filter) {
    const tokens = String(filter ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 1);
    if (tokens.length === 0) {
      return true;
    }
    const lower = String(name ?? '').toLowerCase();
    return tokens.every((token) => lower.includes(token));
  }
  const store = stateStore && typeof stateStore.get === 'function' ? stateStore : createStateStore();

  function activeMutedSenders() {
    const list = store.get('mutedSenders', []);
    return Array.isArray(list) ? list : [];
  }

  function isOwnerSlackDm(context = {}) {
    const owner = String(ownerSlackUserId ?? '').trim();
    return (
      context?.source === 'slack' &&
      context?.isDm === true &&
      Boolean(owner) &&
      String(context?.userId ?? '').trim() === owner
    );
  }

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

  async function sendMailNow(kind, args, userId) {
    try {
      await ensureGoogle().sendMessage(args);
    } catch (error) {
      logEmail(kind, { to: args.to, subject: args.subject }, false, error, userId);
      if (typeof error?.userMessage === 'string') {
        return error.userMessage;
      }
      logger.error('Confirmed action failed: %s', error?.message ?? error);
      return 'Sorry, I could not send that email right now. Please try again.';
    }
    logEmail(kind, { to: args.to, subject: args.subject }, true, null, userId);
    return kind === 'mail_reply'
      ? `Reply sent to ${args.to}.`
      : `Email sent to ${args.to}.`;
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
    const rawFrom = headerValue(headers, 'From');
    return {
      id,
      from: shortSender(rawFrom),
      rawFrom,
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

  async function searchAllMail(query) {
    const client = ensureGoogle();
    if (typeof client.searchAllMessages === 'function') {
      return client.searchAllMessages({
        query,
        maxResults: MAIL_SEARCH_MAX_RESULTS,
      });
    }
    return client.listMessages({
      query,
      maxResults: MAIL_SEARCH_MAX_RESULTS,
    });
  }

  function formatBulkTrashReply(total, trashedCount, failedCount) {
    const noun = total === 1 ? 'email' : 'emails';
    if (trashedCount === 0) {
      return `I could not move any of the ${total} ${noun} to Trash. ${failedCount} failed. Nothing changed.`;
    }
    if (failedCount > 0) {
      return `Moved ${trashedCount} of ${total} ${noun} to Trash. ${failedCount} failed and ${failedCount === 1 ? 'is' : 'are'} still in the mailbox.`;
    }
    return `Moved ${trashedCount} of ${total} ${noun} to Trash. You can restore ${total === 1 ? 'it' : 'them'} from Trash.`;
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
        if (pending.kind === 'mail_reply') {
          try {
            await ensureGoogle().sendMessage(pending.args);
          } catch (error) {
            logEmail('mail_reply', { to: pending.args.to, subject: pending.args.subject }, false, error, userId);
            throw error;
          }
          logEmail('mail_reply', { to: pending.args.to, subject: pending.args.subject }, true, null, userId);
          return {
            handled: true,
            reply: `Reply sent to ${pending.args.to}.`,
          };
        }
        if (pending.kind === 'cal_add') {
          calDrafts.delete(key);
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
        if (pending.kind === 'mail_delete_all') {
          const ids = Array.isArray(pending.args.ids) ? pending.args.ids : [];
          const client = ensureGoogle();
          let outcome;
          try {
            outcome = await client.trashMessages(ids, {
              batchSize: MAIL_DELETE_BATCH_SIZE,
            });
          } catch (error) {
            logEmail(
              'mail_delete_all',
              { query: pending.args.query, count: ids.length },
              false,
              error,
              userId,
            );
            throw error;
          }
          const trashed = outcome?.trashed ?? [];
          const failed = outcome?.failed ?? [];
          const allDone = failed.length === 0 && trashed.length === ids.length;
          logEmail(
            'mail_delete_all',
            { query: pending.args.query, count: trashed.length },
            allDone,
            allDone ? null : new Error(`${failed.length} of ${ids.length} emails did not move.`),
            userId,
          );
          const removed = new Set(trashed);
          for (const [listKey, savedIds] of lastMailIds) {
            const next = savedIds.filter((id) => !removed.has(id));
            if (next.length > 0) {
              lastMailIds.set(listKey, next);
            } else {
              lastMailIds.delete(listKey);
            }
          }
          return {
            handled: true,
            reply: formatBulkTrashReply(ids.length, trashed.length, failed.length),
          };
        }
        if (pending.kind === 'sheet_append') {
          await ensureGoogle().appendSheetRow({
            spreadsheetId: pending.args.spreadsheetId,
            sheet: pending.args.sheet,
            values: pending.args.values,
          });
          if (pending.args.spreadsheetName) {
            rememberInMap(spreadsheets, pending.userId || userId || 'shared', {
              id: pending.args.spreadsheetId,
              name: pending.args.spreadsheetName,
            });
          }
          return {
            handled: true,
            reply: `Added a row to "${pending.args.spreadsheetName}": ${pending.args.values.join(', ')}`,
          };
        }
        if (pending.kind === 'sheet_new') {
          const created = await ensureGoogle().createSpreadsheet({ title: pending.args.title });
          const spreadsheetId = created?.spreadsheetId ?? created?.spreadsheet?.properties?.sheetId;
          if (!spreadsheetId) {
            throw new Error('The new spreadsheet did not return an id.');
          }
          await ensureGoogle().appendSheetRow({
            spreadsheetId,
            sheet: pending.args.sheet,
            values: pending.args.values,
          });
          rememberInMap(spreadsheets, pending.userId || userId || 'shared', {
            id: spreadsheetId,
            name: pending.args.title,
          });
          return {
            handled: true,
            reply: `Created "${pending.args.title}" and added the row: ${pending.args.values.join(', ')}.`,
          };
        }
        if (pending.kind === 'drive_save_note') {
          const doc = await ensureGoogle().createDocument({
            title: pending.args.title,
            text: pending.args.text,
          });
          return {
            handled: true,
            reply: `Saved Google Doc: ${doc?.name || pending.args.title}.`,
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
      if (pending.kind === 'cal_add') {
        calDrafts.delete(key);
      }
      return {
        handled: true,
        reply:
          pending.kind === 'cal_add'
            ? 'Okay, I did not add it.'
            : pending.kind === 'mail_delete'
              ? 'Okay, I did not delete it.'
              : pending.kind === 'mail_delete_all'
                ? 'Okay, I did not delete them.'
              : pending.kind === 'sheet_append' || pending.kind === 'sheet_new'
                ? 'Okay, I did not change the sheet.'
                : pending.kind === 'drive_save_note'
                  ? 'Okay, I did not save the note.'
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

      case 'song_search': {
        const query = String(args?.query ?? '').trim();
        let songs = [];
        try {
          songs = await songSearch(query, { maxMatches: 5 });
        } catch (error) {
          logger.warn?.('Song lookup failed: %s', error?.message ?? error);
        }
        return {
          result: formatSongResults(songs) || formatSongFallback(query),
          direct: true,
        };
      }

      case 'iheart_station': {
        const query = String(args?.query ?? '').trim();
        if (!query) {
          return { result: STATION_EMPTY_QUERY_REPLY, direct: true };
        }
        // A song request that lands on the station tool still returns song
        // links first, with station matches after them.
        if (isSongRequest(query)) {
          const [songResult, stationResult] = await Promise.allSettled([
            songSearch(query, { maxMatches: 5 }),
            iheartSearch(query),
          ]);
          if (songResult.status === 'rejected') {
            logger.warn?.(
              'Song lookup failed: %s',
              songResult.reason?.message ?? songResult.reason,
            );
          }
          if (stationResult.status === 'rejected') {
            logger.warn?.(
              'iHeart station lookup failed: %s',
              stationResult.reason?.message ?? stationResult.reason,
            );
          }
          const songs =
            songResult.status === 'fulfilled' && Array.isArray(songResult.value)
              ? songResult.value
              : [];
          const stations =
            stationResult.status === 'fulfilled' &&
            Array.isArray(stationResult.value)
              ? stationResult.value
              : [];
          const parts = [formatSongResults(songs) || formatSongFallback(query)];
          if (stations.length > 0) {
            const listKey = context?.conversationKey || userId || 'chat';
            stationListStore.save(listKey, stations.slice(0, 5));
            parts.push(formatStationResults(stations));
          }
          return { result: parts.join('\n\n'), direct: true };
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
        if (Array.isArray(stations) && stations.length > 0) {
          const listKey = context?.conversationKey || userId || 'chat';
          stationListStore.save(listKey, stations.slice(0, 5));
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
        const items = await Promise.all(ids.map((id) => describeMessage(id)));
        const muted = activeMutedSenders();
        const visible = items.filter((item) => !isMutedSender(item.rawFrom || item.from, muted));
        const hidden = items.length - visible.length;
        rememberInMap(lastMailIds, key, visible.map((item) => item.id));
        const shownCount = Math.max(0, count - hidden);
        if (visible.length === 0) {
          return { result: `Unread: ${shownCount}. No unread mail.` };
        }
        const lines = visible.map(
          (item, index) =>
            `${index + 1}. ${item.from} — "${item.subject}" — ${item.date} — ${item.summary} (id: ${item.id})`,
        );
        return {
          result: `Unread: ${shownCount}\n${lines.join('\n')}`,
        };
      }

      case 'mail_summary': {
        ensureGoogle();
        const limit = Math.min(Math.max(Number(args?.limit) || 10, 1), 25);
        const list = await google.listMessages({ query: 'is:unread', maxResults: limit });
        const ids = (list?.messages ?? []).map((item) => item?.id).filter(Boolean);
        if (ids.length === 0) {
          return { result: 'Unread mail: 0. No unread mail.', direct: true };
        }
        const items = await Promise.all(ids.map((id) => describeMessage(id)));
        const muted = activeMutedSenders();
        const visible = items.filter((item) => !isMutedSender(item.rawFrom || item.from, muted));
        const hidden = items.length - visible.length;
        const estimate = Number(list?.resultSizeEstimate);
        const count = Math.max(
          visible.length,
          (Number.isFinite(estimate) ? estimate : 0) - hidden,
        );
        if (visible.length === 0) {
          return {
            result: `Unread mail: ${count}. No unread mail from senders you want.`,
            direct: true,
          };
        }
        rememberInMap(lastMailIds, key, visible.map((item) => item.id));
        const counts = new Map();
        for (const item of visible) {
          counts.set(item.from, (counts.get(item.from) ?? 0) + 1);
        }
        const topSenders = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 3)
          .map(([name, total]) => `${name} (${total})`);
        const lines = visible
          .slice(0, 5)
          .map(
            (item, index) =>
              `${index + 1}. ${item.from} — "${item.subject}"${item.summary ? ` — ${item.summary}` : ''}`,
          );
        return {
          result: `Unread mail summary: ${count} unread.\nTop senders: ${topSenders.join(', ')}\nRecent:\n${lines.join('\n')}`,
        };
      }

      case 'mail_mute_sender': {
        const input = String(args?.sender ?? '').trim();
        if (!input) {
          return { result: 'Tell me the sender email or name to mute.', direct: true };
        }
        let entry = normalizeMuteEntry(input);
        if (google?.configured && !entry.includes('@')) {
          try {
            const list = await google.listMessages({
              query: `from:${entry}`,
              maxResults: 1,
            });
            const id = (list?.messages ?? [])[0]?.id;
            if (id) {
              const info = await describeMessage(id);
              const email = senderEmail(info.rawFrom);
              if (email) {
                entry = normalizeMuteEntry(email);
              }
            }
          } catch {
            // Keep the typed sender string if Gmail lookup fails.
          }
        }
        if (!entry) {
          return { result: 'Tell me the sender email or name to mute.', direct: true };
        }
        const current = activeMutedSenders();
        const exists = current.some((item) => normalizeMuteEntry(item) === entry);
        if (!exists) {
          store.set('mutedSenders', [...current, entry]);
        }
        return {
          result: `Okay, I will leave mail from ${entry} out of mail summaries and the daily briefing.`,
          direct: true,
        };
      }

      case 'mail_reply': {
        ensureGoogle();
        const body = String(args?.body ?? args?.reply ?? '').trim().slice(0, 4000);
        if (!body) {
          return { result: 'Tell me what the reply should say.', direct: true };
        }
        let id = String(args?.id ?? '').trim();
        if (/^[1-9]\d?$/.test(id)) {
          const list = lastMailIds.get(key) ?? [];
          if (list[Number(id) - 1]) {
            id = list[Number(id) - 1];
          }
        }
        if (!id) {
          const query = String(args?.query ?? '').trim();
          const list = await google.listMessages({
            query: query || 'in:inbox',
            maxResults: 5,
          });
          const ids = (list?.messages ?? []).map((item) => item?.id).filter(Boolean);
          if (ids.length === 0) {
            return {
              result: query
                ? `No mail matches "${collapse(query, 80)}".`
                : 'Tell me which email to reply to.',
              direct: true,
            };
          }
          rememberInMap(lastMailIds, key, ids);
          id = ids[0];
        }
        const info = await describeMessage(id);
        const to = senderEmail(info.rawFrom);
        if (!to) {
          return { result: 'I could not find a reply address for that email.', direct: true };
        }
        const subject = /^re:\s*/i.test(info.subject) ? info.subject : `Re: ${info.subject}`;
        const mailArgs = { to, subject, body, inReplyTo: id };
        if (isOwnerSlackDm(context)) {
          return {
            result: await sendMailNow('mail_reply', mailArgs, userId),
            direct: true,
          };
        }
        if (key) {
          pendingActions.set(key, {
            kind: 'mail_reply',
            args: mailArgs,
          });
        }
        return {
          result: `Draft reply:\nTo: ${to}\nSubject: ${subject}\nBody: ${body}\n\nIf this is right, say yes to send.`,
          direct: true,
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
        const found = await searchAllMail(query);
        const ids = (found?.messages ?? [])
          .map((item) => item?.id)
          .filter(Boolean);
        if (ids.length === 0) {
          return {
            result: `No mail matches "${collapse(query, 80)}".`,
            direct: true,
          };
        }
        rememberInMap(lastMailIds, key, ids);
        const shown = ids.slice(0, MAIL_SEARCH_DISPLAY_LIMIT);
        const lines = await mailListLines(shown);
        const count = ids.length;
        const noun = count === 1 ? 'email' : 'emails';
        const more =
          count > shown.length
            ? `\nShowing the first ${shown.length} of ${count}.`
            : '';
        return {
          result: `I found ${count} ${noun} for "${collapse(query, 80)}":\n${lines.join('\n')}${more}`,
          direct: true,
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

        const mailArgs = { to, subject, body };
        if (isOwnerSlackDm(context)) {
          return {
            result: await sendMailNow('mail_send', mailArgs, userId),
            direct: true,
          };
        }
        if (key) {
          pendingActions.set(key, {
            kind: 'mail_send',
            args: mailArgs,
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

        const draftBulk = async (ids, queryLabel) => {
          const count = ids.length;
          const noun = count === 1 ? 'email' : 'emails';
          if (key) {
            pendingActions.set(key, {
              kind: 'mail_delete_all',
              args: { ids: [...ids], query: queryLabel },
            });
          }
          const shown = ids.slice(0, MAIL_SEARCH_DISPLAY_LIMIT);
          const lines = await mailListLines(shown);
          const more =
            count > shown.length
              ? `\nShowing the first ${shown.length} of ${count}.`
              : '';
          return {
            result:
              `I found ${count} ${noun} for "${collapse(queryLabel, 80)}":\n${lines.join('\n')}${more}\n\n` +
              `Say yes to move ${count === 1 ? 'it' : `all ${count}`} to Trash. You can restore ${count === 1 ? 'it' : 'them'} from Trash.`,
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
        const wantsAll =
          args?.all === true ||
          String(args?.all).toLowerCase() === 'true' ||
          DELETE_ALL_RE.test(String(context?.text ?? ''));

        if (query || wantLatest) {
          const searchQuery = query || 'in:inbox';
          const found = await searchAllMail(searchQuery);
          const ids = (found?.messages ?? [])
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
          if (wantLatest) {
            return draft(await describeMessage(ids[0]));
          }
          if (wantsAll) {
            return draftBulk(ids, searchQuery);
          }
          if (ids.length === 1) {
            return draft(await describeMessage(ids[0]));
          }
          const shown = ids.slice(0, MAIL_SEARCH_DISPLAY_LIMIT);
          const lines = await mailListLines(shown);
          const more =
            ids.length > shown.length
              ? `\nShowing the first ${shown.length} of ${ids.length}.`
              : '';
          return {
            result: `I found ${ids.length} emails for "${collapse(searchQuery, 80)}":\n${lines.join('\n')}${more}\n\nWhich one should I delete? Give me the number, or say "delete all".`,
            direct: true,
          };
        }

        // No id or query: use the last mail list from this conversation.
        const list = lastMailIds.get(key) ?? [];
        if (list.length === 1) {
          return draft(await describeMessage(list[0]));
        }
        if (list.length > 1) {
          if (wantsAll) {
            return draftBulk(list, 'your last search');
          }
          const shown = list.slice(0, MAIL_SEARCH_DISPLAY_LIMIT);
          const lines = await mailListLines(shown);
          const more =
            list.length > shown.length
              ? `\nShowing the first ${shown.length} of ${list.length}.`
              : '';
          return {
            result: `I found ${list.length} emails from the last search:\n${lines.join('\n')}${more}\n\nWhich email should I delete? Give me the number, or say "delete all".`,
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
        const currentPending = key ? pendingActions.get(key) : null;
        const savedDraft = key ? calDrafts.get(key) : null;

        // Check the calendar first so an event that is already there never
        // gets another draft or another confirmation question.
        let existing = null;
        try {
          const data = await google.listCalendarEvents({
            timeMin: new Date(start.getTime() - 60000),
            timeMax: new Date(Math.max(end.getTime(), start.getTime()) + 60000),
            maxResults: 25,
          });
          const items = Array.isArray(data?.items) ? data.items : [];
          existing = items.find((event) => {
            if (!event || event.status === 'cancelled') {
              return false;
            }
            if (!event.start?.dateTime) {
              return false;
            }
            const eventStart = new Date(event.start.dateTime).getTime();
            return (
              Number.isFinite(eventStart) &&
              Math.abs(eventStart - start.getTime()) < 60000 &&
              normalizeCalendarTitle(event.summary) === normalizeCalendarTitle(title)
            );
          });
        } catch (error) {
          logger.warn?.(
            'Calendar check before draft failed: %s',
            error?.message ?? error,
          );
          return {
            result:
              'I could not check your calendar right now, so I did not draft the event. Please try again.',
            direct: true,
          };
        }

        if (existing) {
          if (key && currentPending?.kind === 'cal_add') {
            pendingActions.clear(key);
          }
          if (key) {
            calDrafts.delete(key);
          }
          return {
            result: `That event is already on your calendar: ${formatCalendarEvent(existing)}.`,
            direct: true,
          };
        }

        const sameDraft = (draft) =>
          draft?.kind === 'cal_add' &&
          normalizeCalendarTitle(draft.args?.title) === normalizeCalendarTitle(title) &&
          new Date(draft.args?.start).getTime() === start.getTime();
        if (sameDraft(savedDraft) || sameDraft(currentPending)) {
          const draft = sameDraft(savedDraft) ? savedDraft : currentPending;
          if (key && !currentPending) {
            pendingActions.set(key, draft);
          }
          return {
            result: `You already have a draft for ${draft.summary}. Say yes to add it or no to cancel.`,
            direct: true,
          };
        }

        if (key) {
          const draft = {
            kind: 'cal_add',
            args: { title, start, end, description },
            summary,
          };
          pendingActions.set(key, draft);
          rememberInMap(calDrafts, key, draft, 200);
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
                `${index + 1}. ${collapse(file.name, 80)} — ${fileTypeLabel(file.mimeType)} — modified ${formatDriveDate(file.modifiedTime)} — id: ${file.id}${file.webViewLink ? ` — ${file.webViewLink}` : ''}`,
            )
            .join('\n')}`,
        };
      }

      case 'drive_list_folder': {
        ensureGoogle();
        const rawFolder = collapse(args?.folder ?? args?.folder_name ?? args?.name, 100);
        const folderName = /^(?:that|this|the|same) folder$/i.test(rawFolder)
          ? ''
          : rawFolder;
        const remembered = driveFolders.get(key);
        const wantedFolder = folderName || remembered?.name || '';
        if (!wantedFolder) {
          return {
            result:
              'Tell me which Google Drive folder to list, for example "list the files in my Hailey folder".',
            direct: true,
          };
        }
        const listing = await google.listDriveFolder({
          folder: wantedFolder,
          ...(folderName ? {} : { folderId: remembered?.id }),
          maxResults: 500,
        });
        if (!listing) {
          return {
            result: `I could not find a Google Drive folder named "${collapse(wantedFolder, 80)}".`,
            direct: true,
          };
        }
        if (key) {
          driveFolders.set(key, {
            id: listing.folder.id,
            name: listing.folder.name || wantedFolder,
          });
        }
        const allFiles = Array.isArray(listing.files) ? listing.files : [];
        let typeWanted = collapse(args?.type ?? '', 30);
        let filterText = collapse(args?.filter ?? args?.query ?? '', 80);
        const asksForPicture = /\b(?:picture|pictures|photo|photos|image|images|pic|pics)\b/i.test(
          String(context?.text ?? ''),
        );
        const imageType = /^(?:image|images|picture|pictures|photo|photos|pic|pics)$/i.test(
          typeWanted,
        );
        // A named Drive folder with a picture request lists every image by
        // mime type, newest first. File names such as Snapchat-123.jpg do not
        // contain the person's name.
        if (folderName && (imageType || (!typeWanted && asksForPicture))) {
          typeWanted = 'image';
          filterText = '';
        }
        let filtered = allFiles.filter(
          (file) =>
            driveTypeMatches(file?.mimeType, typeWanted) &&
            driveNameMatches(file?.name, filterText),
        );
        if (allFiles.length === 0) {
          return {
            result: `The Google Drive folder "${listing.folder.name || wantedFolder}" is empty.`,
            direct: true,
          };
        }
        if (imageType || /^image$/i.test(typeWanted)) {
          filtered = filtered.slice().sort((left, right) => {
            const a = Date.parse(String(left?.modifiedTime ?? ''));
            const b = Date.parse(String(right?.modifiedTime ?? ''));
            return (Number.isFinite(b) ? b : 0) - (Number.isFinite(a) ? a : 0);
          });
        }
        if (filtered.length === 0) {
          if (imageType || /^image$/i.test(typeWanted)) {
            return {
              result: `The folder "${listing.folder.name || wantedFolder}" has ${allFiles.length} files, but no image files.`,
              direct: true,
            };
          }
          const what = [filterText ? `"${filterText}"` : '', typeWanted ? `type ${typeWanted}` : '']
            .filter(Boolean)
            .join(' and ');
          return {
            result: `The folder "${listing.folder.name || wantedFolder}" has ${allFiles.length} files, but none match ${what || 'that filter'}.`,
            direct: true,
          };
        }
        const requestedLimit = Number(args?.limit ?? args?.max_results ?? args?.count);
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.min(Math.floor(requestedLimit), 50)
          : 15;
        const shown = filtered.slice(0, limit);
        const lines = shown.map((file, index) => {
          const link = file?.webViewLink
            ? ` — ${file.webViewLink}`
            : ` — id: ${file.id}`;
          return `${index + 1}. ${collapse(file.name, 120)} — ${fileTypeLabel(file.mimeType)}${link}`;
        });
        const countLine =
          filtered.length > shown.length
            ? `Showing ${shown.length} of ${filtered.length} matching files in folder "${listing.folder.name || wantedFolder}".`
            : `Folder "${listing.folder.name || wantedFolder}": ${filtered.length} file${filtered.length === 1 ? '' : 's'}.`;
        return {
          result: `${countLine}\n${lines.join('\n')}${listing.hasMore ? '\nMore files are in this folder than were checked.' : ''}`,
          direct: true,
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
        const actionKey = key || `tool:${userId || 'user'}`;
        pendingActions.set(actionKey, {
          kind: 'sheet_append',
          args: {
            spreadsheetId: resolved.info.id,
            spreadsheetName: resolved.info.name,
            sheet: sheet || undefined,
            values,
          },
          userId,
        });
        return {
          result: `Draft row for "${resolved.info.name}": ${values.join(', ')}\n\nIf this is right, say yes to add it.`,
          direct: true,
        };
      }

      case 'spending_add': {
        ensureGoogle();
        const spreadsheetName =
          collapse(
            args?.spreadsheet ?? args?.sheetName ?? args?.sheet_name ?? 'Spending',
            80,
          ) || 'Spending';
        let values = parseRowValues(args?.row ?? args?.values);
        if (values.length === 0 || values.every((value) => !value)) {
          const amountRaw = String(args?.amount ?? '').trim();
          const amountNumber = amountRaw.match(/-?\d+(?:\.\d+)?/)?.[0] ?? '';
          const amountCell = amountNumber ? `$${amountNumber}` : amountRaw;
          const description = collapse(args?.description ?? args?.note ?? '', 200);
          const date = collapse(args?.date, 40) || chicagoDayKey(now());
          values = [date, amountCell, description].filter(
            (value, index) => value || index === 0 || index === 1,
          );
          if (values.every((value) => !value)) {
            return { result: 'Tell me the amount to add to the spending sheet.', direct: true };
          }
        }
        const sheet = String(args?.sheet ?? args?.tab ?? '').trim();
        const info = await google.findSpreadsheet({ name: spreadsheetName });
        const actionKey = key || `tool:${userId || 'user'}`;
        if (!info) {
          pendingActions.set(actionKey, {
            kind: 'sheet_new',
            args: {
              title: spreadsheetName,
              sheet: sheet || undefined,
              values,
            },
            userId,
          });
          return {
            result: `I could not find a sheet named "${spreadsheetName}". Say yes to create a new sheet and add the row: ${values.join(', ')}\n\nIf this is right, say yes.`,
            direct: true,
          };
        }
        pendingActions.set(actionKey, {
          kind: 'sheet_append',
          args: {
            spreadsheetId: info.id,
            spreadsheetName: info.name,
            sheet: sheet || undefined,
            values,
          },
          userId,
        });
        return {
          result: `Draft row for "${info.name}": ${values.join(', ')}\n\nIf this is right, say yes to add it.`,
          direct: true,
        };
      }

      case 'drive_save_note': {
        ensureGoogle();
        const text = String(args?.text ?? args?.note ?? args?.body ?? '').trim().slice(0, 10000);
        if (!text) {
          return { result: 'Tell me what note to save.', direct: true };
        }
        const title = collapse(args?.title, 120) || `Note from ${formatChicagoDate(now())}`;
        if (key) {
          pendingActions.set(key, {
            kind: 'drive_save_note',
            args: { title, text },
          });
        }
        const preview = text.length > 500 ? `${text.slice(0, 500).trimEnd()}…` : text;
        return {
          result: `Draft Drive note:\nTitle: ${title}\nText: ${preview}\n\nIf this is right, say yes to save it to Google Drive.`,
          direct: true,
        };
      }

      case 'tasks_list': {
        ensureGoogle();
        const data = await google.listTasks({ maxResults: 50 });
        const tasks = (data?.items ?? []).filter(
          (task) => task && task.status !== 'completed' && String(task.title ?? '').trim(),
        );
        if (tasks.length === 0) {
          return { result: 'Google Tasks is empty.', direct: true };
        }
        return {
          result: `Google Tasks:\n${tasks
            .map((task, index) => `${index + 1}. ${collapse(task.title, 160)}`)
            .join('\n')}`,
          direct: true,
        };
      }

      case 'tasks_add': {
        ensureGoogle();
        const title = collapse(args?.title ?? args?.task, 200);
        if (!title) {
          return { result: 'Tell me what task to add.', direct: true };
        }
        const task = await google.addTask({ title });
        return {
          result: `Added to Google Tasks: ${collapse(task?.title, 160) || title}.`,
          direct: true,
        };
      }

      case 'tasks_complete': {
        ensureGoogle();
        const wanted = String(args?.task ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!wanted) {
          return { result: 'Tell me which task to mark complete.', direct: true };
        }
        const data = await google.listTasks({ maxResults: 100 });
        const tasks = (data?.items ?? []).filter(
          (task) => task && task.status !== 'completed' && String(task.title ?? '').trim(),
        );
        let matched = null;
        if (/^\d{1,2}$/.test(wanted)) {
          matched = tasks[Number(wanted) - 1] ?? null;
        }
        if (!matched) {
          matched =
            tasks.find((task) => String(task.title).trim().toLowerCase() === wanted) ??
            tasks.find((task) => String(task.title).toLowerCase().includes(wanted)) ??
            null;
        }
        if (!matched) {
          return {
            result: `No open Google Task matches "${collapse(args?.task, 80)}".`,
            direct: true,
          };
        }
        await google.completeTask({ taskId: matched.id });
        return {
          result: `Marked complete: ${collapse(matched.title, 160)}.`,
          direct: true,
        };
      }

      case 'contacts_lookup': {
        ensureGoogle();
        const name = String(args?.name ?? args?.query ?? '').trim();
        if (!name) {
          return { result: 'Tell me the name of the person to look up.', direct: true };
        }
        let aliases = [];
        if (typeof contactAliases === 'function') {
          try {
            const loaded = await contactAliases();
            aliases = Array.isArray(loaded) ? loaded : [];
          } catch {
            aliases = [];
          }
        }
        const outcome = await resolveContacts({
          google,
          query: name,
          aliases,
          timeoutMs: 6000,
        });
        if (typeof messaging?.loadLinks === 'function') {
          try {
            await messaging.loadLinks();
          } catch {
            // A missing saved link must not block the contact answer.
          }
        }
        const contacts = outcome.contacts ?? [];
        if (contacts.length === 1) {
          rememberContactLookup(key, {
            query: name,
            contact: contacts[0],
            field: 'all',
          });
        } else if (contacts.length > 1) {
          rememberContactLookup(key, {
            query: name,
            contacts,
            field: 'all',
          });
        }
        return {
          result: formatContactOutcome(outcome, {
            field: 'all',
            strict: true,
            messengerLinkFor: (contact) =>
              messaging?.getMessengerLink?.(contact)?.url ?? '',
          }),
          direct: true,
        };
      }

      case 'maps_directions': {
        if (!maps || !maps.configured) {
          return { result: MAPS_SETUP_REPLY, direct: true };
        }
        const destination = String(args?.destination ?? args?.to ?? '').trim();
        if (!destination) {
          return { result: 'Tell me where to go.', direct: true };
        }
        const route = await maps.lookupDirections({
          origin: args?.origin ?? args?.from,
          destination,
          mode: args?.mode,
        });
        return { result: formatDirectionsReply(route), direct: true };
      }

      case 'translate_text': {
        if (!translator) {
          return { result: 'Translation is not set up right now.', direct: true };
        }
        const text = String(args?.text ?? args?.query ?? '').trim();
        const target = String(
          args?.target_language ?? args?.target ?? args?.language ?? '',
        ).trim();
        if (!text || !target) {
          return {
            result: 'Tell me the words and the language to translate into.',
            direct: true,
          };
        }
        const translated = await translator.translate({ text, target });
        return { result: formatTranslationReply(translated), direct: true };
      }

      case 'reminder_add': {
        if (!reminderService) {
          return { result: 'Reminders are not set up right now.', direct: true };
        }
        const rawText = String(args?.text ?? args?.task ?? '').trim();
        let taskText = rawText;
        let dueAt = null;
        const minutes = Number(args?.minutes);
        if (Number.isFinite(minutes) && minutes > 0) {
          dueAt = new Date(now().getTime() + minutes * 60000);
        } else if (args?.at) {
          dueAt = parseReminderWhen(String(args.at), { now: now(), timeZone });
        } else if (args?.when) {
          dueAt = parseReminderWhen(String(args.when), { now: now(), timeZone });
        }
        if (!dueAt && rawText) {
          const parsed = parseReminderPhrase(rawText, { now: now(), timeZone });
          if (parsed) {
            dueAt = parsed.dueAt;
            taskText = parsed.text;
          } else {
            const parsedWhen = parseReminderWhen(rawText, { now: now(), timeZone });
            if (parsedWhen) {
              dueAt = parsedWhen;
              taskText = '';
            }
          }
        }
        if (!dueAt) {
          return {
            result: 'Tell me when to remind you, for example in 20 minutes or at 6 PM.',
            direct: true,
          };
        }
        if (!taskText) {
          return { result: 'Tell me what to remind you about.', direct: true };
        }
        // Reminders always go to Mike as a Slack DM, even when he asked in a
        // channel or thread.
        const target =
          ownerSlackUserId ||
          context?.channelId ||
          context?.channel ||
          context?.slackChannel ||
          userId;
        if (!target) {
          return { result: 'I do not know where to send the reminder.', direct: true };
        }
        const reminder = await reminderService.add({
          target,
          text: taskText,
          dueAt,
        });
        return { result: formatReminderConfirmation(reminder, timeZone), direct: true };
      }

      case 'message_send': {
        if (!messaging || typeof messaging.request !== 'function') {
          return {
            result: 'Texting and Messenger are not set up right now.',
            direct: true,
          };
        }
        const contact = collapse(args?.contact ?? args?.name ?? '', 80);
        if (!contact) {
          return { result: 'Who should I message?', direct: true };
        }
        const outcome = await messaging.request({
          query: contact,
          channel: collapse(args?.channel ?? '', 40),
          body: String(args?.body ?? '').trim().slice(0, 1000),
          conversationKey: context?.conversationKey || userId || '',
          source:
            typeof context?.source === 'string' && context.source
              ? context.source
              : 'tool',
          isDm: context?.isDm === true,
          userId,
          notify: context?.notify,
          ...(context?.picture ? { picture: context.picture } : {}),
          picturePerson: collapse(
            args?.picture_of ?? args?.picturePerson ?? '',
            80,
          ),
          pictureName: collapse(
            args?.picture_name ?? args?.pictureName ?? '',
            80,
          ),
        });
        return {
          result: String(outcome?.reply || 'I could not send that right now.'),
          direct: true,
        };
      }

      case 'link_summary': {
        const url = String(args?.url ?? args?.link ?? '').trim();
        if (!url) {
          return { result: 'Give me a web address to summarize.', direct: true };
        }
        if (hasMessengerChatLink(url)) {
          return {
            result:
              'That is a Messenger chat link, not a web page. Use it to message the contact on Messenger.',
            direct: true,
          };
        }
        if (!linkSummaries) {
          return { result: 'Link summaries are not set up right now.', direct: true };
        }
        const sessionKey = `${userId || 'user'}:${context?.conversationKey || context?.channelId || context?.channel || userId || 'chat'}`;
        const page = await linkSummaries.summarize({ key: sessionKey, url });
        if (!page.ok) {
          return { result: page.reply || 'I could not read that page.', direct: true };
        }
        const title = page.title || collapse(page.url, 80);
        return {
          result: `Link summary: ${title}\n${page.summary}${page.url ? `\n${page.url}` : ''}`,
          direct: true,
        };
      }

      case 'link_followup': {
        if (!linkSummaries) {
          return { result: 'Link summaries are not set up right now.', direct: true };
        }
        const sessionKey = `${userId || 'user'}:${context?.conversationKey || context?.channelId || context?.channel || userId || 'chat'}`;
        const contextText = linkSummaries.contextText(sessionKey);
        if (!contextText) {
          return {
            result: 'I do not have a page summary yet. Paste a link first.',
            direct: true,
          };
        }
        return { result: contextText };
      }

      case 'youtube_latest': {
        ensureGoogle();
        const namedChannel =
          collapse(args?.channel ?? '', 100) ||
          extractYouTubeChannelName(context?.text);
        if (namedChannel) {
          const found = await google.getLatestVideoForChannel(namedChannel);
          if (!found) {
            return {
              result: `I could not find a public YouTube channel named "${namedChannel}".`,
              direct: true,
            };
          }
          if (!found.video) {
            return {
              result: `I did not find any public videos on the channel "${found.channelTitle || namedChannel}".`,
              direct: true,
            };
          }
          const video = found.video;
          const date = video.publishedAt ? formatDriveDate(video.publishedAt) : '';
          return {
            result: `The latest video on ${found.channelTitle || namedChannel} is "${collapse(video.title, 160)}"${date ? `, published ${date}` : ''}.${video.url ? ` ${video.url}` : ''}`,
            direct: true,
          };
        }
        const video = await google.getMyLatestVideo();
        if (!video) {
          return { result: 'I did not find any videos on your YouTube channel.', direct: true };
        }
        const date = video.publishedAt ? formatDriveDate(video.publishedAt) : '';
        return {
          result: `Your latest video is "${collapse(video.title, 160)}"${date ? `, published ${date}` : ''}.${video.url ? ` ${video.url}` : ''}`,
          direct: true,
        };
      }

      case 'youtube_summarize': {
        const input = String(args?.video ?? args?.url ?? '').trim();
        let videoId = '';
        let title = '';
        if (input) {
          videoId = extractYouTubeVideoId(input);
          if (!videoId) {
            return {
              result: 'Give me a YouTube video link or ID to summarize.',
              direct: true,
            };
          }
        } else {
          ensureGoogle();
          const latest = await google.getMyLatestVideo();
          if (!latest) {
            return { result: 'I did not find any videos on your YouTube channel.', direct: true };
          }
          videoId = latest.videoId;
          title = latest.title;
        }
        if (!title && google?.configured) {
          try {
            const meta = await google.getYouTubeVideo(videoId);
            title = String(meta?.snippet?.title ?? '').trim();
          } catch {
            // Title is optional.
          }
        }
        const transcript = await youtubeTranscript(videoId);
        if (!transcript?.available) {
          const reason = transcript?.reason;
          if (reason === 'bad-id') {
            return { result: 'Give me a YouTube video link or ID to summarize.', direct: true };
          }
          if (reason === 'no-captions' || reason === 'no-transcript-text') {
            return {
              result: 'That video has no available transcript, so I cannot summarize it.',
              direct: true,
            };
          }
          return {
            result: 'I could not get the transcript for that video right now.',
            direct: true,
          };
        }
        title = title || transcript.title || 'YouTube video';
        const text = String(transcript.text ?? '').slice(0, 8000);
        return {
          result: `Title: ${title}\nVideo ID: ${videoId}\nTranscript:\n${text}\n\nSummarize this video transcript in plain words for Mike.`,
        };
      }

      default:
        return { result: `Unknown tool: ${name}.` };
    }
  }

  return {
    declarations: [
      ...TOOL_DECLARATIONS,
      ...(google ? GOOGLE_TOOL_DECLARATIONS : []),
      ...(reminderService ? [REMINDER_TOOL_DECLARATION] : []),
      ...(maps ? [MAPS_TOOL_DECLARATION] : []),
      ...(translator ? [TRANSLATE_TOOL_DECLARATION] : []),
      ...(linkSummaries ? LINK_TOOL_DECLARATIONS : []),
      ...(messaging && typeof messaging.request === 'function'
        ? [MESSAGE_TOOL_DECLARATION]
        : []),
    ],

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
