import { DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE } from './dialogflow.js';
import { needsTools } from './groq.js';
import { HELP_REPLY, isHelpRequest } from './help.js';
import { NO_HISTORY_REPLY, isRecallQuestion } from './history.js';
import { extractBareUrl } from './links.js';

export const DIALOGFLOW_ERROR_REPLY =
  'Sorry, I could not get a reply from Dialogflow right now. Please try again later.';

export const SMART_FALLBACK_REPLY =
  'Sorry, I could not answer that right now. Please try again.';

// Requests that need the smart brain and its tools instead of a Dialogflow
// set answer: email, calendar, Drive, Sheets, web, music, news, memory, lists.
const SMART_REQUEST_RE =
  /\b(?:e-?mails?|mails?|gmail|delete|trash|inbox|unread|send|calendars?|events?|drive|sheets?|spreadsheets?|search|open|links?|web|remind|todos?|lists?|tasks?|contacts?|maps?|directions?|translate|translation|youtube|videos?|transcripts?|spending|notes?|documents?|airport|distance|miles?)\b|\bhow\s+long\b/i;

export function needsSmartAnswer(text) {
  return SMART_REQUEST_RE.test(String(text ?? ''));
}

/**
 * Shared brain for Slack, the phone webhook, and the voice apps.
 * - Slack (aiFirst): AI first, Dialogflow as the fallback.
 * - Phone and voice: Dialogflow first, then the AI on a fallback intent.
 * - skipDialogflow (tool requests): AI only.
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
  skipDialogflow = false,
  skipHelp = false,
  aiFirst = false,
  loadHistory,
  linkSummaries,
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

  // A pending draft needs a clear yes or no before the AI or Dialogflow sees
  // the message.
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
        return { reply, handled: true, intentName: '', path: 'confirmation' };
      }
    } catch (error) {
      logger.error('Pending action check failed: %s', error?.message ?? error);
    }
  }

  // Help and command questions get the real command list, before the AI and
  // Dialogflow.
  if (!skipHelp && isHelpRequest(inputText)) {
    remember(HELP_REPLY);
    return { reply: HELP_REPLY, handled: true, intentName: '', path: 'help' };
  }

  // A pasted link gets a short summary right away. Later questions in the
  // same conversation get the page text as extra context.
  const linkKey = `${userId || 'user'}:${memoryKey}`;
  let linkContext = '';
  if (linkSummaries) {
    const pastedUrl = extractBareUrl(inputText);
    if (pastedUrl) {
      try {
        const summary = await linkSummaries.summarize({ key: linkKey, url: pastedUrl });
        const reply = summary?.ok
          ? summary.reply
          : summary?.reply || 'That page did not load. Check the address and try again.';
        remember(reply);
        return { reply, handled: true, intentName: '', path: 'link_summary' };
      } catch (error) {
        logger.error('Link summary failed: %s', error?.message ?? error);
      }
    }
    try {
      linkContext = linkSummaries.contextText(linkKey) || '';
    } catch {
      linkContext = '';
    }
  }

  // Plain questions go to Groq first. Tool questions stay on Gemini.
  // An empty reply counts as a failure so the next step can try.
  async function runAiChain(context = '') {
    const combinedContext = [context, linkContext].filter(Boolean).join('\n\n');
    let answered = false;
    let attempted = false;
    let reply = '';
    const errors = [];
    const noteError = (provider, error) => {
      const detail = String(error?.message ?? error ?? 'error').slice(0, 200);
      errors.push(`${provider}: ${detail}`);
    };

    if (backupAi && !needsTools(inputText)) {
      attempted = true;
      try {
        const value = await backupAi.generateReply({
          text: inputText,
          history: memory?.get(memoryKey) ?? [],
          ...(combinedContext ? { context: combinedContext } : {}),
          userId,
          conversationKey: memoryKey,
          ...(Number.isFinite(limits.timeoutMs) && limits.timeoutMs > 0
            ? { timeoutMs: limits.timeoutMs }
            : {}),
        });
        if (typeof value === 'string' && value.trim()) {
          reply = value;
          answered = true;
        } else {
          noteError('Groq', 'empty reply');
        }
      } catch (error) {
        noteError('Groq', error);
        logger.error('Groq request failed: %s', error?.message ?? error);
      }
    }

    if (!answered && ai) {
      attempted = true;
      try {
        const value = await ai.generateReply({
          text: inputText,
          history: memory?.get(memoryKey) ?? [],
          ...(combinedContext ? { context: combinedContext } : {}),
          userId,
          conversationKey: memoryKey,
          ...limits,
        });
        if (typeof value === 'string' && value.trim()) {
          reply = value;
          answered = true;
        } else {
          noteError('Gemini', 'empty reply');
        }
      } catch (error) {
        noteError('Gemini', error);
        logger.error('Gemini request failed: %s', error?.message ?? error);
      }
    }

    return { answered, attempted, reply, errors };
  }

  async function askDialogflow() {
    try {
      const result =
        typeof dialogflow?.detectIntentDetailed === 'function'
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
      return { result, failed: false };
    } catch (error) {
      logger.error('Dialogflow request failed: %s', error?.message ?? error);
      return {
        result: { reply: DIALOGFLOW_ERROR_REPLY, isFallback: false },
        failed: true,
      };
    }
  }

  // Tool requests skip Dialogflow set answers and go straight to the AI.
  if (skipDialogflow) {
    const aiOutcome = await runAiChain();
    const reply = aiOutcome.answered ? aiOutcome.reply : SMART_FALLBACK_REPLY;
    remember(reply);
    return {
      reply,
      handled: false,
      dialogflowFailed: false,
      modelFailed: !aiOutcome.answered && aiOutcome.attempted,
      intentName: '',
      path: aiOutcome.answered ? 'ai' : 'fallback',
      memoryUsed: false,
      memoryRows: 0,
      aiErrors: aiOutcome.errors,
    };
  }

  // Slack: the smart model answers first. Dialogflow set answers are the
      // fallback only when the match is strong and the AI fails or returns nothing.
  if (aiFirst) {
    // BigQuery memory: recent DM chat rows for this user as background. A
    // slow or failed query returns no context and never blocks the reply.
    let history = null;
    if (typeof loadHistory === 'function') {
      try {
        history = await loadHistory();
      } catch (error) {
        logger.error('History load failed: %s', error?.message ?? error);
      }
    }
    const historyRows = Array.isArray(history?.rows) ? history.rows.length : 0;
    const context = typeof history?.context === 'string' ? history.context : '';

    // A recall question with no saved rows gets an honest plain answer.
    if (history?.ok && historyRows === 0 && isRecallQuestion(inputText)) {
      remember(NO_HISTORY_REPLY);
      return {
        reply: NO_HISTORY_REPLY,
        handled: false,
        dialogflowFailed: false,
        modelFailed: false,
        intentName: '',
        path: 'memory',
        memoryUsed: false,
        memoryRows: 0,
      };
    }

    const aiOutcome = await runAiChain(context);
    if (aiOutcome.answered) {
      remember(aiOutcome.reply);
      return {
        reply: aiOutcome.reply,
        handled: false,
        dialogflowFailed: false,
        modelFailed: false,
        intentName: '',
        path: 'ai',
        memoryUsed: historyRows > 0,
        memoryRows: historyRows,
      };
    }

    const dfOutcome = await askDialogflow();
    const aiErrors = [...(aiOutcome.errors ?? [])];
    if (dfOutcome.failed) {
      return {
        reply: DIALOGFLOW_ERROR_REPLY,
        handled: false,
        dialogflowFailed: true,
        modelFailed: aiOutcome.attempted,
        intentName: '',
        path: 'error',
        memoryUsed: false,
        memoryRows: historyRows,
        aiErrors,
      };
    }

    // A set answer needs a strong match and must not be a fallback. Weak
    // matches and the Default Fallback Intent go to the AI instead of a
    // wrong set answer or the fallback text.
    const result = dfOutcome.result;
    const dfReply = typeof result?.reply === 'string' ? result.reply.trim() : '';
    const strongMatch =
      typeof result?.confidence === 'number' &&
      result.confidence >= DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE;
    if (result?.isFallback !== true && strongMatch && dfReply) {
      remember(result.reply);
      return {
        reply: result.reply,
        handled: false,
        dialogflowFailed: false,
        modelFailed: aiOutcome.attempted,
        intentName: result?.intentName ?? '',
        path: 'dialogflow',
        memoryUsed: false,
        memoryRows: historyRows,
        aiErrors,
      };
    }

    // The AI already failed above. Try it once more before a plain apology so
    // a weak Dialogflow match still reaches the AI when it can answer.
    let modelFailed = aiOutcome.attempted;
    if (ai || backupAi) {
      const retry = await runAiChain(context);
      aiErrors.push(...(retry.errors ?? []));
      if (retry.answered) {
        remember(retry.reply);
        return {
          reply: retry.reply,
          handled: false,
          dialogflowFailed: false,
          modelFailed: false,
          intentName: '',
          path: 'ai',
          memoryUsed: historyRows > 0,
          memoryRows: historyRows,
          aiErrors,
        };
      }
      modelFailed = modelFailed || retry.attempted;
    }
    return {
      reply: SMART_FALLBACK_REPLY,
      handled: false,
      dialogflowFailed: false,
      modelFailed,
      intentName: '',
      path: 'fallback',
      memoryUsed: false,
      memoryRows: historyRows,
      aiErrors,
    };
  }

  // Phone and default order: Dialogflow first, then the AI on a fallback
  // intent.
  const dfOutcome = await askDialogflow();
  const result = dfOutcome.result;
  const dfReply = typeof result?.reply === 'string' ? result.reply.trim() : '';
  let reply = dfReply
    ? result.reply
    : dfOutcome.failed
      ? DIALOGFLOW_ERROR_REPLY
      : SMART_FALLBACK_REPLY;
  let path = dfOutcome.failed
    ? 'error'
    : result?.isFallback && !dfReply
      ? 'fallback'
      : 'dialogflow';
  let modelFailed = false;
  const aiErrors = [];

  if (!dfOutcome.failed && result?.isFallback && (ai || backupAi)) {
    const aiOutcome = await runAiChain();
    aiErrors.push(...(aiOutcome.errors ?? []));
    if (aiOutcome.answered) {
      reply = aiOutcome.reply;
      path = 'ai';
    } else {
      modelFailed = aiOutcome.attempted;
      reply = dfReply ? result.reply : SMART_FALLBACK_REPLY;
      path = dfReply ? 'dialogflow' : 'fallback';
    }
  }

  if (!dfOutcome.failed && !modelFailed) {
    remember(reply);
  }

  return {
    reply,
    handled: false,
    dialogflowFailed: dfOutcome.failed,
    modelFailed,
    intentName: result?.intentName ?? '',
    path,
    aiErrors,
  };
}
