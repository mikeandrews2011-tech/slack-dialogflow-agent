import { createSign, randomUUID } from 'node:crypto';

export const DEFAULT_BQ_PROJECT = 'slack-bot-518722';
export const DEFAULT_BQ_DATASET = 'slack_bot_logs';
export const DEFAULT_BQ_TABLE = 'bot_events';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const BIGQUERY_SCOPE = 'https://www.googleapis.com/auth/bigquery';
const MAX_TEXT_CHARS = 2000;
const MAX_ERROR_CHARS = 1000;

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

/** Build a signed JWT for the service account and trade it for an access token. */
export async function getGoogleAccessToken(
  credentials,
  { fetchImpl = fetch, now = () => Date.now() } = {},
) {
  const email = credentials?.client_email;
  const key = String(credentials?.private_key ?? '').replace(/\\n/g, '\n');
  const tokenUrl = credentials?.token_uri || TOKEN_URL;
  if (!email || !key) {
    throw new Error('BigQuery logging needs a service account.');
  }
  const iat = Math.floor(now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: email,
      scope: BIGQUERY_SCOPE,
      aud: tokenUrl,
      iat,
      exp: iat + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(key).toString('base64url');
  const assertion = `${unsigned}.${signature}`;

  const response = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  if (!response.ok) {
    throw new Error(`Google token request failed with ${response.status}.`);
  }
  const data = await response.json().catch(() => ({}));
  if (!data?.access_token) {
    throw new Error('Google token response had no access token.');
  }
  return { token: data.access_token, expiresInMs: Number(data.expires_in) * 1000 || 3600000 };
}

function text(value, max = MAX_TEXT_CHARS) {
  if (value === undefined || value === null) {
    return null;
  }
  const clean = String(value).replace(/\s+/g, ' ').trim();
  if (!clean) {
    return null;
  }
  return clean.length > max ? clean.slice(0, max) : clean;
}

// The bot_events.meta column is a JSON type. Send a JSON object in the load
// job row, not a JSON string, so JSON_EXTRACT_SCALAR(meta, '$.path') works.
function metaValue(meta) {
  if (meta === undefined || meta === null) {
    return null;
  }
  let value = meta;
  if (typeof meta === 'string') {
    try {
      value = JSON.parse(meta);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  if (Object.keys(value).length === 0) {
    return null;
  }
  return value;
}

/** Turn one event into a bot_events row. Secrets, tokens and bodies stay out. */
export function toRow(event = {}, ts = new Date()) {
  const duration = Number(event.durationMs);
  return {
    ts: ts instanceof Date ? ts.toISOString() : String(ts),
    kind: text(event.kind, 60) ?? 'error',
    source: text(event.source, 60),
    session_id: text(event.sessionId, 200),
    user_id: text(event.userId, 120),
    question: text(event.question),
    answer: text(event.answer),
    intent: text(event.intent, 200),
    duration_ms: Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : null,
    ok: event.ok === undefined ? true : Boolean(event.ok),
    error: text(event.error, MAX_ERROR_CHARS),
    meta: metaValue(event.meta),
  };
}

/** A logger that does nothing. Used when BigQuery is not configured. */
export function createNoopLogger() {
  return {
    enabled: false,
    logEvent() {},
    async flush() {
      return true;
    },
    async stop() {},
  };
}

function buildMultipartBody({ projectId, dataset, table, ndjson, boundary }) {
  const job = {
    configuration: {
      load: {
        destinationTable: { projectId, datasetId: dataset, tableId: table },
        sourceFormat: 'NEWLINE_DELIMITED_JSON',
        writeDisposition: 'WRITE_APPEND',
        ignoreUnknownValues: true,
      },
    },
  };
  return [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(job),
    `--${boundary}`,
    'Content-Type: application/octet-stream',
    '',
    ndjson,
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

/**
 * Buffer events in memory and upload them as BigQuery load jobs (newline JSON
 * over multipart). This avoids streaming inserts and DML, which the free tier
 * blocks. Fire-and-forget: logEvent never throws and never waits for network.
 */
export function createBigQueryLogger({
  projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT,
  dataset = process.env.BIGQUERY_DATASET || DEFAULT_BQ_DATASET,
  table = DEFAULT_BQ_TABLE,
  credentials,
  fetchImpl = fetch,
  logger = console,
  flushIntervalMs = 30000,
  maxBatch = 50,
  retryDelayMs = 500,
  now = () => new Date(),
} = {}) {
  const serviceAccount = credentials
    ? credentials
    : (() => {
        const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
        if (!raw) {
          return null;
        }
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.private_key === 'string') {
            parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
          }
          return parsed;
        } catch {
          return null;
        }
      })();

  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    logger.warn?.('BigQuery logging is off: GOOGLE_SERVICE_ACCOUNT_JSON is missing.');
    return createNoopLogger();
  }

  let buffer = [];
  let timer = null;
  let flushing = null;
  let cachedToken = null;
  let tokenExpiresAt = 0;

  async function accessToken() {
    const current = Date.now();
    if (cachedToken && current < tokenExpiresAt - 60000) {
      return cachedToken;
    }
    const result = await getGoogleAccessToken(serviceAccount, { fetchImpl });
    cachedToken = result.token;
    tokenExpiresAt = current + result.expiresInMs;
    return cachedToken;
  }

  async function upload(rows) {
    const ndjson = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    const boundary = `bqlog_${randomUUID()}`;
    const body = buildMultipartBody({ projectId, dataset, table, ndjson, boundary });
    const token = await accessToken();
    const url =
      `https://bigquery.googleapis.com/upload/bigquery/v2/projects/` +
      `${encodeURIComponent(projectId)}/jobs?uploadType=multipart`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `BigQuery load failed with ${response.status}: ${detail.slice(0, 300)}`,
      );
    }
    return true;
  }

  async function sendWithRetry(rows) {
    try {
      return await upload(rows);
    } catch (firstError) {
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      try {
        return await upload(rows);
      } catch (secondError) {
        logger.error?.(
          'BigQuery flush failed after retry (%d rows dropped): %s',
          rows.length,
          secondError?.message ?? secondError ?? firstError?.message,
        );
        return false;
      }
    }
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (flushing) {
      // Wait for the current upload, then flush anything that arrived after it.
      await flushing;
      if (buffer.length === 0) {
        return true;
      }
    }
    const rows = buffer;
    buffer = [];
    if (rows.length === 0) {
      return true;
    }
    flushing = sendWithRetry(rows).finally(() => {
      flushing = null;
    });
    return flushing;
  }

  function schedule() {
    if (timer || buffer.length === 0) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, flushIntervalMs);
    timer.unref?.();
  }

  const api = {
    enabled: true,

    logEvent(event = {}) {
      try {
        buffer.push(toRow(event, now()));
        if (buffer.length >= maxBatch) {
          flush().catch(() => {});
        } else {
          schedule();
        }
      } catch (error) {
        logger.warn?.('BigQuery logEvent failed: %s', error?.message ?? error);
      }
    },

    flush() {
      return flush().catch(() => false);
    },

    pendingCount() {
      return buffer.length;
    },

    /** Best-effort flush for shutdown. Waits at most waitMs. */
    async stop({ waitMs = 4000 } = {}) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (flushing) {
        await Promise.race([
          flushing,
          new Promise((resolve) => setTimeout(resolve, waitMs)),
        ]);
      }
      if (buffer.length > 0) {
        await Promise.race([
          flush(),
          new Promise((resolve) => setTimeout(resolve, waitMs)),
        ]);
      }
    },
  };

  return api;
}

/** Run one SELECT with the BigQuery jobs.query endpoint. Used by logs:summary. */
export async function runBigQueryQuery({
  query,
  projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT,
  credentials,
  fetchImpl = fetch,
  maxResults = 100,
}) {
  const account = credentials ?? JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? '{}');
  const { token } = await getGoogleAccessToken(account, { fetchImpl });
  const url =
    `https://bigquery.googleapis.com/bigquery/v2/projects/` +
    `${encodeURIComponent(projectId)}/queries`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, useLegacySql: false, maxResults }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`BigQuery query failed with ${response.status}: ${detail.slice(0, 300)}`);
  }
  const data = await response.json();
  const fields = (data?.schema?.fields ?? []).map((field) => field.name);
  return (data?.rows ?? []).map((row) => {
    const item = {};
    (row?.f ?? []).forEach((cell, index) => {
      item[fields[index] ?? String(index)] = cell?.v;
    });
    return item;
  });
}
