import { createHash } from 'node:crypto';
import path from 'node:path';
import express from 'express';

import {
  createConversationMemory,
  createEventDeduplicator,
  isToolJobRequest,
  postProjectRequest,
  processSlackEvent,
  resolveProjectRequest,
  splitMixedToolJob,
  VOICE_PROJECT_REQUEST_FAILED_REPLY,
  VOICE_PROJECT_REQUEST_SENT_REPLY,
} from './bot.js';
import { answerMessage, needsSmartAnswer } from './brain.js';
import { answerCalendarQuick } from './calendar-quick.js';
import {
  answerContactQuick,
  hasPendingContactChoice,
  parseContactQuestion,
} from './contacts.js';
import { MAX_MEMORY_MESSAGES } from './conversation-flow.js';
import {
  createDrivePictureService,
  isDrivePictureRequest,
} from './drive-pictures.js';
import { isVersionQuestion } from './version.js';
import { createWebPictureService } from './web-pictures.js';
import { isHelpRequest } from './help.js';
import { createMediaStore } from './media-store.js';
import { isPictureSendRequest } from './picture-send.js';
import {
  getBridgeFile,
  getBridgeManifest,
  getBridgeVersion,
} from './bridge-dist.js';
import { createPhotoMatcher } from './photo-match.js';
import { hasMessengerChatLink, isMessageSendRequest } from './messaging.js';
import { DOWNLOAD_FILES, renderDownloadsPage } from './downloads.js';
import {
  DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE,
  SPEAK_INTENT_NAME,
  stripSpeakPrefix,
  summarizeQueryResult,
} from './dialogflow.js';
import {
  buildGoogleAuthUrl,
  createGoogleClient,
  DEFAULT_GOOGLE_REDIRECT_URI,
  exchangeCodeForTokens,
  GOOGLE_OAUTH_START_URL,
} from './google.js';
import {
  parseSportsQuestion,
  PHONE_GEMINI_TIMEOUT_MS,
  PHONE_GEMINI_TOOL_ROUNDS,
  runPhoneFastPath,
  teamFromText,
} from './phone.js';
import { createStationListStore, lookupIheartStations } from './radio.js';
import { searchNewsItems } from './search.js';
import { searchSongs } from './songs.js';
import { createPreloadCache } from './cache.js';
import { verifySlackSignature } from './slack.js';
import {
  buildTalkLiveUrl,
  DEFAULT_OWNER_SLACK_USER_ID,
  DEFAULT_PUBLIC_BASE_URL,
} from './talk-live.js';
import { runToolsCheck } from './tools-check.js';
import { MAX_AUDIO_BYTES } from './transcribe.js';
import { lookupPhoneWeather } from './weather.js';
import {
  createVoiceToken,
  createVoiceTurnGuard,
  extractVoiceAudio,
  formatVoiceTurnLog,
  MAX_VOICE_SESSION_CHARS,
  MAX_VOICE_TEXT_CHARS,
  renderTalkHandoff,
  sanitizeVoiceReply,
  VOICE_DIALOGFLOW_TIMEOUT_MS,
  VOICE_FALLBACK_REPLY,
  VOICE_TOKEN_HEADER,
  VOICE_TRANSCRIBE_BODY_LIMIT,
  VOICE_TRANSCRIBE_BAD_TYPE,
  VOICE_TRANSCRIBE_EMPTY,
  VOICE_TRANSCRIBE_FAILED,
  VOICE_TRANSCRIBE_NOT_CONFIGURED,
  VOICE_TRANSCRIBE_TOO_BIG,
} from './voice-web.js';
import {
  buildWebhookResponse,
  parseWebhookRequest,
  tokenMatches,
  TELEPHONY_SOURCE,
  WEBHOOK_DEADLINE_MS,
  WEBHOOK_EMPTY_INPUT_REPLY,
  WEBHOOK_TOKEN_HEADER,
  WEBHOOK_TIMEOUT_REPLY,
  WEBHOOK_UNAVAILABLE_REPLY,
} from './webhook.js';

const WEBHOOK_MEMORY_TTL_MS = 30 * 60 * 1000;
const WEBHOOK_MAX_CONVERSATIONS = 200;
const DEADLINE_REACHED = Symbol('deadline');

/**
 * Run a task with a hard time limit. A late rejection is caught so it cannot
 * crash the process after the deadline reply is sent.
 */
function withDeadline(task, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_REACHED), ms);
  });
  const guarded = Promise.resolve(task).catch((error) => ({ error }));
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function refreshTokenId(token) {
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

function renderCallbackPage(token, scope = '') {
  const safeToken = escapeHtml(token);
  const safeScope = escapeHtml(String(scope ?? '').trim()) || '(Google did not send a scope list)';
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Google connected</title></head>',
    '<body style="font-family: sans-serif; padding: 24px;">',
    '<h1>Google is connected</h1>',
    '<p>Copy this into GOOGLE_REFRESH_TOKEN in Render, then save and redeploy.</p>',
    `<pre id="refresh-token" style="font-size: 20px; font-family: monospace; white-space: pre-wrap; word-break: break-all; background: #f4f4f4; padding: 16px; border: 1px solid #ccc;">${safeToken}</pre>`,
    `<p>GOOGLE_REFRESH_TOKEN=${safeToken}</p>`,
    `<p>Refresh token ID (not secret): <code>${escapeHtml(refreshTokenId(token))}</code></p>`,
    `<p>Scopes Google granted: <code>${safeScope}</code></p>`,
    '</body></html>',
  ].join('\n');
}

/**
 * Build the Express app. Dependencies are passed in so tests can mock
 * Dialogflow, Slack, and Google without any network calls.
 */
