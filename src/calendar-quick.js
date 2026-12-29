import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import { chicagoDayStart, formatCalendarEvent } from './tools.js';

export const CALENDAR_QUICK_TIMEOUT_MS = 1800;
export const CALENDAR_QUICK_FAILED_REPLY =
  'I could not check your calendar right now. Please try again.';

const TODAY_PATTERNS = [
  /^(?:what(?:'s| is| are)? )?(?:on )?my calendar(?: (?:for )?today| today)?$/,
  /^what(?:'s| is) on (?:my|the) calendar(?: (?:for )?today)?$/,
  /^what do i have (?:on my calendar )?(?:today|going on today)$/,
  /^what(?:'s| is) my (?:schedule|calendar) (?:for )?today$/,
  /^(?:today'?s) (?:calendar|events|schedule)$/,
  /^(?:show|list|check|read) (?:me )?(?:my )?(?:calendar|events|schedule)(?: for)? today$/,
  /^(?:show|list|check|read) (?:me )?(?:my )?calendar$/,
  /^(?:show|list|check|read) (?:me )?today'?s (?:calendar|events|schedule)$/,
  /^calendar (?:for )?today$/,
  /^events (?:for )?today$/,
  /^any events today$/,
  /^do i have (?:any )?(?:events?|anything) today$/,
];

const UPCOMING_PATTERNS = [
  /^what(?:'s| is) on my calendar (?:next|this week|next week|upcoming)$/,
  /^what(?:'s| is) my next (?:event|appointment|meeting)$/,
  /^when is my next (?:event|appointment|meeting)$/,
  /^(?:show|list|check|read) (?:me )?(?:my )?(?:upcoming|next) (?:calendar|events|events? list|schedule|appointments)$/,
  /^(?:upcoming|next) (?:events|calendar|schedule|appointments)$/,
  /^what(?:'s| is) coming up(?: on my calendar)?$/,
  /^what do i have (?:coming up|this week|next week)$/,
  /^what(?:'s| is) on my calendar for (?:this week|next week|the next 7 days)$/,
  /^my schedule (?:for )?(?:this week|next week|the next 7 days)$/,
  /^calendar (?:for )?(?:this week|next week|the next 7 days)$/,
];

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Find a simple read-only calendar question for today or the next 7 days.
 * Add, move, delete, and email jobs never match here.
 */
export function parseCalendarQuickQuestion(text) {
  const value = normalizeText(text);
  if (!value) {
    return { matched: false, range: '' };
  }
  if (TODAY_PATTERNS.some((pattern) => pattern.test(value))) {
    return { matched: true, range: 'today' };
  }
  if (UPCOMING_PATTERNS.some((pattern) => pattern.test(value))) {
    return { matched: true, range: 'upcoming' };
  }
  return { matched: false, range: '' };
}

function withTimeout(task, ms) {
  if (!(Number.isFinite(ms) && ms > 0)) {
    return Promise.resolve(task);
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Calendar lookup timed out.')),
      ms,
    );
  });
  return Promise.race([Promise.resolve(task), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * Answer a quick calendar question with the Google Calendar connection.
 * Read only. Never waits long, and never returns an empty reply once matched.
 */
export async function answerCalendarQuick({
  text,
  google,
  now = () => new Date(),
  timeoutMs = CALENDAR_QUICK_TIMEOUT_MS,
} = {}) {
  const question = parseCalendarQuickQuestion(text);
  if (!question.matched) {
    return { matched: false, reply: '' };
  }
  if (!google || !google.configured) {
    return { matched: true, reply: GOOGLE_NOT_CONNECTED_REPLY };
  }
  const nowDate = now();
  const isToday = question.range === 'today';
  const timeMin = isToday ? chicagoDayStart(nowDate, 0) : nowDate;
  const timeMax = chicagoDayStart(nowDate, isToday ? 1 : 7);
  try {
    const data = await withTimeout(
      google.listCalendarEvents({
        timeMin,
        timeMax,
        maxResults: 25,
        timeoutMs,
      }),
      timeoutMs + 300,
    );
    const events = (data?.items ?? []).filter(
      (event) => event?.status !== 'cancelled',
    );
    if (events.length === 0) {
      return {
        matched: true,
        reply: isToday ? 'No events today.' : 'No events in the next 7 days.',
      };
    }
    const heading = isToday ? 'Today in Minneapolis:' : 'Next 7 days in Minneapolis:';
    const lines = events
      .slice(0, 15)
      .map((event) => `- ${formatCalendarEvent(event)}`);
    return { matched: true, reply: `${heading}\n${lines.join('\n')}` };
  } catch (error) {
    const userMessage =
      typeof error?.userMessage === 'string' && error.userMessage.trim()
        ? error.userMessage.trim()
        : CALENDAR_QUICK_FAILED_REPLY;
    return { matched: true, reply: userMessage };
  }
}
