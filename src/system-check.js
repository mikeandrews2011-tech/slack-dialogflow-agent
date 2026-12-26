import {
  DEFAULT_BQ_DATASET,
  DEFAULT_BQ_PROJECT,
  DEFAULT_BQ_TABLE,
  runBigQueryQuery,
} from './bigquery.js';

export const SYSTEM_CHECK_TIMEOUT_MS = 2000;
export const SYSTEM_CHECK_FAILED_REPLY =
  'The system check could not run right now. Please try again later.';
export const SCHEDULER_USER_ID = 'UCPJ17CKW';
export const SCHEDULER_INTERVAL_MS = 5 * 60 * 1000;
export const SCHEDULER_TIME_ZONE = 'America/Chicago';

const KIND_ORDER = [
  'chat',
  'call',
  'voice_web',
  'voice_clip',
  'email_action',
  'webhook',
  'project_request',
  'error',
];

/** True for the Slack DM commands that ask for a system check. */
export function isSystemCheckRequest(text) {
  const clean = String(text ?? '').trim().toLowerCase();
  if (!clean) {
    return false;
  }
  return (
    /^system check(?:\b|$)/.test(clean) ||
    clean === 'check bot health' ||
    clean === 'status check'
  );
}

function clean(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return '';
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeRow(row) {
  const okValue = row?.ok;
  const ok =
    okValue === true ||
    okValue === 'true' ||
    okValue === '1'
      ? true
      : okValue === false || okValue === 'false' || okValue === '0'
        ? false
        : true;
  const duration = Number(row?.duration_ms);
  return {
    kind: clean(row?.kind, 60) || 'unknown',
    ok,
    error: clean(row?.error),
    durationMs: Number.isFinite(duration) && row?.duration_ms !== null && row?.duration_ms !== undefined && row?.duration_ms !== ''
      ? duration
      : null,
    question: clean(row?.question, 160),
  };
}

/**
 * Build the short plain-text report from the last 24 hours of rows, newest
 * first.
 */
export function buildSystemCheckReport(rows) {
  const list = (Array.isArray(rows) ? rows : []).map(normalizeRow);
  const header = 'System check, last 24 hours.';
  if (list.length === 0) {
    return `${header}\nThere is no activity yet.`;
  }

  const counts = new Map();
  for (const row of list) {
    counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
  }
  const kinds = [
    ...KIND_ORDER.filter((kind) => counts.has(kind)),
    ...[...counts.keys()].filter((kind) => !KIND_ORDER.includes(kind)),
  ];
  const kindLine = kinds.map((kind) => `${kind} ${counts.get(kind)}`).join(', ');

  const failures = list.filter((row) => !row.ok || row.error);
  const newestError = failures.find((row) => row.error)?.error ?? '';
  const failureLine =
    failures.length === 0
      ? 'Failures: none.'
      : failures.length === 1
        ? `Failures: 1. Newest error: ${newestError ? `"${newestError}"` : '(no error text)'}`
        : `Failures: ${failures.length}. Newest error: ${newestError ? `"${newestError}"` : '(no error text)'}`;

  const slow = list.filter((row) => row.durationMs !== null && row.durationMs > 4000);
  const newestSlow = slow[0];
  const slowLine =
    slow.length === 0
      ? 'Slow replies over 4000 ms: none.'
      : `Slow replies over 4000 ms: ${slow.length}. Newest: "${
          newestSlow.question || '(no question)'
        }" took ${Math.round(newestSlow.durationMs)} ms.`;

  const questionCounts = new Map();
  for (const row of list) {
    const question = row.question.toLowerCase();
    if (question) {
      questionCounts.set(question, (questionCounts.get(question) ?? 0) + 1);
    }
  }
  const topQuestions = [...questionCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5);
  const topLine =
    topQuestions.length === 0
      ? 'Top questions: no repeats.'
      : `Top questions: ${topQuestions
          .map(([question, count]) => `"${question}" ${count} times`)
          .join(', ')}.`;

  const durationTotals = new Map();
  for (const row of list) {
    if (row.durationMs === null) {
      continue;
    }
    const entry = durationTotals.get(row.kind) ?? { total: 0, count: 0 };
    entry.total += row.durationMs;
    entry.count += 1;
    durationTotals.set(row.kind, entry);
  }
  const durationKinds = [
    ...KIND_ORDER.filter((kind) => durationTotals.has(kind)),
    ...[...durationTotals.keys()].filter((kind) => !KIND_ORDER.includes(kind)),
  ];
  const averageLine =
    durationKinds.length === 0
      ? 'Average duration by kind: no timed events.'
      : `Average duration by kind: ${durationKinds
          .map((kind) => {
            const entry = durationTotals.get(kind);
            return `${kind} ${Math.round(entry.total / entry.count)} ms`;
          })
          .join(', ')}.`;

  return [
    header,
    `Total events: ${list.length}`,
    `By kind: ${kindLine}`,
    failureLine,
    slowLine,
    topLine,
    averageLine,
  ].join('\n');
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ value })),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read the last 24 hours from BigQuery and return the report text. A slow or
 * failed query returns a plain failure line with ok false.
 */
