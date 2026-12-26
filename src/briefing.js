import {
  CHICAGO_TIME_ZONE,
  chicagoDayStart,
  formatCalendarEvent,
  formatChicagoTime,
} from './tools.js';
import { headerValue, isMutedSender, senderDisplay } from './mail.js';
import { fetchSportsSummaries } from './sports.js';
import { formatWeatherReply, lookupPhoneWeather } from './weather.js';

const DEFAULT_BRIEFING_INTERVAL_MS = 5 * 60 * 1000;
const BRIEFING_TIMEOUT_MS = 5000;
const BRIEFING_SENDER_LIMIT = 3;

function localParts(date, timeZone = CHICAGO_TIME_ZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return {
      date: `${map.year}-${map.month}-${map.day}`,
      hour: Number(map.hour),
      minute: Number(map.minute),
    };
  } catch {
    return null;
  }
}

function briefingDate(now, timeZone = CHICAGO_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(now);
}

function topSenders(entries) {
  const counts = new Map();
  for (const sender of entries) {
    const name = String(sender || 'Unknown sender').trim();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, BRIEFING_SENDER_LIMIT)
    .map(([name, count]) => `${name} (${count})`);
}

/**
 * Build the single morning briefing message. Empty or failed sections are
 * skipped, never printed as "nothing".
 */
export function createDailyBriefing({
  google,
  store,
  now = () => new Date(),
  weatherLookup = lookupPhoneWeather,
  sportsLookup = fetchSportsSummaries,
  logger = console,
  timeZone = CHICAGO_TIME_ZONE,
} = {}) {
  async function buildWeatherSection() {
    try {
      const weather = await weatherLookup('Minneapolis', { timeoutMs: BRIEFING_TIMEOUT_MS });
      if (!weather || !Number.isFinite(Number(weather.temperature))) {
        return '';
      }
      return `Weather: ${formatWeatherReply(weather)}`;
    } catch (error) {
      logger?.warn?.('Briefing weather failed: %s', error?.message ?? error);
      return '';
    }
  }

  async function buildCalendarSection(nowDate) {
    if (!google?.configured) {
      return '';
    }
    try {
      const data = await google.listCalendarEvents({
        timeMin: chicagoDayStart(nowDate, 0),
        timeMax: chicagoDayStart(nowDate, 1),
      });
      const events = (data?.items ?? []).filter((event) => event?.status !== 'cancelled');
      if (events.length === 0) {
        return '';
      }
      const lines = events.slice(0, 10).map((event) => `- ${formatCalendarEvent(event)}`);
      return `Calendar:\n${lines.join('\n')}`;
    } catch (error) {
      logger?.warn?.('Briefing calendar failed: %s', error?.message ?? error);
      return '';
    }
  }

  async function buildMailSection() {
    if (!google?.configured) {
      return '';
    }
    const muted = Array.isArray(store?.get?.('mutedSenders', []))
      ? store.get('mutedSenders', [])
      : [];
    try {
      const list = await google.listMessages({
        query: 'is:unread is:important',
        maxResults: 25,
      });
      const ids = (list?.messages ?? []).map((item) => item?.id).filter(Boolean);
      if (ids.length === 0) {
        return '';
      }
      const settled = await Promise.allSettled(
        ids.map(async (id) => {
          const data = await google.getMessageMetadata(id);
          const headers = data?.payload?.headers ?? [];
          const from = headerValue(headers, 'From');
          return { from, display: senderDisplay(from) };
        }),
      );
      const visible = [];
      let mutedCount = 0;
      for (const item of settled) {
        if (item.status !== 'fulfilled') continue;
        const { from, display } = item.value;
        if (isMutedSender(from, muted)) {
          mutedCount += 1;
        } else {
          visible.push(display);
        }
      }
      if (visible.length === 0) {
        return '';
      }
      const estimate = Number(list?.resultSizeEstimate);
      const count = Number.isFinite(estimate)
        ? Math.max(visible.length, estimate - mutedCount)
        : visible.length;
      const senders = topSenders(visible);
      const lines = [
        `Mail: ${count} important unread ${count === 1 ? 'email' : 'emails'}.`,
      ];
      if (senders.length > 0) {
        lines.push(`Top senders: ${senders.join(', ')}.`);
      }
      return lines.join('\n');
    } catch (error) {
      logger?.warn?.('Briefing mail failed: %s', error?.message ?? error);
      return '';
    }
  }

  async function buildSportsSection() {
    try {
      const items = await sportsLookup({ timeoutMs: BRIEFING_TIMEOUT_MS });
      if (!Array.isArray(items) || items.length === 0) {
        return '';
      }
      const wanted = ['vikings', 'twins']
        .map((key) => items.find((item) => item?.key === key && item?.summary))
        .filter(Boolean)
        .filter((item) => !/no recent games/i.test(String(item.summary)));
      if (wanted.length === 0) {
        return '';
      }
      return `Sports:\n${wanted.map((item) => `- ${String(item.summary).trim()}`).join('\n')}`;
    } catch (error) {
      logger?.warn?.('Briefing sports failed: %s', error?.message ?? error);
      return '';
    }
  }

  async function build() {
    const nowDate = now();
    const header = `Good morning. Here is your briefing for ${briefingDate(nowDate, timeZone)}.`;
    const [weather, calendar, mail, sports] = await Promise.all([
      buildWeatherSection(),
      buildCalendarSection(nowDate),
      buildMailSection(),
      buildSportsSection(),
    ]);
    const sections = [weather, calendar, mail, sports].filter(Boolean);
    if (sections.length === 0) {
      return `${header}\nThere are no updates to share right now.`;
    }
    return [header, ...sections].join('\n\n');
  }

  return { build };
}

/**
 * Check every few minutes and send one briefing DM inside the 7:00-7:15
 * Chicago window. The store blocks a second DM on the same date.
 */
export function createDailyBriefingScheduler({
  build,
  send,
  record,
  store,
  now = () => new Date(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = DEFAULT_BRIEFING_INTERVAL_MS,
  timeZone = CHICAGO_TIME_ZONE,
  windowHour = 7,
  windowMinutes = 15,
  logger = console,
} = {}) {
  let timer = null;
  let running = false;
  let sentDate = '';

  async function tick() {
    if (running) {
      return;
    }
    const parts = localParts(now(), timeZone);
    if (!parts || parts.hour !== windowHour || parts.minute >= windowMinutes) {
      return;
    }
    if (parts.date === sentDate || store?.get?.('dailyBriefingDate') === parts.date) {
      return;
    }
    if (typeof build !== 'function' || typeof send !== 'function') {
      return;
    }
    running = true;
    try {
      const report = await build();
      if (typeof report !== 'string' || !report.trim()) {
        return;
      }
      await send(report);
      sentDate = parts.date;
      store?.set?.('dailyBriefingDate', parts.date);
      try {
        record?.({
          kind: 'briefing',
          source: 'scheduler',
          userId: 'UCPJ17CKW',
          question: 'daily briefing',
          answer: report,
          intent: 'daily_briefing',
          ok: true,
          meta: { path: 'daily_briefing', scheduled: true },
        });
      } catch {
        // logging must not stop the scheduler
      }
    } catch (error) {
      logger?.error?.('Daily briefing failed: %s', error?.message ?? error);
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setIntervalFn(() => {
        tick().catch((error) => {
          logger?.error?.('Daily briefing tick failed: %s', error?.message ?? error);
        });
      }, intervalMs);
      timer?.unref?.();
      tick().catch(() => {});
    },
    stop() {
      if (timer) {
        clearIntervalFn(timer);
        timer = null;
      }
    },
  };
}