export function createApp({
  signingSecret,
  dialogflow,
  ai,
  backupAi,
  postMessage,
  speech,
  uploadFile,
  transcribe,
  downloadFile,
  dialogflowWebhookToken,
  voiceToken,
  voiceOptions = {},
  talkLive = null,
  webhookMemory,
  webhookOptions = {},
  googleAuth = {},
  google,
  messaging,
  pc,
  pictureService: providedPictureService,
  mediaStore: providedMediaStore,
  publicBaseUrl = '',
  webPictureService: providedWebPictureService,
  webPictureFetch,
  toolsCheckDeps = {},
  slackHistory,
  systemCheck,
  linkSummaries,
  stationLists,
  projectClassifier,
  urlFetch,
  urlLookup,
  linkCheckTimeoutMs,
  downloadsDir = path.join(process.cwd(), 'downloads'),
  eventLogger,
  logger = console,
}) {
  if (!signingSecret) {
    throw new Error('A Slack signing secret is required.');
  }
  if (!dialogflow || typeof dialogflow.detectIntent !== 'function') {
    throw new Error('A Dialogflow service is required.');
  }
  if (ai && typeof ai.generateReply !== 'function') {
    throw new Error('The AI service must provide generateReply.');
  }
  if (backupAi && typeof backupAi.generateReply !== 'function') {
    throw new Error('The backup AI service must provide generateReply.');
  }
  if (transcribe && typeof transcribe.transcribe !== 'function') {
    throw new Error('The transcription service must provide transcribe.');
  }
  if (downloadFile && typeof downloadFile !== 'function') {
    throw new Error('A downloadFile function must be a function when set.');
  }
  if (typeof postMessage !== 'function') {
    throw new Error('A Slack postMessage function is required.');
  }

  const app = express();
  const pending = new Set();
  const mediaStore = providedMediaStore ?? createMediaStore();
  app.locals.mediaStore = mediaStore;
  const stationListStore = stationLists ?? createStationListStore();
  const deduplicator = createEventDeduplicator();
  const memory = createConversationMemory();
  const callMemory =
    webhookMemory ??
    createConversationMemory({
      maxMessages: MAX_MEMORY_MESSAGES,
      maxConversations: WEBHOOK_MAX_CONVERSATIONS,
      ttlMs: WEBHOOK_MEMORY_TTL_MS,
    });
  const webhookDeadlineMs =
    Number.isFinite(webhookOptions.deadlineMs) && webhookOptions.deadlineMs > 0
      ? webhookOptions.deadlineMs
      : WEBHOOK_DEADLINE_MS;
  const webhookGeminiLimits = {
    timeoutMs:
      Number.isFinite(webhookOptions.geminiTimeoutMs) &&
      webhookOptions.geminiTimeoutMs > 0
        ? webhookOptions.geminiTimeoutMs
        : PHONE_GEMINI_TIMEOUT_MS,
    maxToolRounds:
      Number.isInteger(webhookOptions.geminiToolRounds) &&
      webhookOptions.geminiToolRounds >= 0
        ? webhookOptions.geminiToolRounds
        : PHONE_GEMINI_TOOL_ROUNDS,
  };
  const webhookNow =
    typeof webhookOptions.now === 'function'
      ? webhookOptions.now
      : () => new Date();
  const webhookRadioLookup =
    typeof webhookOptions.radioLookup === 'function'
      ? webhookOptions.radioLookup
      : lookupIheartStations;
  const webhookSongLookup =
    typeof webhookOptions.songLookup === 'function'
      ? webhookOptions.songLookup
      : searchSongs;
  const webhookNewsSearch =
    typeof webhookOptions.newsSearch === 'function'
      ? webhookOptions.newsSearch
      : searchNewsItems;
  const webhookWeatherLookup =
    typeof webhookOptions.weatherLookup === 'function'
      ? webhookOptions.weatherLookup
      : lookupPhoneWeather;
  const preloadCache =
    webhookOptions.cache ??
    createPreloadCache({
      weatherLookup: webhookWeatherLookup,
      newsSearch: webhookNewsSearch,
      ...(typeof webhookOptions.sportsFetch === 'function'
        ? { sportsFetcher: webhookOptions.sportsFetch }
        : {}),
      ...(typeof webhookOptions.nextGameLookup === 'function'
        ? { nextGameLookup: webhookOptions.nextGameLookup }
        : {}),
      ...(typeof webhookOptions.lastGameLookup === 'function'
        ? { lastGameLookup: webhookOptions.lastGameLookup }
        : {}),
      ...(typeof webhookOptions.cacheNow === 'function'
        ? { now: webhookOptions.cacheNow }
        : {}),
      logger,
    });
  app.locals.preloadCache = preloadCache;
  const googleClient = google ?? toolsCheckDeps.google;
  const pictureService =
    providedPictureService ??
    createDrivePictureService({
      google: googleClient,
      contactAliases:
        typeof dialogflow?.getContactAliases === 'function'
          ? () => dialogflow.getContactAliases()
          : undefined,
      photoMatcher: createPhotoMatcher({
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.GEMINI_MODEL,
        logger,
      }),
      logger,
    });
  const webPictureService =
    providedWebPictureService ??
    createWebPictureService({
      fetchImpl: typeof webPictureFetch === 'function' ? webPictureFetch : fetch,
      logger,
    });

  // One fast-path setup for Slack, phone, and voice. ESPN is the fallback when
  // the sports cache is empty or stale. Slack uses the cache-first branch;
  // phone and voice keep their existing limits and order.
  const runFastPath = (text, extra = {}) =>
    runPhoneFastPath({
      text,
      now: webhookNow,
      radioLookup: webhookRadioLookup,
      songLookup: webhookSongLookup,
      newsSearch: preloadCache.getNews,
      weatherLookup: preloadCache.getWeather,
      ...(typeof preloadCache.readWeather === 'function'
        ? { readWeather: (city) => preloadCache.readWeather(city) }
        : {}),
      ...(typeof preloadCache.readNews === 'function'
        ? { readNews: () => preloadCache.readNews() }
        : {}),
      youtubeLatestLookup: async ({ text: question, history, userId, conversationKey }) => {
        if (typeof ai?.lookupYouTubeLatest !== 'function') {
          return '';
        }
        try {
          return await ai.lookupYouTubeLatest({
            text: question,
            history,
            userId,
            conversationKey,
          });
        } catch (error) {
          logger.error('YouTube fast lookup failed: %s', error?.message ?? error);
          return '';
        }
      },
      ...(googleClient
        ? {
            calendarLookup: (question) =>
              answerCalendarQuick({
                text: question,
                google: googleClient,
                now: webhookNow,
              }),
          }
        : {}),
      ...(messaging && typeof messaging.handle === 'function'
        ? {
            messageLookup: (question, options = {}) =>
              messaging.handle(question, {
                source: 'slack',
                ...options,
              }),
          }
        : {}),
      ...(pc && typeof pc.handle === 'function'
        ? {
            pcLookup: (question, options = {}) =>
              pc.handle(question, options),
          }
        : {}),
      pictureLookup: async (question, options = {}) => {
        // Picture send requests, including "send the Bee Bop picture to Jeff",
        // are Messenger sends, not a request to post a picture in Slack. Never
        // answer them with a Drive or web/stock photo search.
        if (isPictureSendRequest(question)) {
          return { handled: false, reply: '' };
        }
        let drive = null;
        if (pictureService && typeof pictureService.handle === 'function') {
          try {
            drive = await pictureService.handle(question, options);
          } catch (error) {
            logger.error(
              'Drive picture path failed: %s',
              error?.message ?? error,
            );
          }
        }
        // Order: saved contact photo and Drive folder pictures first, then
        // web photo search only when no Drive/contact picture answered.
        if (drive?.handled && !drive.notFound) {
          return drive;
        }
        if (webPictureService && typeof webPictureService.handle === 'function') {
          try {
            const web = await webPictureService.handle(question, options);
            if (web?.handled) {
              return web;
            }
          } catch (error) {
            logger.warn(
              'Web picture path failed: %s',
              error?.message ?? error,
            );
          }
        }
        return drive ?? { handled: false, reply: '' };
      },
      contactLookup: async (question, options = {}) => {
        if (typeof messaging?.loadLinks === 'function') {
          try {
            await messaging.loadLinks();
          } catch {
            // Saved links are optional for a contact answer.
          }
        }
        return answerContactQuick({
          text: question,
          google: googleClient,
          contactAliases:
            typeof dialogflow?.getContactAliases === 'function'
              ? () => dialogflow.getContactAliases()
              : undefined,
          messengerLinkFor: (contact) =>
            messaging?.getMessengerLink?.(contact)?.url ?? '',
          ...options,
        });
      },
      stationListStore,
      readSports: () => preloadCache.readSports(),
      sportsFetch: (opts) => preloadCache.getSports(opts),
      nextGameLookup: (team, opts) => preloadCache.getNextGame(team, opts),
      lastGameLookup: (team, opts) => preloadCache.getLastGame(team, opts),
      logger,
      ...extra,
    });

  // Team for a short follow-up like "when is there next game" or "who do
  // they play next", from the most recent messages in this conversation.
  const sportsExtra = (text, memory, key) => {
    const question = parseSportsQuestion(text);
    if (!question.matched || question.team || !question.followUp) {
      return {};
    }
    const entries = memory?.get?.(key) ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const team = teamFromText(entries[i]?.text);
      if (team) {
        return { sportsTeam: team };
      }
    }
    return {};
  };
  // A cold instance has no cached weather until the first warm finishes.
  // Start that warm at boot so a phone call does not depend on the cron job.
  if (webhookOptions.warmOnStart === true) {
    setImmediate(() => {
      Promise.resolve()
        .then(() => preloadCache.refreshAll())
        .then((report) => {
          const weatherOk = report?.weather?.minneapolis?.ok;
          logger.log?.(
            `Startup warm finished: weather ${weatherOk ? 'ok' : 'failed'}.`,
          );
        })
        .catch((error) => {
          logger.warn?.('Startup warm failed: %s', error?.message ?? error);
        });
    });
  }

  const resolvedVoiceToken =
    (typeof voiceToken === 'string' && voiceToken.trim()) ||
    (typeof voiceOptions.token === 'string' && voiceOptions.token.trim()) ||
    createVoiceToken();
  // The live service turns this on with the stable voice key. Tests and other
  // app builds keep the old plain replies unless they opt in.
  const talkLiveEnabled =
    talkLive === true || (Boolean(talkLive) && typeof talkLive === 'object');
  const talkLiveBaseUrl =
    (typeof talkLive === 'object' &&
      talkLive &&
      typeof talkLive.baseUrl === 'string' &&
      talkLive.baseUrl.trim()) ||
    DEFAULT_PUBLIC_BASE_URL;
  const talkLiveUserId =
    (typeof talkLive === 'object' &&
      talkLive &&
      typeof talkLive.ownerSlackUserId === 'string' &&
      talkLive.ownerSlackUserId.trim()) ||
    DEFAULT_OWNER_SLACK_USER_ID;
  const voiceTurnGuard = createVoiceTurnGuard({
    ...(typeof webhookOptions.logNow === 'function'
      ? { now: webhookOptions.logNow }
      : {}),
  });
  const talkLiveUrl = talkLiveEnabled
    ? buildTalkLiveUrl({
        baseUrl: talkLiveBaseUrl,
        token: resolvedVoiceToken,
      })
    : undefined;
  const voiceMemory =
    voiceOptions.memory ??
    createConversationMemory({
      maxMessages: MAX_MEMORY_MESSAGES,
      maxConversations: WEBHOOK_MAX_CONVERSATIONS,
      ttlMs: WEBHOOK_MEMORY_TTL_MS,
    });

  app.disable('x-powered-by');

  // Fire-and-forget usage logging. It must never delay or break a reply.
  const logEvent = (event) => {
    try {
      eventLogger?.logEvent?.(event);
    } catch {
      // ignore logging errors
    }
  };

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok' });
  });

  // Short-lived hosted pictures for the PC bridge. The random link stops
  // working after a short time and is never listed anywhere public.
  app.get('/media/:token/:name', (req, res) => {
    const entry = mediaStore.get(req.params.token);
    if (!entry) {
      res.set('Cache-Control', 'no-store');
      res.status(404).type('text/plain').send('That picture link expired or is not valid.');
      return;
    }
    res.set({
      'Content-Type': entry.contentType,
      'Content-Length': String(entry.bytes.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(entry.bytes);
  });

  // The PC bridge checks these routes to update itself on the next start.
  app.get('/bridge/version', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ version: getBridgeVersion() });
  });

  app.get('/bridge/manifest', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(getBridgeManifest());
  });

  // Old UPDATE-BRIDGE.cmd copies downloaded from /bridge/files/update-bridge.js.
  // Keep this route so those copies still work.
  app.get('/bridge/files/:file', (req, res) => {
    const text = getBridgeFile(req.params.file);
    if (text === null) {
      res.status(404).type('text/plain').send('Not found.');
      return;
    }
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(text);
  });

  app.get('/bridge/file', (req, res) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const text = getBridgeFile(rel);
    if (text === null) {
      res.status(404).type('text/plain').send('Not found.');
      return;
    }
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(text);
  });

  app.get('/bridge/UPDATE-BRIDGE.cmd', (req, res) => {
    const text = getBridgeFile('UPDATE-BRIDGE.cmd') ?? '';
    if (!text) {
      res.status(404).type('text/plain').send('Not found.');
      return;
    }
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="UPDATE-BRIDGE.cmd"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.status(200).send(text);
  });

  // Ask the agent to read the reply in the voice from its Settings.
  async function readReplyWithAgentVoice(reply) {
    if (typeof dialogflow.synthesizeVoice !== 'function') {
      return null;
    }
    try {
      const clip = await dialogflow.synthesizeVoice(reply);
      if (clip?.audio?.length > 0) {
        return {
          audioBase64: Buffer.from(clip.audio).toString('base64'),
          audioMime: clip.mimeType || 'audio/mpeg',
        };
      }
    } catch (error) {
      logger.warn?.('Agent voice synthesis failed: %s', error?.message ?? error);
    }
    return null;
  }

  // Mirror one voice exchange into Mike's CASE11 DM in a short fixed format.
  // Slack errors and the small spam guard never break the spoken reply.
  async function mirrorVoiceTurn(sessionId, text, reply) {
    const messageText = formatVoiceTurnLog(text, reply);
    if (!messageText) {
      return 'empty';
    }
    if (!voiceTurnGuard.allow({ key: sessionId, text: messageText })) {
      return 'throttled';
    }
    try {
      await postMessage({ channel: talkLiveUserId, text: messageText });
      return 'posted';
    } catch (error) {
      logger.error('Voice turn Slack log failed: %s', error?.message ?? error);
      return 'failed';
    }
  }

  // A voice turn is fresh in BigQuery only after the buffered log flush, and
  // the Slack history cache must not hide it. Both steps are best effort.
  function refreshHistoryAfterVoiceTurn() {
    try {
      slackHistory?.invalidate?.(talkLiveUserId);
    } catch {
      // ignore cache errors
    }
    try {
      const pending = eventLogger?.flush?.();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // ignore flush errors
    }
  }

  function requireVoiceToken(req, res, next) {
    if (!tokenMatches(resolvedVoiceToken, req.get(VOICE_TOKEN_HEADER))) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    next();
  }

  // The big browser voice page is gone. Old bookmarks get a short plain line.
  app.get('/voice', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res
      .status(410)
      .type('text/plain')
      .send('The voice page is gone. Use the Talk live button in Slack.');
  });

  // Handoff page for the Slack Talk live button. It opens the Windows widget
  // on Mike's PC with the mic listening, or shows one plain start line.
  const sendTalkHandoff = (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).type('html').send(renderTalkHandoff(resolvedVoiceToken));
  };
  app.get('/voice/open', sendTalkHandoff);
  app.get('/talk/live', sendTalkHandoff);

  app.get('/voice/config', (req, res) => {
    res.status(200).json({ token: resolvedVoiceToken });
  });

  // Public download page for the voice apps. No secrets or tokens here.
  app.get('/downloads', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).type('html').send(renderDownloadsPage());
  });

  for (const file of Object.values(DOWNLOAD_FILES)) {
    app.get(file.route, (req, res, next) => {
      const filePath = path.join(path.resolve(downloadsDir), file.filename);
      res.download(
        filePath,
        file.filename,
        {
          headers: {
            'Content-Type': file.contentType,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, max-age=300',
          },
        },
        (error) => {
          if (!error) {
            return;
          }
          if (res.headersSent) {
            return;
          }
          if (error.code === 'ENOENT' || error.status === 404) {
            res.status(404).type('text/plain').send('That file is not ready yet.');
            return;
          }
          next(error);
        },
      );
    });
  }

  // Live voice chat: text in, short speakable reply out. Uses the shared brain
  // with its own per-session memory key so Slack and phone history stay apart.
  app.post(
    '/voice/answer',
    requireVoiceToken,
    express.json({ limit: '16kb' }),
    async (req, res) => {
      const sessionId =
        typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
      const text =
        typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!sessionId || sessionId.length > MAX_VOICE_SESSION_CHARS) {
        res.status(400).json({ error: 'Missing session.' });
        return;
      }
      if (!text || text.length > MAX_VOICE_TEXT_CHARS) {
        res.status(400).json({ error: 'Say something short and try again.' });
        return;
      }
      const memoryKey = `voice-web:${sessionId}`;
      const startedAt = Date.now();
      // Project requests use the same Slack relay as Slack DMs. The bot posts
      // the "PROJECT REQUEST:" message to Mike's CASE11 DM, then reads back a
      // short confirmation here.
      const projectRequest = await resolveProjectRequest(text, {
        classifier: projectClassifier,
      });
      if (projectRequest) {
        let sent = false;
        try {
          await postProjectRequest({
            postMessage,
            channel: talkLiveUserId,
            details: projectRequest.details,
          });
          sent = true;
        } catch (error) {
          logger.error('Voice project request failed: %s', error?.message ?? error);
        }
        const reply = sent
          ? VOICE_PROJECT_REQUEST_SENT_REPLY
          : VOICE_PROJECT_REQUEST_FAILED_REPLY;
        logEvent({
          kind: 'project_request',
          source: 'web',
          sessionId,
          userId: talkLiveUserId,
          question: text,
          answer: reply,
          intent: 'project_request',
          durationMs: Date.now() - startedAt,
          ok: sent,
          ...(sent ? {} : { error: 'Slack project request post failed.' }),
          meta: {
            channel: talkLiveUserId,
            path: 'project_request',
            ...(projectRequest.details ? {} : { noDetails: true }),
          },
        });
        if (sent) {
          refreshHistoryAfterVoiceTurn();
        }
        res.status(200).json({ reply });
        return;
      }
      try {
        // The whole voice answer stays inside the webhook deadline, so a slow
        // Dialogflow, fast path, or AI step never hangs the widget.
        const remainingMs = () =>
          Math.max(1, webhookDeadlineMs - (Date.now() - startedAt));
        const dfSessionId = `voice-web-${sessionId}`;
        // Tool requests (email, calendar, search) and help skip Dialogflow,
        // like Slack. Everything else asks Dialogflow first for the spoken
        // text.
        const toolJobRequest = isToolJobRequest(text);
        const mixedToolJob = splitMixedToolJob(text);
        const answerText = mixedToolJob ? mixedToolJob.toolText : text;
        const smartRequest = needsSmartAnswer(text) || toolJobRequest;
        let dialogflowResult = null;
        if (!smartRequest && !isHelpRequest(text)) {
          const dfOutcome = await withDeadline(
            Promise.resolve().then(() =>
              typeof dialogflow.detectIntentDetailed === 'function'
                ? dialogflow.detectIntentDetailed({ sessionId: dfSessionId, text })
                : dialogflow
                    .detectIntent({ sessionId: dfSessionId, text })
                    .then((reply) => ({ reply, isFallback: false, intentName: '' })),
            ),
            Math.max(1, Math.min(remainingMs(), VOICE_DIALOGFLOW_TIMEOUT_MS)),
          );
          if (dfOutcome === DEADLINE_REACHED) {
            logger.warn?.('Voice Dialogflow timed out; using the fallback chain.');
          } else if (dfOutcome?.error) {
            logger.error(
              'Voice Dialogflow failed: %s',
              dfOutcome.error?.message ?? dfOutcome.error,
            );
          } else if (dfOutcome) {
            const strongMatch =
              dfOutcome.isFallback !== true &&
              typeof dfOutcome.confidence === 'number' &&
              dfOutcome.confidence >= DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE;
            dialogflowResult = strongMatch
              ? dfOutcome
              : { ...dfOutcome, reply: '', isFallback: true };
          }
        }

        // Same fallback chain as the phone: quick spoken answers (time,
        // weather, news, music, scores) win over a stale Dialogflow line,
        // then the shared brain uses Dialogflow or the AI on a fallback.
        const answerOutcome = await withDeadline(
          Promise.resolve().then(async () => {
            if (!toolJobRequest) {
              try {
                const fastOutcome = await runFastPath(text, {
                  ...sportsExtra(text, voiceMemory, memoryKey),
                  conversationKey: memoryKey,
                  source: 'voice',
                });
                if (fastOutcome?.handled && fastOutcome.reply) {
                  return { fast: true, reply: fastOutcome.reply };
                }
              } catch (error) {
                logger.error('Voice fast path failed: %s', error?.message ?? error);
              }
            }
            // A Dialogflow timeout or error counts as a fallback, so the AI
            // chain can still answer.
            const dfForBrain =
              dialogflowResult ?? { reply: '', isFallback: true, intentName: '' };
            const outcome = await answerMessage({
              text: answerText,
              userId: memoryKey,
              conversationKey: memoryKey,
              sessionId: dfSessionId,
              dialogflow: {
                async detectIntentDetailed() {
                  return dfForBrain;
                },
                async detectIntent() {
                  return dfForBrain.reply ?? '';
                },
              },
              ai,
              backupAi,
              memory: voiceMemory,
              limits: webhookGeminiLimits,
              skipDialogflow: smartRequest,
              ...(linkSummaries ? { linkSummaries } : {}),
              logger,
            });
            return { fast: false, outcome };
          }),
          remainingMs(),
        );

        let reply;
        let intentName;
        let path;
        let fastPath = false;
        let outcome = null;
        if (answerOutcome === DEADLINE_REACHED) {
          reply = WEBHOOK_TIMEOUT_REPLY;
          path = 'timeout';
        } else if (answerOutcome?.error) {
          throw answerOutcome.error;
        } else if (answerOutcome?.fast) {
          fastPath = true;
          reply = sanitizeVoiceReply(answerOutcome.reply) || VOICE_FALLBACK_REPLY;
          intentName = 'fast_path';
          path = 'fast_path';
          if (voiceMemory) {
            voiceMemory.add(memoryKey, 'user', text);
            voiceMemory.add(memoryKey, 'model', reply);
          }
        } else {
          outcome = answerOutcome?.outcome;
          reply = sanitizeVoiceReply(outcome?.reply) || VOICE_FALLBACK_REPLY;
          if (mixedToolJob && outcome?.path === 'ai') {
            reply = `${reply} For the song, I can send a link or make it here as a project request.`;
          }
          intentName = outcome?.intentName || undefined;
          path = outcome?.path || 'ai';
        }

        const [audio, dmLog] = await Promise.all([
          readReplyWithAgentVoice(reply),
          mirrorVoiceTurn(sessionId, text, reply),
        ]);
        logEvent({
          kind: 'voice_web',
          source: 'web',
          sessionId,
          userId: talkLiveUserId,
          question: text,
          answer: reply,
          intent: intentName,
          durationMs: Date.now() - startedAt,
          ok: true,
          meta: {
            fastPath,
            path,
            hasAudio: Boolean(audio),
            dmLog,
            ...(Array.isArray(outcome?.aiErrors) && outcome.aiErrors.length > 0
              ? { aiErrors: outcome.aiErrors.slice(0, 4) }
              : {}),
          },
        });
        refreshHistoryAfterVoiceTurn();
        res.status(200).json({ reply, ...(audio ?? {}) });
      } catch (error) {
        logger.error('Voice answer failed: %s', error?.message ?? error);
        logEvent({
          kind: 'error',
          source: 'voice_web',
          sessionId,
          userId: memoryKey,
          question: text,
          durationMs: Date.now() - startedAt,
          ok: false,
          error: String(error?.message ?? error),
        });
        res.status(500).json({ error: VOICE_FALLBACK_REPLY });
      }
    },
  );

  // Live voice chat fallback: raw audio or multipart audio goes to the same
  // Groq Whisper client that Slack voice clips use.
  app.post(
    '/voice/transcribe',
    requireVoiceToken,
    express.raw({ type: () => true, limit: VOICE_TRANSCRIBE_BODY_LIMIT }),
    async (req, res) => {
      const startedAt = Date.now();
      if (!transcribe || typeof transcribe.transcribe !== 'function') {
        res.status(503).json({ error: VOICE_TRANSCRIBE_NOT_CONFIGURED });
        return;
      }
      const contentType = String(req.get('content-type') ?? '');
      const isMultipart = /^multipart\/form-data/i.test(contentType);
      const isAudio = /^(?:audio\/|application\/octet-stream)/i.test(contentType);
      if (!isMultipart && !isAudio) {
        res.status(415).json({ error: VOICE_TRANSCRIBE_BAD_TYPE });
        return;
      }
      let clip = null;
      try {
        clip = extractVoiceAudio(req);
      } catch {
        clip = null;
      }
      if (!clip) {
        res.status(400).json({ error: VOICE_TRANSCRIBE_BAD_TYPE });
        return;
      }
      if (clip.audio.length > MAX_AUDIO_BYTES) {
        res.status(413).json({ error: VOICE_TRANSCRIBE_TOO_BIG });
        return;
      }
      try {
        const text = String(
          (await transcribe.transcribe({
            audio: clip.audio,
            mimeType: clip.mimeType,
            filename: clip.filename,
          })) ?? '',
        ).trim();
        if (!text) {
          res.status(422).json({ error: VOICE_TRANSCRIBE_EMPTY });
          return;
        }
        logEvent({
          kind: 'voice_clip',
          source: 'voice_web',
          question: text,
          answer: text,
          durationMs: Date.now() - startedAt,
          ok: true,
          meta: { step: 'transcribe' },
        });
        res.status(200).json({ text });
      } catch (error) {
        logger.error('Voice transcription failed: %s', error?.message ?? error);
        logEvent({
          kind: 'voice_clip',
          source: 'voice_web',
          durationMs: Date.now() - startedAt,
          ok: false,
          error: String(error?.message ?? error),
          meta: { step: 'transcribe' },
        });
        res.status(502).json({ error: VOICE_TRANSCRIBE_FAILED });
      }
    },
  );

  // Warm all phone caches before a call needs them. Protected by the same
  // shared token as the Dialogflow webhook. GET and POST both work.
  app.all('/warm', async (req, res) => {
    if (
      !tokenMatches(dialogflowWebhookToken, req.get(WEBHOOK_TOKEN_HEADER))
    ) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    try {
      const report = await preloadCache.refreshAll();
      res.status(200).json(report);
    } catch (error) {
      logger.error('Warm refresh failed: %s', error?.message ?? error);
      res.status(500).json({ error: 'Warm refresh failed.' });
    }
  });

  app.get('/warm/status', (req, res) => {
    if (
      !tokenMatches(dialogflowWebhookToken, req.get(WEBHOOK_TOKEN_HEADER))
    ) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    res.status(200).json(preloadCache.status());
  });

  // Cheap read-only check for every external tool. Same token header as the
  // phone webhook. Weather, news, and sports read the warmed cache only.
  app.get('/tools-check', async (req, res) => {
    if (
      !tokenMatches(dialogflowWebhookToken, req.get(WEBHOOK_TOKEN_HEADER))
    ) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    try {
      const report = await runToolsCheck({
        google: toolsCheckDeps.google,
        slackToken: toolsCheckDeps.slackToken,
        countEvents: toolsCheckDeps.countEvents,
        cache: preloadCache,
        ...(typeof toolsCheckDeps.slackAuth === 'function'
          ? { slackAuth: toolsCheckDeps.slackAuth }
          : {}),
        ...(typeof toolsCheckDeps.now === 'function'
          ? { now: toolsCheckDeps.now }
          : {}),
        logger,
      });
      res.status(200).json(report);
    } catch (error) {
      logger.error('Tools check failed: %s', error?.message ?? error);
      res.status(500).json({ error: 'Tools check failed.' });
    }
  });

  // Dialogflow ES webhook for phone gateways and other voice integrations.
  // The shared secret header keeps the route closed. Caller text is not logged.
  app.post(
    '/dialogflow-webhook',
    express.json({ type: ['application/json', 'application/*+json'], limit: '100kb' }),
    async (req, res) => {
      if (
        !tokenMatches(
          dialogflowWebhookToken,
          req.get(WEBHOOK_TOKEN_HEADER),
        )
      ) {
        res.status(401).json({ error: 'Unauthorized.' });
        return;
      }

      const request = parseWebhookRequest(req.body);
      if (!request.session) {
        res.status(400).json({ error: 'Missing session.' });
        return;
      }

      // A Dialogflow fulfillment callback for a session this server just asked
      // about is not a phone caller. Return Dialogflow's own text and skip the
      // phone webhook path, so a Slack message never runs twice.
      if (
        typeof dialogflow?.isLocalSession === 'function' &&
        dialogflow.isLocalSession(request.session)
      ) {
        res.status(200).json({
          fulfillmentText: String(
            req.body?.queryResult?.fulfillmentText ?? '',
          ),
        });
        return;
      }

      // Phone gateways send empty queryText on silence and no-input turns.
      // Answer 200 with a short line so Dialogflow does not repeat its
      // static fallback forever.
      if (!request.text) {
        const reply =
          request.source === TELEPHONY_SOURCE
            ? WEBHOOK_EMPTY_INPUT_REPLY
            : String(req.body?.queryResult?.fulfillmentText ?? '').trim();
        res
          .status(200)
          .json(buildWebhookResponse({ reply, source: request.source }));
        return;
      }

      // Use the intent result Dialogflow already put in this request. Calling
      // Dialogflow again could loop back into this webhook.
      const queryResult = req.body?.queryResult;
      const requestDialogflow = {
        async detectIntentDetailed() {
          return summarizeQueryResult(queryResult);
        },
        async detectIntent() {
          return summarizeQueryResult(queryResult).reply;
        },
      };

      const startedAt = Date.now();
      const { source } = request;
      const isTelephony = source === TELEPHONY_SOURCE;
      const logSource = isTelephony ? 'phone' : source || 'webhook';
      const logKind = isTelephony ? 'call' : 'webhook';
      const logQuestion = request.text.replace(/^phone:\s*/i, '');
      const rawRequestText = isTelephony ? logQuestion : request.text;
      const toolJobRequest = isToolJobRequest(rawRequestText);
      const mixedToolJob = splitMixedToolJob(rawRequestText);
      const answerText = mixedToolJob ? mixedToolJob.toolText : rawRequestText;

      // Voice synthesis echo: Dialogflow sends "speak this text: ..." here
      // and reads back the rest of the text in the agent's Settings voice.
      if (request.intentName === SPEAK_INTENT_NAME) {
        const echoed = stripSpeakPrefix(request.text);
        logEvent({
          kind: 'webhook',
          source: 'dialogflow',
          sessionId: request.session,
          question: logQuestion,
          answer: echoed,
          intent: request.intentName,
          durationMs: Date.now() - startedAt,
          ok: true,
          meta: { step: 'speak_echo', path: 'speak_echo' },
        });
        res.status(200).json({
          fulfillmentText: echoed,
        });
        return;
      }
      const remainingMs = () =>
        Math.max(1, webhookDeadlineMs - (Date.now() - startedAt));

      // Phone-only fast paths (time, music, news) skip Dialogflow and Gemini so
      // the caller gets a quick spoken answer. Tool jobs skip them so the AI
      // tool loop handles the job.
      const contactQuick =
        parseContactQuestion(rawRequestText).matched ||
        hasPendingContactChoice(request.session);
      const messageQuick =
        isMessageSendRequest(rawRequestText) ||
        hasMessengerChatLink(rawRequestText) ||
        (typeof messaging?.isPending === 'function' &&
          messaging.isPending(request.session));
      const pictureQuick =
        isDrivePictureRequest(rawRequestText) ||
        (typeof pictureService?.isPending === 'function' &&
          pictureService.isPending(request.session));
      const versionQuick = isVersionQuestion(rawRequestText);
      if (
        isTelephony &&
        (!toolJobRequest ||
          contactQuick ||
          messageQuick ||
          pictureQuick ||
          versionQuick)
      ) {
        const fastOutcome = await withDeadline(
          Promise.resolve().then(() =>
            runFastPath(logQuestion, {
              // Strip the "phone:" prefix so fast lanes match by words.
              ...sportsExtra(logQuestion, callMemory, request.session),
              conversationKey: request.session,
              source: 'phone',
            }),
          ),
          remainingMs(),
        );
        if (fastOutcome === DEADLINE_REACHED) {
          res.status(200).json(
            buildWebhookResponse({ reply: WEBHOOK_TIMEOUT_REPLY, source }),
          );
          return;
        }
        if (fastOutcome?.error) {
          logger.error(
            'Phone fast path failed: %s',
            fastOutcome.error?.message ?? fastOutcome.error,
          );
        }
        if (fastOutcome?.handled && fastOutcome.reply) {
          const fastReply = buildWebhookResponse({ reply: fastOutcome.reply, source });
          // Keep the turn so "they" and "next game" follow-ups know the team.
          callMemory?.add?.(request.session, 'user', logQuestion);
          callMemory?.add?.(request.session, 'model', fastReply.fulfillmentText);
          logEvent({
            kind: logKind,
            source: logSource,
            sessionId: request.session,
            question: logQuestion,
            // The log question keeps the caller words; the answer is only the
            // reply the phone speaks.
            answer: fastReply.fulfillmentText,
            intent: request.intentName || 'fast_path',
            durationMs: Date.now() - startedAt,
            ok: true,
            meta: { fastPath: true, path: 'fast_path', providerSource: source },
          });
          res.status(200).json(fastReply);
          return;
        }
      }

      // Never let Dialogflow time out with an error response. If the brain is
      // not done by the hard deadline, answer 200 with a short spoken line.
      let reply = WEBHOOK_UNAVAILABLE_REPLY;
      const outcome = await withDeadline(
        answerMessage({
          text: answerText,
          userId: request.session,
          conversationKey: request.session,
          sessionId: request.session,
          dialogflow: requestDialogflow,
          ai,
          backupAi,
          memory: callMemory,
          ...(isTelephony ? { limits: webhookGeminiLimits } : {}),
          ...(toolJobRequest ? { skipDialogflow: true } : {}),
          logger,
        }),
        remainingMs(),
      );

      let callError = null;
      if (outcome === DEADLINE_REACHED) {
        reply = WEBHOOK_TIMEOUT_REPLY;
        callError = 'Deadline reached.';
      } else if (outcome?.error) {
        callError = String(outcome.error?.message ?? outcome.error);
        logger.error(
          'Dialogflow webhook failed: %s',
          outcome.error?.message ?? outcome.error,
        );
      } else {
        reply = outcome.reply;
        if (mixedToolJob && outcome?.path === 'ai' && reply) {
          reply = `${reply} For the song, I can send a link or make it here as a project request.`;
        }
      }

      const webhookReply = buildWebhookResponse({ reply, source });
      logEvent({
        kind: logKind,
        source: logSource,
        sessionId: request.session,
        question: logQuestion,
        // The log question keeps the caller words; the answer is only the
        // reply the phone speaks.
        answer: webhookReply.fulfillmentText,
        intent: outcome?.intentName || request.intentName || undefined,
        durationMs: Date.now() - startedAt,
        ok: !callError,
        error: callError || undefined,
        meta: {
          providerSource: source,
          path: outcome?.path || 'error',
          ...(Array.isArray(outcome?.aiErrors) && outcome.aiErrors.length > 0
            ? { aiErrors: outcome.aiErrors.slice(0, 4) }
            : {}),
        },
      });
      res.status(200).json(webhookReply);
    },
  );

  app.get('/oauth2/start', (req, res) => {
    const clientId =
      typeof googleAuth.clientId === 'string' ? googleAuth.clientId.trim() : '';
    if (!clientId) {
      res
        .status(500)
        .type('text/plain')
        .send('GOOGLE_CLIENT_ID is not set on the server.');
      return;
    }

    const redirectUri =
      (typeof googleAuth.redirectUri === 'string' &&
        googleAuth.redirectUri.trim()) ||
      DEFAULT_GOOGLE_REDIRECT_URI;

    res.redirect(302, buildGoogleAuthUrl({ clientId, redirectUri }));
  });

  app.get('/oauth2/callback', async (req, res) => {
    const clientId =
      typeof googleAuth.clientId === 'string' ? googleAuth.clientId.trim() : '';
    const clientSecret =
      typeof googleAuth.clientSecret === 'string'
        ? googleAuth.clientSecret.trim()
        : '';
    const redirectUri =
      (typeof googleAuth.redirectUri === 'string' &&
        googleAuth.redirectUri.trim()) ||
      DEFAULT_GOOGLE_REDIRECT_URI;

    if (typeof req.query.error === 'string' && req.query.error) {
      res
        .status(400)
        .type('text/plain')
        .send(`Google did not allow access: ${req.query.error}`);
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (!code) {
      res.status(400).type('text/plain').send('Missing code.');
      return;
    }

    if (!clientId || !clientSecret) {
      res
        .status(500)
        .type('text/plain')
        .send(
          'Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
        );
      return;
    }

    let tokens;
    try {
      tokens = await exchangeCodeForTokens({
        code,
        clientId,
        clientSecret,
        redirectUri,
        fetchImpl: googleAuth.fetchImpl,
      });
    } catch (error) {
      logger.error('Google OAuth callback failed: %s', error?.message ?? error);
      res
        .status(502)
        .type('text/plain')
        .send('Google token exchange failed. Open /oauth2/start and try again.');
      return;
    }

    const refreshToken =
      typeof tokens?.refresh_token === 'string'
        ? tokens.refresh_token.trim()
        : '';

    if (!refreshToken) {
      res
        .status(200)
        .type('text/plain')
        .send(
          'Google did not return a refresh token. Remove the bot access at myaccount.google.com/permissions and open /oauth2/start again.',
        );
      return;
    }

    // The owner copies this line from the Render logs.
    logger.log?.(`GOOGLE_REFRESH_TOKEN=${refreshToken}`);
    const grantedScope = typeof tokens?.scope === 'string' ? tokens.scope.trim() : '';
    logger.log?.(
      `Google callback refresh token ID ${refreshTokenId(refreshToken)}; scopes: ${grantedScope || '(none returned)'}`,
    );
    res
      .status(200)
      .type('html')
      .send(renderCallbackPage(refreshToken, grantedScope));
  });

  app.get('/oauth2/status', async (req, res) => {
    const clientId =
      typeof googleAuth.clientId === 'string' ? googleAuth.clientId.trim() : '';
    const clientSecret =
      typeof googleAuth.clientSecret === 'string'
        ? googleAuth.clientSecret.trim()
        : '';
    const refreshToken =
      typeof googleAuth.refreshToken === 'string'
        ? googleAuth.refreshToken.trim()
        : '';

    const processStartedAt = new Date(
      Date.now() - Math.round(process.uptime() * 1000),
    ).toISOString();
    const renderCommit = String(process.env.RENDER_GIT_COMMIT ?? '')
      .trim()
      .slice(0, 12);
    const lines = [
      `GOOGLE_REFRESH_TOKEN: ${refreshToken ? 'set' : 'not set'}`,
      ...(refreshToken
        ? [`Refresh token ID (not secret): ${refreshTokenId(refreshToken)}`]
        : []),
      `Server process started: ${processStartedAt}`,
      `Render commit: ${renderCommit || 'unknown'}`,
    ];

    if (!refreshToken) {
      lines.push('Google status: not connected.');
      lines.push(`Open this link once: ${GOOGLE_OAUTH_START_URL}`);
      res.type('text/plain').send(lines.join('\n'));
      return;
    }

    if (!clientId || !clientSecret) {
      lines.push(
        'Token refresh: not tested (GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET is not set).',
      );
      res.type('text/plain').send(lines.join('\n'));
      return;
    }

    try {
      const client = createGoogleClient({
        clientId,
        clientSecret,
        refreshToken,
        redirectUri:
          (typeof googleAuth.redirectUri === 'string' &&
            googleAuth.redirectUri.trim()) ||
          DEFAULT_GOOGLE_REDIRECT_URI,
        fetchImpl: googleAuth.fetchImpl,
        now: googleAuth.now,
      });
      const profile = await client.getProfile();
      lines.push('Token refresh: ok');
      if (profile?.emailAddress) {
        lines.push(`Gmail account: ${profile.emailAddress}`);
      }
      // Check the scopes on the token without ever printing the token itself.
      try {
        const accessToken = await client.refreshAccessToken();
        const tokenInfoResponse = await (googleAuth.fetchImpl ?? fetch)(
          `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
          { signal: AbortSignal.timeout(10000) },
        );
        if (tokenInfoResponse.ok) {
          const info = await tokenInfoResponse.json().catch(() => null);
          const rawScope = String(info?.scope ?? '').trim();
          const granted = new Set(rawScope.split(/\s+/).filter(Boolean));
          lines.push(`Token scope string: ${rawScope || '(empty)'}`);
          const checks = [
            ['tasks', 'https://www.googleapis.com/auth/tasks'],
            ['contacts', 'https://www.googleapis.com/auth/contacts.readonly'],
            ['youtube', 'https://www.googleapis.com/auth/youtube.readonly'],
            ['drive', 'https://www.googleapis.com/auth/drive.readonly'],
          ];
          lines.push(
            `Token scopes: ${checks
              .map(([label, scope]) => `${label} ${granted.has(scope) ? 'yes' : 'no'}`)
              .join(', ')}`,
          );
        } else {
          const detail = String(await tokenInfoResponse.text().catch(() => ''))
            .split(accessToken)
            .join('[token]')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200);
          lines.push(
            `Token scope string: could not read (HTTP ${tokenInfoResponse.status}${detail ? `: ${detail}` : ''})`,
          );
        }
      } catch (error) {
        lines.push(
          `Token scope string: could not read (${String(error?.message ?? error).slice(0, 200)})`,
        );
      }
    } catch (error) {
      lines.push(
        `Token refresh: failed (${error?.message ?? 'error'}${error?.googleDetail ? `; Google said: ${error.googleDetail}` : ''})`,
      );
    }

    res.type('text/plain').send(lines.join('\n'));
  });

  app.post(
    '/slack/events',
    express.raw({ type: () => true, limit: '1mb' }),
    (req, res) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';

      const valid = verifySlackSignature({
        signingSecret,
        timestamp: req.get('x-slack-request-timestamp'),
        signature: req.get('x-slack-signature'),
        rawBody,
      });

      if (!valid) {
        res.status(401).type('text/plain').send('Invalid request signature.');
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        res.status(400).type('text/plain').send('Invalid JSON body.');
        return;
      }

      // Slack sends this when the Event Subscriptions URL is saved.
      if (payload?.type === 'url_verification') {
        if (typeof payload.challenge !== 'string') {
          res.status(400).type('text/plain').send('Missing challenge.');
          return;
        }

        res.status(200).type('text/plain').send(payload.challenge);
        return;
      }

      // Slack expects a 2xx answer within 3 seconds. Acknowledge first, then
      // call Dialogflow and Slack in the background.
      res.status(200).type('text/plain').send('');

      if (
        payload?.type === 'event_callback' &&
        !deduplicator.firstTime(payload.event_id)
      ) {
        return;
      }

      const task = processSlackEvent(payload, {
        dialogflow,
        ai,
        backupAi,
        memory,
        postMessage,
        speech,
        uploadFile,
        transcribe,
        downloadFile,
        ...(talkLiveUrl ? { talkLiveUrl, talkLiveUserId } : {}),
        fastPath: (text, options = {}) => runFastPath(text, options),
        ...(messaging && typeof messaging.isPending === 'function'
          ? { isMessagePending: (key) => messaging.isPending(key) }
          : {}),
        ...(pictureService && typeof pictureService.isPending === 'function'
          ? { isPicturePending: (key) => pictureService.isPending(key) }
          : {}),
        ...(slackHistory ? { history: slackHistory } : {}),
        ...(typeof systemCheck === 'function' ? { systemCheck } : {}),
        ...(linkSummaries ? { linkSummaries } : {}),
        ...(projectClassifier ? { projectClassifier } : {}),
        ...(urlFetch ? { urlFetch } : {}),
        ...(urlLookup ? { urlLookup } : {}),
        ...(linkCheckTimeoutMs ? { linkCheckTimeoutMs } : {}),
        ...(Number.isFinite(webhookOptions.slackReplyDeadlineMs) &&
        webhookOptions.slackReplyDeadlineMs > 0
          ? { slackReplyDeadlineMs: webhookOptions.slackReplyDeadlineMs }
          : {}),
        eventLogger,
        logger,
      }).catch((error) => {
        logger.error('Unhandled Slack event error: %s', error?.message ?? error);
      });

      pending.add(task);
      task.then(() => pending.delete(task));
    },
  );

  // Wait for acknowledged events to finish. Tests use this; it is not a route.
  app.locals.waitForIdle = async () => {
    while (pending.size > 0) {
      await Promise.all([...pending]);
    }
  };

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const isVoiceApi =
      typeof req.path === 'string' && req.path.startsWith('/voice/');
    if (isVoiceApi) {
      const status = error?.status === 413 ? 413 : error?.status === 400 ? 400 : 500;
      res.status(status).json({
        error:
          status === 413
            ? 'That request is too large.'
            : 'Request failed.',
      });
      return;
    }

    logger.error('HTTP request failed: %s', error?.message ?? error);
    const status = error?.status === 413 ? 413 : 500;
    res.status(status).type('text/plain').send('Request failed.');
  });

  return app;
}
