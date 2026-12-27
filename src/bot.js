import { createHash } from 'node:crypto';

import {
  answerMessage,
  DIALOGFLOW_ERROR_REPLY,
  needsSmartAnswer,
} from './brain.js';
import { HELP_REPLY } from './help.js';
import { talkLiveBlocks } from './talk-live.js';
import {
  parseSportsQuestion,
  teamFromText,
  WHICH_TEAM_REPLY,
} from './phone.js';
import {
  AUDIO_FAILURE_REPLY,
  audioFilename,
  audioMimeType,
  isAudioLikeFile,
  isSupportedAudioFile,
  MAX_AUDIO_BYTES,
} from './transcribe.js';
import {
  isSystemCheckRequest,
  SYSTEM_CHECK_FAILED_REPLY,
} from './system-check.js';
import {
  parseVoiceRequest,
  sendVoiceClip,
  stripVoiceSuffix,
  VOICE_NO_REPLY_TO_READ,
} from './voice.js';

export { DIALOGFLOW_ERROR_REPLY };

export const PROJECT_REQUEST_SENT_LINE =
  "Got it. I sent this to Freebuff. I'll tell you when it is under way.";
// What the user sees when the bot accepts a project request.
export const PROJECT_REQUEST_REPLY = "I'll get that started";
export const VOICE_PROJECT_REQUEST_SENT_REPLY = PROJECT_REQUEST_REPLY;
export const VOICE_PROJECT_REQUEST_FAILED_REPLY =
  'Sorry, I could not start that right now. Please try again.';

const MAX_SEEN_EVENTS = 1000;
const DEFAULT_MEMORY_TTL_MS = 30 * 60 * 1000;

