import { DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE } from './dialogflow.js';
import {
  cleanFlowReply,
  isRetryRequest,
  shouldPreferAiOverDialogflow,
} from './conversation-flow.js';
import { needsTools } from './groq.js';
import { HELP_REPLY, isHelpRequest } from './help.js';
import { NO_HISTORY_REPLY, isRecallQuestion } from './history.js';
import { extractBareUrl } from './links.js';
import { hasMessengerChatLink } from './messaging.js';
import {
  checkProgressClaims,
  latestProjectRequest,
} from './project-record.js';
import { NO_REAL_SOURCE_REPLY } from './reply-links.js';

export const DIALOGFLOW_ERROR_REPLY =
  'Sorry, I could not get a reply from Dialogflow right now. Please try again later.';

export const SMART_FALLBACK_REPLY =
  'Sorry, I could not answer that right now. Please try again.';

// One Slack reply must stay under 15 seconds. Each AI call gets at most about
// 12 seconds, and the brain leaves a little room to post the answer.
export const SLACK_MESSAGE_DEADLINE_MS = 14000;
export const AI_CALL_DEADLINE_MS = 12000;
// Dialogflow gets a short first chance on Slack so fast paths never wait on it.
export const SLACK_DIALOGFLOW_FIRST_TIMEOUT_MS = 2500;
// Quick fast-path questions cap the Dialogflow check even shorter, so a fresh
// cache still answers in under 1 second when Dialogflow is slow.
export const SLACK_QUICK_DIALOGFLOW_TIMEOUT_MS = 650;
// A one-line question with no tools gets this short AI budget, so the Gemini
// try plus the Groq backup stay well under 5 seconds.
export const SLACK_PLAIN_AI_DEADLINE_MS = 4500;

const TRIVIAL_RETRY_USER_RE =
  /^(?:yes|yeah|yep|no|nope|ok(?:ay)?|sure|please|thanks|thank you|try harder|try again|that was wrong|no that was wrong)[.!?]*$/i;

