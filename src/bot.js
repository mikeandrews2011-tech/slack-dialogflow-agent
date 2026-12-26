import { createHash } from 'node:crypto';

import { HELP_REPLY, isHelpRequest } from './help.js';
import {
  parseVoiceRequest,
  sendVoiceClip,
  stripVoiceSuffix,
  VOICE_NO_REPLY_TO_READ,
} from './voice.js';

export const DIALOGFLOW_ERROR_REPLY =
  'Sorry, I could not get a reply from Dialogflow right now. Please try again later.';

const MAX_SEEN_EVENTS = 1000;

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
  if (!event || event.bot_id || event.subtype) {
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
    if (!event.channel || !text) {
      return null;
    }

    return {
      channel: event.channel,
      text,
      threadTs: event.thread_ts,
      userId: user,
      conversationKey: event.thread_ts
        ? `${event.channel}:${event.thread_ts}`
        : event.channel,
      sessionId: createSessionId([teamId, 'im', event.channel, user]),
    };
  }

  return null;
}

/**
 * Send one Slack message to Dialogflow and post the reply back to Slack.
 * A Dialogflow fallback or low-confidence match goes to the AI model when one
 * is configured. A failure gets a short, user-safe reply instead of silence.
 */
export async function processSlackEvent(
  payload,
  { dialogflow, ai, memory, postMessage, speech, uploadFile, logger = console },
) {
  const message = extractSlackMessage(payload);
  if (!message) {
    return false;
  }

  // Voice clip commands are handled here, before Dialogflow.
  const voiceRequest = parseVoiceRequest(message.text);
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
      await sendVoiceClip({
        speech,
        uploadFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: lastReply,
        comment: 'Voice clip of my last reply.',
        logger,
      });
      return true;
    }
    await sendVoiceClip({
      speech,
      uploadFile,
      postMessage,
      channel: message.channel,
      threadTs: message.threadTs,
      text: voiceRequest.text,
      comment: 'Voice clip.',
      logger,
    });
    return true;
  }

  // "what time is it out loud" adds a voice clip to the normal reply.
  const strippedVoice = stripVoiceSuffix(message.text);
  const voiceAnswer = strippedVoice.voice && Boolean(strippedVoice.text);
  const inputText = voiceAnswer ? strippedVoice.text : message.text;

  async function replyToSlack(replyText, comment) {
    if (voiceAnswer) {
      await sendVoiceClip({
        speech,
        uploadFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: replyText,
        comment: comment ?? replyText,
        logger,
      });
      return;
    }
    await postMessage({
      channel: message.channel,
      text: replyText,
      threadTs: message.threadTs,
    });
  }

  // A pending draft needs a clear yes or no before Dialogflow sees the message.
  if (typeof ai?.handleConfirmation === 'function') {
    try {
      const confirmation = await ai.handleConfirmation({
        conversationKey: message.conversationKey,
        userId: message.userId,
        text: inputText,
      });
      if (confirmation?.handled) {
        const confirmationReply = confirmation.reply ?? '';
        try {
          await replyToSlack(confirmationReply);
        } catch (error) {
          logger.error('Slack reply failed: %s', error?.message ?? error);
        }

        if (memory) {
          memory.add(message.conversationKey, 'user', inputText);
          memory.add(message.conversationKey, 'model', confirmationReply);
        }

        return true;
      }
    } catch (error) {
      logger.error('Pending action check failed: %s', error?.message ?? error);
    }
  }

  // Help and command questions get the real command list, before Dialogflow.
  if (isHelpRequest(inputText)) {
    try {
      await replyToSlack(HELP_REPLY);
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
    if (memory) {
      memory.add(message.conversationKey, 'user', inputText);
      memory.add(message.conversationKey, 'model', HELP_REPLY);
    }
    return true;
  }

  let result;
  let dialogflowFailed = false;
  try {
    result =
      typeof dialogflow.detectIntentDetailed === 'function'
        ? await dialogflow.detectIntentDetailed({
            sessionId: message.sessionId,
            text: inputText,
          })
        : {
            reply: await dialogflow.detectIntent({
              sessionId: message.sessionId,
              text: inputText,
            }),
            isFallback: false,
          };
  } catch (error) {
    logger.error('Dialogflow request failed: %s', error?.message ?? error);
    dialogflowFailed = true;
    result = { reply: DIALOGFLOW_ERROR_REPLY, isFallback: false };
  }

  let reply = result?.reply ?? DIALOGFLOW_ERROR_REPLY;
  let modelFailed = false;

  if (!dialogflowFailed && result?.isFallback && ai) {
    try {
      reply = await ai.generateReply({
        text: inputText,
        history: memory?.get(message.conversationKey) ?? [],
        userId: message.userId,
        conversationKey: message.conversationKey,
      });
    } catch (error) {
      logger.error('Gemini request failed: %s', error?.message ?? error);
      modelFailed = true;
      reply = result.reply;
    }
  }

  try {
    await replyToSlack(reply);
  } catch (error) {
    logger.error('Slack reply failed: %s', error?.message ?? error);
  }

  if (memory && !dialogflowFailed && !modelFailed) {
    memory.add(message.conversationKey, 'user', inputText);
    memory.add(message.conversationKey, 'model', reply);
  }

  return true;
}

/**
 * Short in-memory history for each DM or channel thread. This helps the model
 * understand follow-up messages. It is per-process and bounded.
 */
export function createConversationMemory({
  maxMessages = 8,
  maxConversations = 500,
} = {}) {
  const conversations = new Map();

  return {
    get(key) {
      if (!key) {
        return [];
      }

      return (conversations.get(key) ?? []).map((entry) => ({ ...entry }));
    },

    add(key, role, text) {
      if (!key || !text) {
        return;
      }

      const value = String(text).trim();
      if (!value) {
        return;
      }

      const history = conversations.get(key) ?? [];
      history.push({ role, text: value });
      while (history.length > maxMessages) {
        history.shift();
      }

      conversations.delete(key);
      conversations.set(key, history);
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