// Project requests are relay commands for the Freebuff agent. They go to the
// relay, not the AI or Dialogflow. Openers like "start project" or
// "can you start a project ..." always count. Natural asks like
// "make me a song" or "picture of a green house" count too, but questions
// and small chat asks stay with the AI.
const START_PROJECT_RE =
  /^(?:(?:please|(?:can|could|would|will)\s+you|i(?:['\u2019]d|\s+would)\s+like\s+to|i\s+want\s+to|let['\u2019]s)\s+)*(?:start(?:ing)?|begin(?:ning)?)\s+(?:(?:a|an|the|my|some|new)\s+)?projects?(?=\s|[?!.,]|$)/i;
const PROJECT_QUESTION_RE =
  /^(?:what|why|how|who|when|where|which|is|are|was|were|do|does|did|should)\b/i;
const PROJECT_ASK_VERB_RE =
  /^(?:(?:please|(?:can|could|would|will)\s+you|i\s+(?:want|need)\s+(?:you\s+)?to|i(?:['\u2019]d|\s+would)\s+like\s+(?:you\s+)?to)\s+)*(make|create|build|draw|design|generate)\b/i;
const MAKE_NOT_PROJECT_RE =
  /\b(?:list|sentence|summary|note|decision|choice|guess|joke|laugh|suggestion|recommend\w*|comparison|calculation|plan|schedule|point|difference|correction|excuse|prediction|estimate|mistake|sense|sure|it|this|that)\b|^the\b/i;
const PROJECT_NOUN_RE =
  /^(?:a\s+|an\s+|some\s+)?(?:(?:picture|image|drawing|painting|photo)\s+of\b|(?:song|video|game|app|website|web\s+page|web\s+app|logo|poster)\b)/i;
const NOUN_NOT_PROJECT_RE =
  /\b(?:lyrics|meaning|release|date|cast|trailer|price|review|reviews|store|recap|summary|ending|plot)\b|^of\b/i;

/**
 * Return the project request details for a Slack DM text, or null when the
 * text is not a project request. The text is collapsed to one line so the
 * first reply line can start with "PROJECT REQUEST:".
 */
export function parseProjectRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) {
    return null;
  }

  const start = value.match(START_PROJECT_RE);
  if (start) {
    const details = value
      .slice(start[0].length)
      .replace(/^[\s,;:?!.-]+/, '')
      .trim();
    return { details, explicit: true };
  }

  if (PROJECT_QUESTION_RE.test(value)) {
    return null;
  }

  const verb = value.match(PROJECT_ASK_VERB_RE);
  if (verb) {
    const rest = value.slice(verb[0].length).trim();
    if (!rest) {
      return null;
    }
    if (verb[1].toLowerCase() === 'make' && MAKE_NOT_PROJECT_RE.test(rest)) {
      return null;
    }
    return { details: value, explicit: false };
  }

  if (value.endsWith('?')) {
    return null;
  }

  const noun = value.match(PROJECT_NOUN_RE);
  if (noun) {
    const rest = value.slice(noun[0].length).trim();
    if (!rest || NOUN_NOT_PROJECT_RE.test(rest)) {
      return null;
    }
    return { details: value, explicit: false };
  }

  return null;
}

/**
 * Build the two-line Slack DM message that the project relay reads. The first
 * line must start with "PROJECT REQUEST:".
 */
export function buildProjectRequestReply(details) {
  return `PROJECT REQUEST: ${details || '(no details yet)'}\n${PROJECT_REQUEST_SENT_LINE}`;
}

/**
 * The one Slack relay for project requests. Slack DMs and the voice answer
 * path both use this function so they post the same message. Returns the
 * posted text.
 */
export async function postProjectRequest({
  postMessage,
  channel,
  details,
  threadTs,
  blocks,
}) {
  // The relay payload (details) stays in the project_request log row and the
  // internal call path. The user only sees the short seamless reply.
  const text = PROJECT_REQUEST_REPLY;
  await postMessage({
    channel,
    text,
    threadTs,
    ...(blocks ? { blocks } : {}),
  });
  return text;
}

function createSessionId(parts) {
  return createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 32);
}

function stripBotMentions(text) {
  return String(text ?? '')
    .replace(/<@[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn a Slack event callback into a message for Dialogflow, or null if the
 * event is not a user DM or a channel mention that the bot should answer.
 */
export function extractSlackMessage(payload) {
  if (payload?.type !== 'event_callback') {
    return null;
  }

  const event = payload.event;
  // Ignore bot messages (including the bot's own messages) and subtypes other
  // than file_share, which is how Slack sends uploaded files and voice clips.
  if (
    !event ||
    event.bot_id ||
    (event.subtype && event.subtype !== 'file_share')
  ) {
    return null;
  }

  const teamId = payload.team_id ?? '';
  const user = event.user ?? '';

  if (event.type === 'app_mention') {
    if (!event.channel || !event.ts) {
      return null;
    }

    const text = stripBotMentions(event.text);
    if (!text) {
      return null;
    }

    // Reply in the same thread. A top-level mention starts a new thread.
    const threadTs = event.thread_ts ?? event.ts;

    return {
      channel: event.channel,
      text,
      threadTs,
      userId: user,
      conversationKey: `${event.channel}:${threadTs}`,
      sessionId: createSessionId([
        teamId,
        'app_mention',
        event.channel,
        user,
        threadTs,
      ]),
    };
  }

  if (event.type === 'message' && event.channel_type === 'im') {
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    const files = Array.isArray(event.files) ? event.files : [];
    const audioFile = files.find(isSupportedAudioFile) ?? null;
    const unsupportedAudio = !audioFile && files.some(isAudioLikeFile);

    if (!event.channel || (!text && !audioFile && !unsupportedAudio)) {
      return null;
    }

    const message = {
      channel: event.channel,
      text,
      threadTs: event.thread_ts,
      userId: user,
      isDm: true,
      conversationKey: event.thread_ts
        ? `${event.channel}:${event.thread_ts}`
        : event.channel,
      sessionId: createSessionId([teamId, 'im', event.channel, user]),
    };

    // A voice clip or audio file with no text goes to speech-to-text.
    if (!text && audioFile) {
      return { ...message, audioFile };
    }
    if (!text && unsupportedAudio) {
      return { ...message, audioUnsupported: true };
    }
    return message;
  }

  return null;
}

/**
 * Send one Slack message to the shared brain and post the reply back to Slack.
 * Voice commands stay Slack-only; all other replies use answerMessage.
 */
export async function processSlackEvent(
  payload,
  {
    dialogflow,
    ai,
    backupAi,
    memory,
    postMessage,
    speech,
    uploadFile,
    transcribe,
    downloadFile,
    fastPath,
    history,
    systemCheck,
    linkSummaries,
    eventLogger,
    talkLiveUrl,
    talkLiveUserId,
    logger = console,
  },
) {
  const message = extractSlackMessage(payload);
  if (!message) {
    return false;
  }

  // The Talk live button goes only on top-level DMs from Mike. Channels,
  // threads, other users, help replies, and errors stay without it.
  const canTalkLive = Boolean(
    message.isDm &&
      !message.threadTs &&
      talkLiveUrl &&
      talkLiveUserId &&
      message.userId === talkLiveUserId,
  );

  function isErrorOrHelpText(text) {
    const value = String(text ?? '').trim();
    if (!value || value === HELP_REPLY) {
      return true;
    }
    return /^(?:Sorry, I could not|I do not have a fresh score|The score service did not|The system check could not)/i.test(
      value,
    );
  }

  function talkLiveTextBlocks(text) {
    if (!canTalkLive || isErrorOrHelpText(text)) {
      return undefined;
    }
    return talkLiveBlocks(talkLiveUrl, { text });
  }

  function talkLiveReplyBlocks(text) {
    if (!canTalkLive || replyError) {
      return undefined;
    }
    if (
      outcome?.path === 'help' ||
      outcome?.path === 'error' ||
      outcome?.path === 'fallback' ||
      outcome?.dialogflowFailed
    ) {
      return undefined;
    }
    return talkLiveTextBlocks(text);
  }

  const startedAt = Date.now();
  const logEvent = (event) => {
    try {
      eventLogger?.logEvent?.(event);
    } catch {
      // Logging must never delay or break a reply.
    }
  };

  async function replyWithAudioFailure(error) {
    logEvent({
      kind: 'voice_clip',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      ok: false,
      error: String(error?.message ?? error ?? 'Audio could not be used.'),
      durationMs: Date.now() - startedAt,
      meta: { channel: message.channel, threadTs: message.threadTs, step: 'transcribe' },
    });
    try {
      await postMessage({
        channel: message.channel,
        text: AUDIO_FAILURE_REPLY,
        threadTs: message.threadTs,
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
  }

  let messageText = message.text;

  // Voice clips and audio files are turned into text, then answered like a
  // typed message. A failure posts a short plain line and asks for text.
  if (message.audioUnsupported) {
    await replyWithAudioFailure('Unsupported audio type.');
    return true;
  }
  if (message.audioFile) {
    const file = message.audioFile;
    try {
      if (
        !transcribe ||
        typeof transcribe.transcribe !== 'function' ||
        typeof downloadFile !== 'function'
      ) {
        throw new Error('Voice transcription is not configured.');
      }
      if (Number(file.size) > MAX_AUDIO_BYTES) {
        throw new Error('Audio file is too large.');
      }
      const audio = await downloadFile(file);
      const transcript = await transcribe.transcribe({
        audio,
        mimeType: audioMimeType(file),
        filename: audioFilename(file),
      });
      messageText = String(transcript ?? '').trim();
      if (!messageText) {
        throw new Error('Transcription was empty.');
      }
      logEvent({
        kind: 'voice_clip',
        source: 'slack',
        sessionId: message.sessionId,
        userId: message.userId,
        question: messageText,
        ok: true,
        durationMs: Date.now() - startedAt,
        meta: { channel: message.channel, threadTs: message.threadTs, step: 'transcribe' },
      });
    } catch (error) {
      logger.error(
        'Voice clip transcription failed: %s',
        error?.message ?? error,
      );
      await replyWithAudioFailure(error);
      return true;
    }
  }

  // The Dialogflow agent voice is tried first for every voice clip.
  const synthesizeVoice =
    typeof dialogflow?.synthesizeVoice === 'function'
      ? (text) => dialogflow.synthesizeVoice(text)
      : undefined;

  // Voice clip commands are handled here, before Dialogflow.
  const voiceRequest = parseVoiceRequest(messageText);
  if (voiceRequest) {
    if (voiceRequest.mode === 'last') {
      const history = memory?.get(message.conversationKey) ?? [];
      const lastReply =
        [...history]
          .reverse()
          .find((entry) => entry.role === 'model')?.text ?? '';
      if (!lastReply) {
        try {
          await postMessage({
            channel: message.channel,
            text: VOICE_NO_REPLY_TO_READ,
            threadTs: message.threadTs,
          });
        } catch (error) {
          logger.error('Slack reply failed: %s', error?.message ?? error);
        }
        return true;
      }
      const clipBlocks = isErrorOrHelpText(lastReply)
        ? undefined
        : talkLiveTextBlocks('Voice clip of my last reply.');
      await sendVoiceClip({
        speech,
        synthesizeVoice,
        uploadFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: lastReply,
        comment: 'Voice clip of my last reply.',
        ...(clipBlocks ? { blocks: clipBlocks } : {}),
        logger,
      });
      logEvent({
        kind: 'voice_clip',
        source: 'slack',
        sessionId: message.sessionId,
        userId: message.userId,
        question: messageText,
        answer: lastReply,
        ok: true,
        durationMs: Date.now() - startedAt,
        meta: { channel: message.channel, threadTs: message.threadTs, step: 'reply' },
      });
      return true;
    }
    const voiceBlocks = isErrorOrHelpText(voiceRequest.text)
      ? undefined
      : talkLiveTextBlocks('Voice clip.');
    await sendVoiceClip({
      speech,
      synthesizeVoice,
      uploadFile,
      postMessage,
      channel: message.channel,
      threadTs: message.threadTs,
      text: voiceRequest.text,
      comment: 'Voice clip.',
      ...(voiceBlocks ? { blocks: voiceBlocks } : {}),
      logger,
    });
    logEvent({
      kind: 'voice_clip',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: voiceRequest.text,
      ok: true,
      durationMs: Date.now() - startedAt,
      meta: { channel: message.channel, threadTs: message.threadTs, step: 'reply' },
    });
    return true;
  }

  // Project requests are relay commands. They do not go to the AI or
  // Dialogflow. Only Slack DMs use them. The relay log keeps the same
  // PROJECT REQUEST row; the user only sees the short confirmation.
  const projectRequest = message.isDm
    ? parseProjectRequest(messageText)
    : null;
  if (projectRequest) {
    const details = projectRequest.details;
    const projectReply = buildProjectRequestReply(details);
    logEvent({
      kind: 'project_request',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: projectReply,
      intent: 'project_request',
      durationMs: Date.now() - startedAt,
      ok: true,
      meta: {
        channel: message.channel,
        threadTs: message.threadTs,
        path: 'project_request',
        ...(details ? {} : { noDetails: true }),
      },
    });
    const projectBlocks = talkLiveTextBlocks(PROJECT_REQUEST_REPLY);
    try {
      await postProjectRequest({
        postMessage,
        channel: message.channel,
        details,
        threadTs: message.threadTs,
        blocks: projectBlocks,
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
    return true;
  }

  // "system check" in a Slack DM answers directly from BigQuery. It skips
  // the AI and Dialogflow.
  if (message.isDm && isSystemCheckRequest(messageText)) {
    let result;
    try {
      if (typeof systemCheck !== 'function') {
        throw new Error('System check is not configured.');
      }
      result = await systemCheck(messageText);
      if (!result || typeof result.report !== 'string') {
        throw new Error('System check returned no report.');
      }
    } catch (error) {
      logger.error('System check failed: %s', error?.message ?? error);
      result = {
        ok: false,
        report: SYSTEM_CHECK_FAILED_REPLY,
        error: String(error?.message ?? error),
      };
    }
    const ok = result.ok !== false;
    logEvent({
      kind: 'system_check',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: result.report,
      intent: 'system_check',
      durationMs: Date.now() - startedAt,
      ok,
      error: ok ? undefined : String(result.error ?? 'System check failed.'),
      meta: {
        channel: message.channel,
        threadTs: message.threadTs,
        path: 'system_check',
      },
    });
    const reportBlocks = ok ? talkLiveTextBlocks(result.report) : undefined;
    try {
      await postMessage({
        channel: message.channel,
        text: result.report,
        threadTs: message.threadTs,
        ...(reportBlocks ? { blocks: reportBlocks } : {}),
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
    return true;
  }

  // "what time is it out loud" adds a voice clip to the normal reply.
  const strippedVoice = stripVoiceSuffix(messageText);
  const voiceAnswer = strippedVoice.voice && Boolean(strippedVoice.text);
  const inputText = voiceAnswer ? strippedVoice.text : messageText;

  async function replyToSlack(replyText, comment) {
    if (voiceAnswer) {
      const clipBlocks = talkLiveReplyBlocks(comment ?? replyText);
      await sendVoiceClip({
        speech,
        synthesizeVoice,
        uploadFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: replyText,
        comment: comment ?? replyText,
        ...(clipBlocks ? { blocks: clipBlocks } : {}),
        logger,
      });
      return;
    }
    const blocks = talkLiveReplyBlocks(replyText);
    await postMessage({
      channel: message.channel,
      text: replyText,
      threadTs: message.threadTs,
      ...(blocks ? { blocks } : {}),
    });
  }

  let fallbackReply = '';
  let outcome = null;
  let replyError = null;
  // Slack DMs can use recent BigQuery history as background for the AI.
  // Fast paths return above this point, so they skip the history query.
  const loadHistory =
    message.isDm && typeof history?.load === 'function'
      ? () => history.load(message.userId)
      : undefined;

  // Find the team for a short sports follow-up like "when is there next
  // game". In-memory messages come first, then BigQuery history (capped).
  async function resolveSportsTeam() {
    const entries = memory?.get(message.conversationKey) ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const team = teamFromText(entries[i]?.text);
      if (team) {
        return { team };
      }
    }
    if (typeof history?.load === 'function') {
      try {
        const loaded = await history.load(message.userId);
        if (!loaded?.ok) {
          return { unknown: true };
        }
        const rows = Array.isArray(loaded.rows) ? loaded.rows : [];
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const team =
            teamFromText(rows[i]?.question) || teamFromText(rows[i]?.answer);
          if (team) {
            return { team };
          }
        }
        return { none: true };
      } catch (error) {
        logger.error(
          'Sports team history lookup failed: %s',
          error?.message ?? error,
        );
        return { unknown: true };
      }
    }
    return { none: true };
  }

  try {
    // Quick answers (time, weather, news, music, scores) win over the AI and
    // Dialogflow because they are fastest.
    let fastReply = '';
    try {
      // A sports follow-up with no team name takes the team from recent
      // messages. If the history truly has no team, ask which team.
      let sportsTeam = '';
      let askTeam = false;
      const sportsQuestion = message.isDm
        ? parseSportsQuestion(inputText)
        : null;
      if (
        sportsQuestion?.matched &&
        !sportsQuestion.team &&
        sportsQuestion.followUp
      ) {
        const resolved = await resolveSportsTeam();
        if (resolved?.team) {
          sportsTeam = resolved.team;
        } else if (resolved?.none) {
          askTeam = true;
        }
      }
      if (askTeam) {
        fastReply = WHICH_TEAM_REPLY;
      } else if (typeof fastPath === 'function') {
        try {
          const fastOutcome = await fastPath(inputText, {
            slackLinks: true,
            ...(sportsTeam ? { sportsTeam } : {}),
          });
          if (fastOutcome?.handled && fastOutcome.reply) {
            fastReply = String(fastOutcome.reply);
          }
        } catch (error) {
          logger.error('Slack fast path failed: %s', error?.message ?? error);
        }
      }
    } catch (error) {
      logger.error(
        'Slack sports follow-up failed: %s',
        error?.message ?? error,
      );
    }
    if (fastReply) {
      outcome = {
        reply: fastReply,
        handled: false,
        intentName: 'fast_path',
        path: 'fast_path',
      };
      fallbackReply = fastReply;
      // Keep fast-path answers in the session memory for follow-ups.
      memory?.add?.(message.conversationKey, 'user', inputText);
      memory?.add?.(message.conversationKey, 'model', fastReply);
    } else {
      outcome = await answerMessage({
        text: inputText,
        userId: message.userId,
        conversationKey: message.conversationKey,
        sessionId: message.sessionId,
        dialogflow,
        ai,
        backupAi,
        memory,
        // Slack: the stronger AI model answers first. Dialogflow set answers
        // are the fallback. Tool requests skip Dialogflow and go to the tools.
        aiFirst: true,
        skipDialogflow: needsSmartAnswer(inputText),
        ...(loadHistory ? { loadHistory } : {}),
        ...(linkSummaries ? { linkSummaries } : {}),
        logger,
      });
      fallbackReply = outcome.reply;
    }
  } catch (error) {
    replyError = error;
    logger.error('Message handling failed: %s', error?.message ?? error);
  }

  logEvent({
    kind: replyError ? 'error' : 'chat',
    source: 'slack',
    sessionId: message.sessionId,
    userId: message.userId,
    question: inputText,
    answer: fallbackReply,
    intent: outcome?.intentName || undefined,
    durationMs: Date.now() - startedAt,
    ok: !replyError,
    error: replyError ? String(replyError?.message ?? replyError) : undefined,
    meta: {
      channel: message.channel,
      threadTs: message.threadTs,
      ...(outcome?.path ? { path: outcome.path } : {}),
      ...(voiceAnswer ? { voiceClip: true } : {}),
      ...(outcome?.handled ? { handled: true } : {}),
      ...(typeof outcome?.memoryRows === 'number'
        ? { memoryUsed: outcome.memoryUsed === true, memoryRows: outcome.memoryRows }
        : {}),
      ...(Array.isArray(outcome?.aiErrors) && outcome.aiErrors.length > 0
        ? { aiErrors: outcome.aiErrors.slice(0, 4) }
        : {}),
    },
  });

  try {
    await replyToSlack(fallbackReply);
  } catch (error) {
    logger.error('Slack reply failed: %s', error?.message ?? error);
  }

  return true;
}

/**
 * Short in-memory history for each DM, channel thread, or phone call. This
 * helps the model understand follow-up messages. It is per-process, bounded,
 * and drops sessions that go quiet after ttlMs.
 */
export function createConversationMemory({
  maxMessages = 8,
  maxConversations = 500,
  ttlMs = DEFAULT_MEMORY_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const conversations = new Map();

  function prune() {
    const current = now();
    for (const [key, entry] of conversations) {
      if (current - entry.updatedAt > ttlMs) {
        conversations.delete(key);
      }
    }
  }

  return {
    get(key) {
      if (!key) {
        return [];
      }

      prune();
      const entry = conversations.get(key);
      return entry ? entry.messages.map((item) => ({ ...item })) : [];
    },

    add(key, role, text) {
      if (!key || !text) {
        return;
      }

      const value = String(text).trim();
      if (!value) {
        return;
      }

      prune();
      const entry = conversations.get(key) ?? {
        messages: [],
        updatedAt: now(),
      };
      entry.messages.push({ role, text: value });
      while (entry.messages.length > maxMessages) {
        entry.messages.shift();
      }
      entry.updatedAt = now();

      conversations.delete(key);
      conversations.set(key, entry);
      while (conversations.size > maxConversations) {
        conversations.delete(conversations.keys().next().value);
      }
    },
  };
}

/**
 * Keep a bounded in-memory list of event IDs so a Slack retry is not answered
 * twice. This is per-process; use a shared store if you run many instances.
 */
export function createEventDeduplicator(limit = MAX_SEEN_EVENTS) {
  const seen = new Set();

  return {
    firstTime(eventId) {
      if (!eventId) {
        return true;
      }

      if (seen.has(eventId)) {
        return false;
      }

      seen.add(eventId);
      if (seen.size > limit) {
        seen.delete(seen.values().next().value);
      }

      return true;
    },
  };
}
