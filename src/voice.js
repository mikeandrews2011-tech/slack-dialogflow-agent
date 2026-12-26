import { SPEECH_UNAVAILABLE_REPLY } from './speech.js';

export const VOICE_NO_REPLY_TO_READ =
  'I do not have a reply to read yet. Ask me something first, then say "say that out loud".';
export const VOICE_UPLOAD_FAILED_REPLY =
  'I made the voice clip, but I could not post it in Slack. Check that the Slack app has the files:write scope and was installed again.';

const LAST_REPLY_RE =
  /^(?:please\s+)?(?:(?:say|read|speak)\s+(?:(?:that|this|it)(?:\s+(?:out\s+loud|aloud))?|(?:out\s+loud|aloud))|(?:send|make|post)\s+(?:me\s+)?(?:a\s+)?voice\s+(?:clip|reply|message)|voice\s+(?:clip|reply)|audio\s+(?:clip|reply))[.!?]*$/i;

const COLON_RE =
  /^(?:please\s+)?(?:say|read|speak)\s+(?:(?:out\s+loud|aloud)|(?:this|that|it)\s+(?:out\s+loud|aloud))\s*[:,]\s*(.+)$/i;

const QUOTED_RE =
  /^(?:please\s+)?(?:say|read|speak|repeat)\s+["\u201c'](.+?)["\u201d'][.!?]*$/i;

const SUFFIX_RE =
  /^(?:please\s+)?(?:say|read|speak)\s+(.+?)\s+(?:out\s+loud|aloud)[.!?]*$/i;

/**
 * Find a voice clip command.
 * Returns { mode: 'last' } to read the last bot reply, { mode: 'text', text }
 * to read the given words, or null when the message is a normal request.
 */
export function parseVoiceRequest(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) {
    return null;
  }
  if (LAST_REPLY_RE.test(raw)) {
    return { mode: 'last' };
  }
  let match = raw.match(COLON_RE);
  if (match?.[1]?.trim()) {
    return { mode: 'text', text: match[1].trim().slice(0, 600) };
  }
  match = raw.match(QUOTED_RE);
  if (match?.[1]?.trim()) {
    return { mode: 'text', text: match[1].trim().slice(0, 600) };
  }
  match = raw.match(SUFFIX_RE);
  if (match?.[1]) {
    const value = match[1].trim();
    if (/^(that|this|it)$/i.test(value)) {
      return { mode: 'last' };
    }
    return { mode: 'text', text: value.slice(0, 600) };
  }
  return null;
}

/**
 * Remove a trailing "out loud" or "aloud" from a normal request, for example
 * "what time is it out loud" -> { text: 'what time is it', voice: true }.
 */
export function stripVoiceSuffix(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const match = raw.match(/^(.*\S)\s+(?:out\s+loud|aloud)[.!?]*$/i);
  if (!match) {
    return { text: raw, voice: false };
  }
  return { text: match[1].trim(), voice: true };
}

/**
 * Make a voice clip and post it in the same Slack conversation. If speech is
 * not available or the upload fails, post a plain text reply instead.
 */
export async function sendVoiceClip({
  speech,
  synthesizeVoice,
  uploadFile,
  postMessage,
  channel,
  threadTs,
  text,
  comment,
  blocks,
  logger = console,
}) {
  const plain = String(text ?? '').trim();
  let clip = null;

  // The Dialogflow agent voice comes first: it uses the voice picked in the
  // agent Settings, Speech menu.
  if (plain && typeof synthesizeVoice === 'function') {
    try {
      const agentClip = await synthesizeVoice(plain);
      if (agentClip?.audio?.length > 0) {
        clip = {
          audio: Buffer.from(agentClip.audio),
          mimeType: agentClip.mimeType || 'audio/mpeg',
          filename: agentClip.filename || 'reply.mp3',
          provider: 'dialogflow',
        };
      }
    } catch (error) {
      logger?.warn?.('Agent voice clip failed: %s', error?.message ?? error);
    }
  }

  if (!clip && speech && typeof speech.speak === 'function') {
    try {
      clip = await speech.speak(plain);
    } catch (error) {
      logger?.warn?.('Voice clip speech failed: %s', error?.message ?? error);
    }
  }

  if (!clip) {
    const message = `${SPEECH_UNAVAILABLE_REPLY}${plain ? `\n\n${plain}` : ''}`;
    try {
      await postMessage({ channel, text: message, threadTs });
    } catch (error) {
      logger?.error?.('Slack reply failed: %s', error?.message ?? error);
    }
    return 'unavailable';
  }

  if (typeof uploadFile === 'function') {
    try {
      const uploadBlocks =
        Array.isArray(blocks) && blocks.length > 0 ? blocks : undefined;
      await uploadFile({
        channel,
        threadTs,
        filename: clip.filename || 'reply.wav',
        title: 'Voice reply',
        content: clip.audio,
        contentType: clip.mimeType || 'audio/wav',
        ...(uploadBlocks
          ? { blocks: uploadBlocks }
          : { initialComment: comment || plain || 'Voice clip.' }),
      });
      return 'file';
    } catch (error) {
      logger?.error?.('Slack voice upload failed: %s', error?.message ?? error);
    }
  }

  const message = `${VOICE_UPLOAD_FAILED_REPLY}${plain ? `\n\n${plain}` : ''}`;
  try {
    await postMessage({ channel, text: message, threadTs });
  } catch (error) {
    logger?.error?.('Slack reply failed: %s', error?.message ?? error);
  }
  return 'uploadFailed';
}