export async function runSystemCheck({
  projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT,
  dataset = process.env.BIGQUERY_DATASET || DEFAULT_BQ_DATASET,
  table = DEFAULT_BQ_TABLE,
  credentials,
  fetchImpl = fetch,
  logger = console,
  timeoutMs = SYSTEM_CHECK_TIMEOUT_MS,
} = {}) {
  const query = [
    'SELECT kind, ok, error, duration_ms, question, ts FROM',
    `\`${projectId}.${dataset}.${table}\``,
    'WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)',
    'ORDER BY ts DESC',
    'LIMIT 5000',
  ].join(' ');
  try {
    const raced = await withTimeout(
      runBigQueryQuery({ query, projectId, credentials, fetchImpl, maxResults: 5000 }),
      timeoutMs,
    );
    if (raced.timedOut) {
      throw new Error('BigQuery check timed out.');
    }
    const rows = Array.isArray(raced.value) ? raced.value : [];
    return { ok: true, report: buildSystemCheckReport(rows) };
  } catch (error) {
    logger.warn?.('System check failed: %s', error?.message ?? error);
    return {
      ok: false,
      report: SYSTEM_CHECK_FAILED_REPLY,
      error: String(error?.message ?? error),
    };
  }
}

function localParts(date, timeZone) {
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

/**
 * Small timer for the daily 8 AM Chicago DM. It checks the time first, so it
 * makes no BigQuery call outside 8:00-8:15. Inside the window it checks for a
 * scheduler row for today, then runs the report once, sends it, and logs the
 * row. Failures are logged and never stop the bot.
 */
export function createSystemCheckScheduler({
  runCheck,
  send,
  record,
  hasRunToday,
  now = () => new Date(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = SCHEDULER_INTERVAL_MS,
  timeZone = SCHEDULER_TIME_ZONE,
  windowHour = 8,
  windowMinutes = 15,
  timeoutMs = SYSTEM_CHECK_TIMEOUT_MS,
  logger = console,
}) {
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
    if (parts.date === sentDate) {
      return;
    }
    if (typeof runCheck !== 'function' || typeof send !== 'function') {
      return;
    }
    running = true;
    try {
      if (typeof hasRunToday === 'function') {
        let exists;
        try {
          const raced = await withTimeout(hasRunToday(), timeoutMs);
          if (raced.timedOut) {
            throw new Error('Daily check lookup timed out.');
          }
          exists = Boolean(raced.value);
        } catch (error) {
          logger.warn?.(
            'Daily system check skipped; could not read today rows: %s',
            error?.message ?? error,
          );
          return;
        }
        if (exists) {
          sentDate = parts.date;
          return;
        }
      }

      let outcome;
      try {
        outcome = await runCheck();
      } catch (error) {
        logger.warn?.(
          'Daily system check failed: %s',
          error?.message ?? error,
        );
        return;
      }
      if (!outcome?.ok || typeof outcome.report !== 'string') {
        logger.warn?.(
          'Daily system check failed: %s',
          outcome?.error ?? 'no report',
        );
        return;
      }

      try {
        await send(outcome.report);
      } catch (error) {
        logger.error?.(
          'Daily system check send failed: %s',
          error?.message ?? error,
        );
        return;
      }
      sentDate = parts.date;

      try {
        record?.({
          kind: 'system_check',
          source: 'scheduler',
          userId: SCHEDULER_USER_ID,
          question: 'daily system check',
          answer: outcome.report,
          intent: 'system_check',
          ok: true,
          meta: { path: 'system_check', scheduled: true },
        });
      } catch (error) {
        logger.warn?.(
          'Daily system check log failed: %s',
          error?.message ?? error,
        );
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) {
        return;
      }
      timer = setIntervalFn(() => {
        tick().catch((error) => {
          logger.error?.(
            'Daily system check tick failed: %s',
            error?.message ?? error,
          );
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