function withTimeLimit(task, ms) {
  if (!(Number.isFinite(ms) && ms > 0)) {
    return Promise.resolve(task).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
  }
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  const guarded = Promise.resolve(task).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

// Build a plain reply from real tool data when the model fails after a tool
// already returned a result. This avoids asking the AI for the whole answer
// again and keeps the reply based on real data.
function replyFromToolResults(results) {
  const list = (Array.isArray(results) ? results : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  if (list.length === 0) {
    return '';
  }
  const last = list[list.length - 1];
  const video = last.match(/^Title:\s*([^\n]+)\nVideo ID:\s*([^\s\n]+)/);
  if (video) {
    return `The video is "${video[1].trim()}": https://www.youtube.com/watch?v=${video[2].trim()}`;
  }
  const cleaned = last
    .split(/\n\n(?:Summarize this|Use this|Tell the user)/i)[0]
    .trim();
  return cleaned || last;
}

export const ERROR_LOG_REQUEST_REPLY =
  'I can note this mistake in the log for Mike or pass it on. I cannot change the logs myself.';

const ERROR_LOG_REQUEST_RE =
  /\b(?:error|mistake|bug|issue|problem)\b[^.!?\n]{0,30}\b(?:needs?|should|must|has|have|to)\b[^.!?\n]{0,20}\b(?:be\s+)?(?:logged?|recorded|reported|noted)\b|\b(?:log|record|report|note)\s+(?:this|that|the|my)?\s*(?:error|mistake|bug|issue|problem)\b/i;

/** True when the user asks for a mistake or error to be logged or reported. */
export function isErrorLogRequest(text) {
  return ERROR_LOG_REQUEST_RE.test(String(text ?? '').replace(/\s+/g, ' ').trim());
}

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
  source = '',
  isDm = false,
  notify,
  quickAnswer = false,
  fastPath,
  loadHistory,
  linkSummaries,
  verifyAiReply,
  logger = console,
}) {
  const inputText = typeof text === 'string' ? text.trim() : '';
  if (!inputText) {
    throw new Error('Message text must not be empty.');
  }
  const answerStartedAt = Date.now();

  const memoryKey = conversationKey || sessionId || userId || '';
  // "try harder" reruns the earlier real question with a fresh lookup instead
  // of reusing an empty or failed answer. Skip short replies like "no".
  const retryRequest = isRetryRequest(inputText);
  let promptText = inputText;
  let retryNote = '';
  let retryStartIndex = -1;
  if (retryRequest) {
    const entries = memory?.get(memoryKey) ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entryText =
        typeof entries[i]?.text === 'string' ? entries[i].text.trim() : '';
      if (
        entries[i]?.role === 'user' &&
        entryText &&
        !TRIVIAL_RETRY_USER_RE.test(entryText)
      ) {
        promptText = entryText;
        retryStartIndex = i;
        break;
      }
    }
    retryNote =
      'The user said "try harder" or that the answer was wrong. Use the next tool or provider for the earlier question right away. Do not reuse an earlier empty or failed answer.';
  }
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

  // An ask to log a mistake gets an honest line about what the bot can do.
  if (isErrorLogRequest(inputText)) {
    remember(ERROR_LOG_REQUEST_REPLY);
    return {
      reply: ERROR_LOG_REQUEST_REPLY,
      handled: true,
      intentName: '',
      path: 'log_request',
    };
  }

  // A pasted link gets a short summary right away. Later questions in the
  // same conversation get the page text as extra context.
  const linkKey = `${userId || 'user'}:${memoryKey}`;
  let linkContext = '';
  if (linkSummaries) {
    const pastedUrl = extractBareUrl(inputText);
    // A Messenger chat link is a chat target, not a web page to summarize.
    // The messaging fast path saves it for the contact.
    if (pastedUrl && !hasMessengerChatLink(pastedUrl)) {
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

  // Real project record row for this turn, when Slack history is available.
  let projectRecord = null;

  // Gemini answers first for plain chat and tool jobs. Groq is the backup for
  // plain chat when Gemini fails or returns nothing. An empty reply counts as a
  // failure so the next step can try.
  async function runAiChain(context = '', { deadline } = {}) {
    const combinedContext = [context, linkContext, retryNote]
      .filter(Boolean)
      .join('\n\n');
    let historyEntries = memory?.get(memoryKey) ?? [];
    if (retryRequest) {
      // Drop the failed question and answer pair so the model cannot reuse
      // the old reply. The question itself is sent again below.
      let lastUserIndex = -1;
      for (let i = historyEntries.length - 1; i >= 0; i -= 1) {
        if (historyEntries[i]?.role === 'user') {
          lastUserIndex = i;
          break;
        }
      }
      const cutIndex = retryStartIndex >= 0 ? retryStartIndex : lastUserIndex;
      historyEntries = cutIndex >= 0 ? historyEntries.slice(0, cutIndex) : [];
    }
    const hasHistory = historyEntries.length > 0;
    let answered = false;
    let attempted = false;
    let reply = '';
    const errors = [];
    const sourceUrls = new Set();
    const toolResults = [];
    const collectToolResult = (value) => {
      if (typeof value === 'string' && value.trim()) {
        toolResults.push(value.trim());
      }
    };
    const collectSourceUrls = (urls) => {
      for (const url of Array.isArray(urls) ? urls : urls ? [urls] : []) {
        if (typeof url === 'string' && url.trim()) {
          sourceUrls.add(url.trim());
        }
      }
    };
    const noteError = (provider, error) => {
      const detail = String(error?.message ?? error ?? 'error').slice(0, 200);
      errors.push(`${provider}: ${detail}`);
    };

    const requestedTimeoutMs =
      Number.isFinite(limits.timeoutMs) && limits.timeoutMs > 0
        ? limits.timeoutMs
        : AI_CALL_DEADLINE_MS;
    const callTimeoutMs = () => {
      const left = deadline ? deadline - Date.now() : requestedTimeoutMs;
      if (!(left > 0)) {
        return 0;
      }
      return deadline ? Math.min(requestedTimeoutMs, left) : requestedTimeoutMs;
    };

    if (ai) {
      attempted = true;
      // When Groq is a backup, keep about 3 seconds free for it. A Gemini
      // timeout then falls back to Groq and still answers before 15 seconds.
      const leftMs = deadline ? deadline - Date.now() : requestedTimeoutMs;
      const fallbackReserve =
        deadline && backupAi && !needsTools(promptText)
          ? Math.min(3000, Math.max(0, leftMs - 1000))
          : 0;
      const aiTimeoutMs = deadline
        ? Math.min(requestedTimeoutMs, Math.max(0, leftMs - fallbackReserve))
        : requestedTimeoutMs;
      try {
        if (aiTimeoutMs <= 0) {
          throw new Error('Gemini API timed out.');
        }
        const value = await ai.generateReply({
          text: promptText,
          history: historyEntries,
          ...(combinedContext ? { context: combinedContext } : {}),
          userId,
          conversationKey: memoryKey,
          ...(source ? { source } : {}),
          ...(isDm === true ? { isDm: true } : {}),
          ...(typeof notify === 'function' ? { notify } : {}),
          ...(retryRequest ? { isRetry: true } : {}),
          onSourceUrls: collectSourceUrls,
          onToolResult: collectToolResult,
          ...limits,
          timeoutMs: aiTimeoutMs,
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

    // A real tool result is enough for the answer. Do not ask the AI for the
    // whole thing again when a model failed after the tool returned data.
    if (!answered && toolResults.length > 0) {
      const fromTools = replyFromToolResults(toolResults);
      if (fromTools) {
        reply = fromTools;
        answered = true;
      }
    }

    // Groq has no tools, so it is the backup only for plain chat.
    if (!answered && backupAi && !needsTools(promptText)) {
      const groqTimeoutMs = callTimeoutMs();
      if (groqTimeoutMs > 0) {
        attempted = true;
        try {
          const value = await backupAi.generateReply({
            text: promptText,
            history: historyEntries,
            ...(combinedContext ? { context: combinedContext } : {}),
            userId,
            conversationKey: memoryKey,
            ...(retryRequest ? { isRetry: true } : {}),
            onSourceUrls: collectSourceUrls,
            timeoutMs: groqTimeoutMs,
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
    }

    if (answered && typeof verifyAiReply === 'function') {
      try {
        const checked = await verifyAiReply(reply, {
          sourceUrls: [...sourceUrls],
          userId,
          conversationKey: memoryKey,
          text: inputText,
        });
        reply =
          typeof checked === 'string' && checked.trim()
            ? checked.trim()
            : NO_REAL_SOURCE_REPLY;
      } catch (error) {
        noteError('Link check', error);
        logger.error('Link check failed: %s', error?.message ?? error);
        reply = NO_REAL_SOURCE_REPLY;
      }
    }

    if (answered) {
      const checked = checkProgressClaims(reply, {
        projectRecord,
        sourceText: [
          ...toolResults,
          ...(projectRecord
            ? [projectRecord.question, projectRecord.answer].filter(Boolean)
            : []),
        ].join('\n'),
      });
      if (!checked.ok) {
        logger.warn?.(
          'Blocked AI reply with unsourced progress claim: %s',
          checked.claims.join('; '),
        );
        reply = checked.reply;
      }
      reply = cleanFlowReply(reply, { hasHistory });
    }

    return { answered, attempted, reply, errors, sourceUrls: [...sourceUrls] };
  }

  async function askDialogflow(deadline) {
    const run = async () => {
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
    };
    if (!deadline) {
      return run();
    }
    const remainingMs = deadline - Date.now() - 150;
    if (remainingMs <= 0) {
      return {
        result: { reply: '', isFallback: true },
        failed: false,
        timedOut: true,
      };
    }
    const outcome = await withTimeLimit(run(), remainingMs);
    if (outcome?.timedOut) {
      return {
        result: { reply: '', isFallback: true },
        failed: false,
        timedOut: true,
      };
    }
    if (outcome?.error) {
      throw outcome.error;
    }
    return outcome.value;
  }

  async function tryFastAnswer() {
    if (typeof fastPath !== 'function') {
      return null;
    }
    const entries = memory?.get(memoryKey) ?? [];
    try {
      const fastOutcome = await fastPath(promptText, {
        slackPriority: true,
        slackLinks: true,
        history: entries,
        userId,
        conversationKey: memoryKey,
      });
      if (fastOutcome?.handled && fastOutcome.reply) {
        return {
          reply: String(fastOutcome.reply),
          ...(Array.isArray(fastOutcome.blocks)
            ? { blocks: fastOutcome.blocks }
            : {}),
          ...(fastOutcome.image ? { image: fastOutcome.image } : {}),
          ...(Array.isArray(fastOutcome.images)
            ? { images: fastOutcome.images }
            : {}),
        };
      }
    } catch (error) {
      logger.error('Slack fast path failed: %s', error?.message ?? error);
    }
    return null;
  }

  // Tool requests skip Dialogflow set answers and go straight to the AI.
  if (skipDialogflow) {
    const slackDeadline = answerStartedAt + SLACK_MESSAGE_DEADLINE_MS;
    // A quick calendar read can still use the fast path even when the tool
    // classifier marked the message as a tool job.
    if (aiFirst) {
      const fastOutcome = await tryFastAnswer();
      if (fastOutcome?.reply) {
        remember(fastOutcome.reply);
        return {
          reply: fastOutcome.reply,
          ...(fastOutcome.blocks ? { blocks: fastOutcome.blocks } : {}),
          ...(fastOutcome.image ? { image: fastOutcome.image } : {}),
          ...(Array.isArray(fastOutcome.images)
            ? { images: fastOutcome.images }
            : {}),
          handled: false,
          dialogflowFailed: false,
          modelFailed: false,
          intentName: 'fast_path',
          path: 'fast_path',
          memoryUsed: false,
          memoryRows: 0,
        };
      }
    }
    const aiOutcome = await runAiChain('', aiFirst ? { deadline: slackDeadline } : {});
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

  // Slack order: a strong Dialogflow answer first, then fast paths that need
  // no model, and only then the AI. The phone order is unchanged below.
  if (aiFirst) {
    const slackDeadline = answerStartedAt + SLACK_MESSAGE_DEADLINE_MS;
    // A one-line factual question with no tools gets a total budget under
    // 5 seconds, including the short Dialogflow-first check.
    const plainChat =
      !needsTools(promptText) && !needsSmartAnswer(promptText);
    const memoryEntries = memory?.get(memoryKey) ?? [];
    const hasHistory = memoryEntries.length > 0;

    // 1. Dialogflow set answer, only on a strong match and never a fallback.
    const dfFirst = await askDialogflow(
      Math.min(
        slackDeadline,
        Date.now() +
          (quickAnswer
            ? SLACK_QUICK_DIALOGFLOW_TIMEOUT_MS
            : SLACK_DIALOGFLOW_FIRST_TIMEOUT_MS),
      ),
    );
    const dfResult = dfFirst.result ?? {};
    const dfFirstReply =
      typeof dfResult.reply === 'string' ? dfResult.reply.trim() : '';
    const dfStrong =
      !dfFirst.failed &&
      !dfFirst.timedOut &&
      dfResult.isFallback !== true &&
      typeof dfResult.confidence === 'number' &&
      dfResult.confidence >= DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE &&
      Boolean(dfFirstReply);
    if (dfStrong) {
      const replyText = cleanFlowReply(dfResult.reply, { hasHistory });
      remember(replyText);
      return {
        reply: replyText,
        handled: false,
        dialogflowFailed: false,
        modelFailed: false,
        intentName: dfResult.intentName ?? '',
        path: 'dialogflow',
        memoryUsed: false,
        memoryRows: 0,
      };
    }

    // 2. Fast paths: time/date, cached weather, cached news, cached sports,
    // YouTube latest, calendar today/next, and plain arithmetic.
    const fastOutcome = await tryFastAnswer();
    if (fastOutcome?.reply) {
      remember(fastOutcome.reply);
      return {
        reply: fastOutcome.reply,
        ...(fastOutcome.blocks ? { blocks: fastOutcome.blocks } : {}),
        ...(fastOutcome.image ? { image: fastOutcome.image } : {}),
        ...(Array.isArray(fastOutcome.images)
          ? { images: fastOutcome.images }
          : {}),
        handled: false,
        dialogflowFailed: false,
        modelFailed: false,
        intentName: 'fast_path',
        path: 'fast_path',
        memoryUsed: false,
        memoryRows: 0,
      };
    }

    // 3. Only if none of those fit, use the AI. BigQuery history is loaded
    // here so quick paths never wait on it.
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
    projectRecord = latestProjectRequest(history?.rows);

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

    const aiDeadline = plainChat
      ? Math.min(slackDeadline, answerStartedAt + SLACK_PLAIN_AI_DEADLINE_MS)
      : slackDeadline;
    const aiOutcome = await runAiChain(context, { deadline: aiDeadline });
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

    // Try once more only when there is still time inside the same deadline.
    const aiErrors = [...(aiOutcome.errors ?? [])];
    let modelFailed = aiOutcome.attempted;
    if ((ai || backupAi) && aiDeadline - Date.now() > 1000) {
      const retry = await runAiChain(context, { deadline: aiDeadline });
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
    // If there is no AI at all and Dialogflow failed, keep the old honest
    // Dialogflow error line. With an AI, a failed Dialogflow step falls
    // through to the AI and then to the plain fallback.
    if (!ai && !backupAi && dfFirst.failed) {
      remember(DIALOGFLOW_ERROR_REPLY);
      return {
        reply: DIALOGFLOW_ERROR_REPLY,
        handled: false,
        dialogflowFailed: true,
        modelFailed: false,
        intentName: '',
        path: 'error',
        memoryUsed: false,
        memoryRows: historyRows,
        aiErrors,
      };
    }
    // Keep the failed turn so a later "try harder" can rerun the question.
    remember(SMART_FALLBACK_REPLY);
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

  // Phone and default order: Dialogflow first, then the AI when the intent
  // is a fallback, a weak match, or small talk in an ongoing conversation.
  const dfOutcome = await askDialogflow();
  const result = dfOutcome.result;
  const dfReply = typeof result?.reply === 'string' ? result.reply.trim() : '';
  const hasHistory = (memory?.get(memoryKey) ?? []).length > 0;
  const preferAi =
    !dfOutcome.failed &&
    (ai || backupAi) &&
    shouldPreferAiOverDialogflow(result, { hasHistory });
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

  if (preferAi) {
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
  } else if (!dfOutcome.failed) {
    reply = cleanFlowReply(reply, { hasHistory });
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
