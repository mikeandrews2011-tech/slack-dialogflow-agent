import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_CLOCK_SKEW_SECONDS = 60 * 5;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const SLACK_GET_UPLOAD_URL =
  'https://slack.com/api/files.getUploadURLExternal';
const SLACK_COMPLETE_UPLOAD_URL =
  'https://slack.com/api/files.completeUploadExternal';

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
  fetchImpl = fetch,
}) {
  const body = {
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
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
      ...(initialComment ? { initial_comment: initialComment } : {}),
    }),
  });
  return readSlackResult(completeResponse, 'files.completeUploadExternal');
}
