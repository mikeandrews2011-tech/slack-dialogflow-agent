import { needsTools } from './groq.js';
import { HELP_REPLY, isHelpRequest } from './help.js';

export const DIALOGFLOW_ERROR_REPLY =
  'Sorry, I could not get a reply from Dialogflow right now. Please try again later.';

/**
 * One shared brain for Slack and the phone webhook. It handles pending
 * confirmations, the help list, Dialogflow intents, the Groq/Gemini fallback,
 * and the short per-conversation history.
 */
export async function answerMessage({
  text,
  userId,
  conversationKey,
  sessionId,
  dialogflow,
  ai,
  backupAi,
  memory,
  limits = {},
  logger = console,
}) {
  const inputText = typeof text === 'string' ? text.trim() : '';
  if (!inputText) {
    throw new Error('Message text must not be empty.');
  }

  const memoryKey = conversationKey || sessionId || userId || '';
  const remember = (replyText) => {
    if (memory && memoryKey) {
      memory.add(memoryKey, 'user', inputText);
      memory.add(memoryKey, 'model', replyText);
    }
  };

  // A pending draft needs a clear yes or no before Dialogflow sees the message.
  if (typeof ai?.handleConfirmation === 'function') {
    try {
      const confirmation = await ai.handleConfirmation({
        conversationKey: memoryKey,
        userId,
        text: inputText,
      });
      if (confirmation?.handled) {
        const reply = confirmation.reply ?? '';
        remember(reply);
        return { reply, handled: true };
      }
    } catch (error) {
      logger.error('Pending action check failed: %s', error?.message ?? error);
    }
  }

  // Help and command questions get the real command list, before Dialogflow.
  if (isHelpRequest(inputText)) {
    remember(HELP_REPLY);
    return { reply: HELP_REPLY, handled: true };
  }

  let result;
  let dialogflowFailed = false;
  try {
    result =
      typeof dialogflow.detectIntentDetailed === 'function'
        ? await dialogflow.detectIntentDetailed({
            sessionId,
            text: inputText,
          })
        : {
            reply: await dialogflow.detectIntent({
              sessionId,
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

  if (!dialogflowFailed && result?.isFallback && (ai || backupAi)) {
    let answered = false;

    // Plain questions go to Groq first. Tool questions stay on Gemini.
    if (backupAi && !needsTools(inputText)) {
      try {
        reply = await backupAi.generateReply({
          text: inputText,
          history: memory?.get(memoryKey) ?? [],
          userId,
          conversationKey: memoryKey,
          ...(Number.isFinite(limits.timeoutMs) && limits.timeoutMs > 0
            ? { timeoutMs: limits.timeoutMs }
            : {}),
        });
        answered = true;
      } catch (error) {
        logger.error('Groq request failed: %s', error?.message ?? error);
      }
    }

    if (!answered && ai) {
      try {
        reply = await ai.generateReply({
          text: inputText,
          history: memory?.get(memoryKey) ?? [],
          userId,
          conversationKey: memoryKey,
          ...limits,
        });
      } catch (error) {
        logger.error('Gemini request failed: %s', error?.message ?? error);
        modelFailed = true;
        reply = result.reply;
      }
    } else if (!answered && !ai) {
      modelFailed = true;
      reply = result.reply;
    }
  }

  if (!dialogflowFailed && !modelFailed) {
    remember(reply);
  }

  return { reply, handled: false, dialogflowFailed, modelFailed };
}
