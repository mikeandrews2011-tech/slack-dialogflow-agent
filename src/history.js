import {
  DEFAULT_BQ_DATASET,
  DEFAULT_BQ_PROJECT,
  DEFAULT_BQ_TABLE,
  runBigQueryQuery,
} from './bigquery.js';
import { normalizeRecordTime, projectDetailsFromRow } from './project-record.js';

export const HISTORY_TTL_MS = 60 * 1000;
export const HISTORY_TIMEOUT_MS = 1500;
export const HISTORY_MAX_ROWS = 20;
export const HISTORY_FILE_MAX_ROWS = 20;
export const HISTORY_QUERY_LIMIT = 80;
export const NO_HISTORY_REPLY =
  'I do not have any saved conversation history for you yet.';

const MAX_ITEM_CHARS = 400;
const MAX_CONTEXT_CHARS = 4000;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

// Questions about earlier messages. With no saved history, answer plainly
// instead of letting the model guess.
const RECALL_RE =
  /\b(?:what did (?:i|we) (?:say|talk about|discuss|tell you)|what (?:did we|have we|were we) (?:talk|talking|discuss)|do you (?:remember|recall)|what (?:was|were) (?:my|our)|did i (?:say|tell|mention)|remind me what i)\b/i;

export function isRecallQuestion(text) {
  return RECALL_RE.test(String(text ?? ''));
}

function clean(value, max = MAX_ITEM_CHARS) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return '';
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function metaValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

