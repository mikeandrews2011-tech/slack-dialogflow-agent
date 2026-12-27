import { slackAuthTest } from './slack.js';
import { chicagoDayStart } from './tools.js';

export const TOOLS_CHECK_TIMEOUT_MS = 4000;

function requireGoogle(google) {
  if (!google || !google.configured) {
    throw new Error('Google is not connected.');
  }
  return google;
}

function needsScopeMessage(text) {
  return /scope|insufficient authentication|insufficientPermissions|insufficient permission/i.test(
    String(text ?? ''),
  );
}

async function runOne(name, task, timeoutMs) {
  const startedAt = Date.now();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} check timed out.`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(task), timeout]);
    return { ok: true, ms: Date.now() - startedAt };
  } catch (error) {
    const ms = Date.now() - startedAt;
    const message = String(
      error?.userMessage ?? error?.message ?? error ?? 'Check failed.',
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    return {
      ok: false,
      ms,
      ...(needsScopeMessage(message) ? { needsScope: true } : {}),
      error: message || 'Check failed.',
    };
  } finally {
    clearTimeout(timer);
  }
}

function cacheCheck(status, name) {
  if (!status) {
    throw new Error(`${name} cache status is not available.`);
  }
  if (!status.fresh) {
    throw new Error(`${name} cache is stale.`);
  }
}

/**
 * Cheap read-only check for each external tool. Weather, news, and sports read
 * the already-warmed cache status and never refetch. Every check runs in
 * parallel with its own timeout, so the whole route stays under about 8 s.
 */
export async function runToolsCheck({
  google,
  slackToken,
  countEvents,
  cache,
  slackAuth = slackAuthTest,
  now = () => new Date(),
  timeoutMs = TOOLS_CHECK_TIMEOUT_MS,
  logger = console,
} = {}) {
  let cacheStatus = null;
  try {
    cacheStatus = typeof cache?.status === 'function' ? cache.status() : null;
  } catch (error) {
    logger.warn?.('Tools check could not read cache status: %s', error?.message ?? error);
  }

  const dayStart = chicagoDayStart(now());
  const nextDayStart = chicagoDayStart(now(), 1);

  const tasks = {
    gmail: () => requireGoogle(google).getProfile(),
    calendar: () =>
      requireGoogle(google).listCalendarEvents({
        timeMin: dayStart.toISOString(),
        timeMax: nextDayStart.toISOString(),
        maxResults: 1,
      }),
    tasks: () => requireGoogle(google).listTasks({ maxResults: 1 }),
    contacts: () => requireGoogle(google).listContacts({ pageSize: 1 }),
    youtube: () => requireGoogle(google).getMyYouTubeChannel(),
    weather: () => cacheCheck(cacheStatus?.weather, 'weather'),
    news: () => cacheCheck(cacheStatus?.news, 'news'),
    sports: () => cacheCheck(cacheStatus?.sports, 'sports'),
    slack: () => slackAuth({ token: slackToken }),
    bigquery: () => {
      if (typeof countEvents !== 'function') {
        throw new Error('BigQuery check is not configured.');
      }
      return countEvents();
    },
  };

  const entries = await Promise.all(
    Object.entries(tasks).map(async ([name, task]) => [
      name,
      await runOne(name, task, timeoutMs),
    ]),
  );
  return Object.fromEntries(entries);
}
