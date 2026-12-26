export const CHICAGO_TIME_ZONE = 'America/Chicago';
export const REMINDER_CHECK_INTERVAL_MS = 30 * 1000;
const MAX_REMINDER_CHARS = 300;
const MAX_REMINDERS = 200;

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

function zonedTimeToUtc(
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

function localDateFor(date, timeZone = CHICAGO_TIME_ZONE) {
  const p = getZonedParts(date, timeZone);
  return new Date(Date.UTC(p.year, p.month - 1, p.day));
}

function formatReminderTime(date, timeZone = CHICAGO_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Parse a natural reminder time: "in 20 minutes", "at 6", "at 6:30 pm",
 * "tomorrow at 8am", "tonight", "monday at 9". Returns a Date or null.
 */
export function parseReminderWhen(
  input,
  { now = new Date(), timeZone = CHICAGO_TIME_ZONE } = {},
) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) {
    return null;
  }

  // Relative times: "in 20 minutes", "in 1 hour 30 minutes", "in a minute".
  if (/\bin\b/.test(raw)) {
    let totalMs = 0;
    const unitMs = {
      second: 1000,
      seconds: 1000,
      sec: 1000,
      secs: 1000,
      minute: 60000,
      minutes: 60000,
      min: 60000,
      mins: 60000,
      hour: 3600000,
      hours: 3600000,
      hr: 3600000,
      hrs: 3600000,
      day: 86400000,
      days: 86400000,
    };
    const re = /(\d+(?:\.\d+)?|an?|one)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/g;
    let match;
    while ((match = re.exec(raw))) {
      const amountRaw = match[1];
      const amount =
        amountRaw === 'a' || amountRaw === 'an' || amountRaw === 'one'
          ? 1
          : Number(amountRaw);
      const unit = unitMs[match[2]];
      if (Number.isFinite(amount) && amount > 0 && unit) {
        totalMs += amount * unit;
      }
    }
    if (totalMs > 0) {
      return new Date(now.getTime() + totalMs);
    }
  }

  const dayWord = WEEKDAYS.find((day) => new RegExp(`\\b${day}\\b`).test(raw));
  const hasTomorrow = /\btomorrow\b/.test(raw);
  const hasTonight = /\btonight\b/.test(raw);
  const hasToday = /\btoday\b/.test(raw);
  const baseLocal = localDateFor(now, timeZone);
  const current = getZonedParts(now, timeZone);

  let year = baseLocal.getUTCFullYear();
  let month = baseLocal.getUTCMonth() + 1;
  let day = baseLocal.getUTCDate();

  if (hasTomorrow) {
    const next = new Date(baseLocal.getTime() + 86400000);
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  } else if (dayWord) {
    const targetDow = WEEKDAYS.indexOf(dayWord);
    const currentDow = baseLocal.getUTCDay();
    let add = (targetDow - currentDow + 7) % 7;
    if (add === 0) add = 0;
    const next = new Date(baseLocal.getTime() + add * 86400000);
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }

  let hour = null;
  let minute = 0;

  const atMatch = raw.match(
    /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\b/,
  );
  if (atMatch && /\bat\b|[:\d]\s*(?:a\.?m|p\.?m)|\d:\d/.test(raw)) {
    hour = Number(atMatch[1]);
    minute = Number(atMatch[2] ?? 0);
    const suffix = (atMatch[3] ?? '').replace(/\./g, '');
    if (suffix === 'am') {
      if (hour === 12) hour = 0;
    } else if (suffix === 'pm') {
      if (hour < 12) hour += 12;
    } else if (hour >= 1 && hour <= 6) {
      // Plain "at 6" means 6 PM for an evening reminder.
      hour += 12;
    }
  } else if (hasTonight) {
    hour = 20;
  } else if (/\bmorning\b/.test(raw)) {
    hour = 9;
  } else if (/\bafternoon\b/.test(raw)) {
    hour = 14;
  } else if (/\bevening\b/.test(raw)) {
    hour = 18;
  } else if (/\bnoon\b/.test(raw)) {
    hour = 12;
  } else if (/\bmidnight\b/.test(raw)) {
    hour = 0;
  } else if (hasTomorrow || dayWord) {
    hour = 9;
  }

  if (hour === null || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  let due = zonedTimeToUtc(year, month, day, hour, minute, 0, timeZone);
  const explicitDay = hasTomorrow || hasTonight || hasToday || Boolean(dayWord);
  if (due.getTime() <= now.getTime() + 1000 && !explicitDay) {
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    due = zonedTimeToUtc(
      next.getUTCFullYear(),
      next.getUTCMonth() + 1,
      next.getUTCDate(),
      hour,
      minute,
      0,
      timeZone,
    );
  }
  return due;
}

/** Parse a full phrase like "remind me in 20 minutes to take the pizza out". */
export function parseReminderPhrase(
  input,
  { now = new Date(), timeZone = CHICAGO_TIME_ZONE } = {},
) {
  const raw = String(input ?? '').trim();
  if (!raw) {
    return null;
  }
  let whenText = '';
  let text = '';
  const leading = raw.match(
    /^\s*(?:please\s+)?remind\s+me\s+(?:to\s+)?(.+?)\s+to\s+(.+)$/i,
  );
  if (leading) {
    whenText = leading[1].trim();
    text = leading[2].trim();
  } else {
    const trailing = raw.match(
      /^\s*(?:please\s+)?remind\s+me\s+to\s+(.+?)\s+(in\s+.+|at\s+.+|tomorrow\b.*|tonight\b.*)$/i,
    );
    if (trailing) {
      text = trailing[1].trim();
      whenText = trailing[2].trim();
    }
  }
  if (!whenText || !text) {
    return null;
  }
  const dueAt = parseReminderWhen(whenText, { now, timeZone });
  if (!dueAt) {
    return null;
  }
  return { text, whenText, dueAt };
}

export function formatReminderText(reminder) {
  const text = String(reminder?.text ?? '').trim();
  const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
  return `Reminder: ${sentence}`;
}

export function formatReminderConfirmation(reminder, timeZone = CHICAGO_TIME_ZONE) {
  const due = new Date(reminder.dueAt);
  return `Okay, I will remind you on ${formatReminderTime(due, timeZone)} to ${reminder.text}.`;
}

/**
 * Reminder service backed by the bot's state store and one interval timer.
 * Due reminders are sent once and marked as sent in the store.
 */
export function createReminderService({
  store,
  send,
  now = () => new Date(),
  timeZone = CHICAGO_TIME_ZONE,
  intervalMs = REMINDER_CHECK_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logger = console,
} = {}) {
  if (!store) {
    throw new Error('A state store is required for reminders.');
  }
  let timer = null;
  let checking = false;

  function readAll() {
    const list = store.get('reminders', []);
    return Array.isArray(list) ? list : [];
  }

  function writeAll(list) {
    store.set('reminders', list);
  }

  async function add({ target, text, dueAt }) {
    const cleanText = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_REMINDER_CHARS);
    const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
    if (!cleanText) {
      throw new Error('Tell me what to remind you about.');
    }
    if (Number.isNaN(due.getTime())) {
      throw new Error('Tell me when to remind you.');
    }
    if (due.getTime() <= now().getTime()) {
      const error = new Error('Reminder time is in the past.');
      error.userMessage = 'That reminder time is already past. Give me a future time.';
      throw error;
    }
    const list = readAll().filter((item) => {
      const sent = item?.sentAt ? new Date(item.sentAt).getTime() : 0;
      return !sent || now().getTime() - sent < 7 * 86400000;
    });
    if (list.length >= MAX_REMINDERS) {
      throw new Error('The reminder list is full.');
    }
    const reminder = {
      id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      target: String(target ?? '').trim(),
      text: cleanText,
      dueAt: due.toISOString(),
      createdAt: now().toISOString(),
      sentAt: null,
    };
    list.push(reminder);
    writeAll(list);
    return reminder;
  }

  async function check() {
    if (checking) {
      return 0;
    }
    checking = true;
    let sentCount = 0;
    try {
      const list = readAll();
      let changed = false;
      for (const reminder of list) {
        if (!reminder || reminder.sentAt) {
          continue;
        }
        const due = new Date(reminder.dueAt).getTime();
        if (!Number.isFinite(due) || due > now().getTime()) {
          continue;
        }
        try {
          if (typeof send !== 'function') {
            throw new Error('Reminder send is not configured.');
          }
          await send(reminder);
          reminder.sentAt = now().toISOString();
          sentCount += 1;
          changed = true;
        } catch (error) {
          logger?.error?.('Reminder send failed: %s', error?.message ?? error);
        }
      }
      if (changed) {
        writeAll(list);
      }
    } finally {
      checking = false;
    }
    return sentCount;
  }

  return {
    add,
    check,
    list({ target } = {}) {
      const list = readAll();
      const filtered = target ? list.filter((item) => item.target === target) : list;
      return filtered.map((item) => ({ ...item }));
    },
    start() {
      if (timer) {
        return;
      }
      timer = setIntervalFn(() => {
        check().catch((error) => {
          logger?.error?.('Reminder timer failed: %s', error?.message ?? error);
        });
      }, intervalMs);
      timer?.unref?.();
      check().catch(() => {});
    },
    stop() {
      if (timer) {
        clearIntervalFn(timer);
        timer = null;
      }
    },
  };
}