/** Build the short background block for the AI prompt, oldest first. */
export function buildHistoryContext(rows, { files = [] } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const posted = Array.isArray(files) ? files : [];
  const lines = ['Recent conversation with this user, oldest first:'];
  if (list.length === 0) {
    lines.push('(none saved yet)');
    lines.push(
      'There is no saved conversation history for this user yet. If the user asks about earlier messages, say honestly that there is no saved history yet. If the user refers to an earlier topic, ask plainly which team or topic they mean.',
    );
    if (posted.length > 0) {
      lines.push('Files the bot posted in this chat, oldest first:');
      for (const file of posted) {
        const fileName = clean(file?.fileName ?? file?.name) || 'posted file';
        const fileId = clean(file?.fileId ?? file?.id);
        lines.push(
          `Bot posted file: ${fileName}${fileId ? ` (file id ${fileId})` : ''}`,
        );
      }
      lines.push(
        'Never say you do not have a picture that the bot posted earlier. Use the posted file name and file id from this history. To send an earlier picture again, call messenger_send with picture_name set to that file name.',
      );
    }
    lines.push(
      'There is no project record saved for this user. If the user asks about a project, say plainly that no project request was sent and nothing is being built. The bot has no team, studio, voice-over people, or deadlines.',
    );
    return lines.join('\n');
  }
  let size = 0;
  for (const row of list) {
    const isProject = row?.kind === 'project_request';
    const question = isProject
      ? projectDetailsFromRow(row)
      : clean(row?.question);
    const answer = clean(row?.answer);
    const block = isProject
      ? `Project record - project request sent at ${clean(row?.ts, 80) || 'unknown time'}: ${question}`
      : `User: ${question}\nBot: ${answer}`;
    if (size + block.length > MAX_CONTEXT_CHARS) {
      break;
    }
    lines.push(block);
    size += block.length;
  }
  if (posted.length > 0 && size < MAX_CONTEXT_CHARS) {
    lines.push('Files the bot posted in this chat, oldest first:');
    for (const file of posted) {
      const fileName = clean(file?.fileName ?? file?.name) || 'posted file';
      const fileId = clean(file?.fileId ?? file?.id);
      const line = `Bot posted file: ${fileName}${fileId ? ` (file id ${fileId})` : ''}`;
      if (size + line.length > MAX_CONTEXT_CHARS) {
        break;
      }
      lines.push(line);
      size += line.length;
    }
  }
  lines.push(
    'Use this only as background about earlier messages with this user. You may use it to answer questions about what was said before. Use this history to resolve short follow-ups like "they", "there", "next game", or "what about the Twins", and picture references like "the one from before", "it is in chat", or "the Bee Bop picture". Only ask which team or topic the user means when this history truly does not name it. If the history does not show it, say plainly that you do not see it.',
  );
  if (posted.length > 0) {
    lines.push(
      'Never say you do not have a picture that the bot posted earlier. Use the posted file name and file id from this history. To send an earlier picture again, call messenger_send with picture_name set to that file name.',
    );
  }
  lines.push(
    'For a project record row, use only the request text and sent time shown. Never say any project work is in progress, started, booked, staffed, scheduled, or finished unless a tool result or record in this turn says so. The bot has no team, studio, voice-over people, or deadlines.',
  );
  return lines.join('\n');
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
 * Load recent Slack DM chat rows for one user from BigQuery. Results are
 * cached per user for about 60 seconds. A slow or failed query returns no
 * memory so the reply is not delayed.
 */
export function createSlackHistory({
  projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT,
  dataset = process.env.BIGQUERY_DATASET || DEFAULT_BQ_DATASET,
  table = DEFAULT_BQ_TABLE,
  credentials,
  fetchImpl = fetch,
  logger = console,
  ttlMs = HISTORY_TTL_MS,
  timeoutMs = HISTORY_TIMEOUT_MS,
  maxRows = HISTORY_MAX_ROWS,
  now = () => Date.now(),
} = {}) {
  const cache = new Map();
  const empty = { rows: [], files: [], context: '', ok: false };

  function queryFor(userId) {
    const source = `\`${projectId}.${dataset}.${table}\``;
    return [
      'SELECT question, answer, kind, ts, meta FROM',
      source,
      `WHERE user_id = '${userId}'`,
      "AND kind IN ('chat', 'voice_web', 'project_request', 'bot_posted_file')",
      'AND ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)',
      'ORDER BY ts DESC',
      `LIMIT ${HISTORY_QUERY_LIMIT}`,
    ].join(' ');
  }

  async function load(userId) {
    const id = typeof userId === 'string' ? userId.trim() : '';
    if (!id || !USER_ID_RE.test(id)) {
      return empty;
    }

    const current = now();
    const hit = cache.get(id);
    if (hit && current - hit.at < ttlMs) {
      return hit.value;
    }

    let result;
    try {
      const query = queryFor(id);
      const raced = await withTimeout(
        runBigQueryQuery({
          query,
          projectId,
          credentials,
          fetchImpl,
        }),
        timeoutMs,
      );
      if (raced.timedOut) {
        logger.warn?.('Slack history query timed out; replying without memory.');
        return { rows: [], files: [], context: '', ok: false };
      }
      const raw = Array.isArray(raced.value) ? raced.value : [];
      const mapped = raw.map((row) => {
        const kind =
          typeof row?.kind === 'string' && row.kind.trim()
            ? row.kind.trim()
            : 'chat';
        const meta = metaValue(row?.meta);
        const fileName = clean(meta.fileName ?? meta.filename ?? meta.name ?? row?.question);
        const fileId = clean(meta.fileId ?? meta.file_id ?? row?.answer);
        return {
          kind,
          question:
            kind === 'bot_posted_file'
              ? fileName
              : clean(row?.question),
          answer:
            kind === 'bot_posted_file' ? fileId : clean(row?.answer),
          ts: normalizeRecordTime(row?.ts),
          ...(kind === 'bot_posted_file'
            ? {
                fileName,
                fileId,
                channel: clean(meta.channel),
                title: clean(meta.title),
              }
            : {}),
        };
      });
      const fileRows = mapped
        .filter(
          (row) =>
            row.kind === 'bot_posted_file' &&
            (row.fileName || row.fileId),
        )
        .reverse()
        .slice(-HISTORY_FILE_MAX_ROWS);
      const rows = mapped
        .filter((row) => row.kind !== 'bot_posted_file')
        .filter((row) => row.question && row.answer)
        .slice(0, maxRows)
        .reverse();
      result = {
        rows,
        files: fileRows,
        context: buildHistoryContext(rows, { files: fileRows }),
        ok: true,
      };
    } catch (error) {
      logger.warn?.(
        'Slack history query failed; replying without memory: %s',
        error?.message ?? error,
      );
      return { rows: [], files: [], context: '', ok: false };
    }

    cache.set(id, { at: current, value: result });
    while (cache.size > 500) {
      cache.delete(cache.keys().next().value);
    }
    return result;
  }

  return {
    load,
    /** Drop one cached user so the next Slack reply sees fresh voice turns. */
    invalidate(userId) {
      const id = typeof userId === 'string' ? userId.trim() : '';
      if (id) {
        cache.delete(id);
      } else {
        cache.clear();
      }
    },
    clear() {
      cache.clear();
    },
  };
}
