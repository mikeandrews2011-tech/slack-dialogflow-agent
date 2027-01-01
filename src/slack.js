import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_CLOCK_SKEW_SECONDS = 60 * 5;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const SLACK_AUTH_TEST_URL = 'https://slack.com/api/auth.test';
const SLACK_GET_UPLOAD_URL =
  'https://slack.com/api/files.getUploadURLExternal';
const SLACK_COMPLETE_UPLOAD_URL =
  'https://slack.com/api/files.completeUploadExternal';
const SLACK_FILES_LIST_URL = 'https://slack.com/api/files.list';
const MAX_SLACK_FILE_BYTES = 20 * 1024 * 1024;

/**
 * Check that a request really came from Slack.
 * Slack signs "v0:<timestamp>:<raw body>" with HMAC-SHA256.
 */
export function verifySlackSignature({
  signingSecret,
  timestamp,
  signature,
  rawBody,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (
    !signingSecret ||
    typeof timestamp !== 'string' ||
    !/^\d+$/.test(timestamp) ||
    typeof signature !== 'string' ||
    typeof rawBody !== 'string'
  ) {
    return false;
  }

  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) {
    return false;
  }

  const expected =
    'v0=' +
    createHmac('sha256', signingSecret)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');

  const providedBuffer = Buffer.from(signature, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');

  return (
    providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

/**
 * Post a text reply with chat.postMessage.
 * chat.postMessage can return HTTP 200 with { ok: false }, so check both.
 */
export async function postSlackMessage({
  token,
  channel,
  text,
  threadTs,
  blocks,
  fetchImpl = fetch,
}) {
  const body = {
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(Array.isArray(blocks) && blocks.length > 0 ? { blocks } : {}),
  };

  const response = await fetchImpl(SLACK_POST_MESSAGE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`Slack chat.postMessage returned HTTP ${response.status}.`);
  }

  const result = await response.json().catch(() => ({}));
  if (!result.ok) {
    throw new Error(
      `Slack chat.postMessage failed: ${result.error ?? 'unknown_error'}.`,
    );
  }

  return result;
}

/**
 * Download a private Slack file, such as a voice clip, with the bot token in
 * an Authorization header. The URL must be a Slack host, and the file size is
 * capped so a large upload cannot use too much memory.
 */
export async function downloadSlackFile({
  token,
  url,
  maxBytes = MAX_SLACK_FILE_BYTES,
  fetchImpl = fetch,
}) {
  if (!token) {
    throw new Error('A Slack bot token is required to download files.');
  }
  let fileUrl;
  try {
    fileUrl = new URL(url);
  } catch {
    throw new Error('Slack file URL is missing or invalid.');
  }
  if (
    fileUrl.protocol !== 'https:' ||
    !(
      fileUrl.hostname === 'slack.com' ||
      fileUrl.hostname.endsWith('.slack.com')
    )
  ) {
    throw new Error('Slack returned an unexpected file URL.');
  }

  const response = await fetchImpl(fileUrl.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'manual',
  });
  if (!response.ok) {
    throw new Error(`Slack file download returned HTTP ${response.status}.`);
  }

  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error('Slack file is too large.');
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) {
    throw new Error('Slack file is empty.');
  }
  if (bytes.length > maxBytes) {
    throw new Error('Slack file is too large.');
  }
  return bytes;
}

async function readSlackResult(response, method) {
  if (!response.ok) {
    throw new Error(`Slack ${method} returned HTTP ${response.status}.`);
  }
  const result = await response.json().catch(() => ({}));
  if (!result.ok) {
    throw new Error(
      `Slack ${method} failed: ${result.error ?? 'unknown_error'}.`,
    );
  }
  return result;
}

/** Cheap read-only Slack check for the tools check route. */
export async function slackAuthTest({
  token,
  fetchImpl = fetch,
  timeoutMs = 4000,
} = {}) {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value) {
    throw new Error('A Slack bot token is required.');
  }
  const response = await fetchImpl(SLACK_AUTH_TEST_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${value}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return readSlackResult(response, 'auth.test');
}

/**
 * List recent Slack files that the bot can see. Needs the files:read scope.
 * Used to find a named picture that was already posted in Mike's Slack DM.
 */
export async function listSlackFiles({
  token,
  count = 100,
  page = 1,
  fetchImpl = fetch,
  timeoutMs = 8000,
} = {}) {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value) {
    throw new Error('A Slack bot token is required to list files.');
  }
  const response = await fetchImpl(SLACK_FILES_LIST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${value}`,
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: new URLSearchParams({
      count: String(Math.max(1, Math.min(100, Number(count) || 100))),
      page: String(Math.max(1, Number(page) || 1)),
    }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result = await readSlackResult(response, 'files.list');
  return Array.isArray(result.files) ? result.files : [];
}

/**
 * Upload a file and share it in a channel or DM. Slack's files.upload is
 * retired, so this uses the three-step flow: files.getUploadURLExternal, POST
 * the bytes to the returned URL, then files.completeUploadExternal with
 * channel_id (and thread_ts for a thread). The app needs the files:write scope.
 */
export async function uploadSlackFile({
  token,
  channel,
  threadTs,
  filename,
  title,
  content,
  contentType = 'application/octet-stream',
  initialComment,
  blocks,
  fetchImpl = fetch,
}) {
  if (!channel) {
    throw new Error('A Slack channel is required to share a file.');
  }
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content ?? []);
  if (bytes.length === 0) {
    throw new Error('A file needs at least one byte.');
  }
  const safeName =
    String(filename ?? 'file.bin')
      .replace(/[^\w.-]+/g, '_')
      .slice(0, 80) || 'file.bin';

  const startResponse = await fetchImpl(SLACK_GET_UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body: new URLSearchParams({
      filename: safeName,
      length: String(bytes.length),
    }).toString(),
  });
  const started = await readSlackResult(
    startResponse,
    'files.getUploadURLExternal',
  );

  let uploadUrl;
  try {
    uploadUrl = new URL(started.upload_url);
  } catch {
    throw new Error('Slack did not return an upload URL.');
  }
  if (
    uploadUrl.protocol !== 'https:' ||
    !(
      uploadUrl.hostname === 'slack.com' ||
      uploadUrl.hostname.endsWith('.slack.com')
    )
  ) {
    throw new Error('Slack returned an unexpected upload URL.');
  }
  if (!started.file_id) {
    throw new Error('Slack did not return a file id.');
  }

  const uploadResponse = await fetchImpl(uploadUrl.toString(), {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: bytes,
  });
  if (!uploadResponse.ok) {
    throw new Error(
      `Slack file upload returned HTTP ${uploadResponse.status}.`,
    );
  }

  const completeResponse = await fetchImpl(SLACK_COMPLETE_UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      files: [{ id: started.file_id, title: title || safeName }],
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      // Slack ignores blocks when initial_comment is set, so send one or the
      // other. With blocks, the comment text is a section block in the list.
      ...(Array.isArray(blocks) && blocks.length > 0
        ? { blocks }
        : initialComment
          ? { initial_comment: initialComment }
          : {}),
    }),
  });
  return readSlackResult(completeResponse, 'files.completeUploadExternal');
}
