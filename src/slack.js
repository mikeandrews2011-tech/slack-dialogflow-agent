import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_CLOCK_SKEW_SECONDS = 60 * 5;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';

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
