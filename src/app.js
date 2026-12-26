import express from 'express';

import {
  createConversationMemory,
  createEventDeduplicator,
  processSlackEvent,
} from './bot.js';
import { answerMessage } from './brain.js';
import { summarizeQueryResult } from './dialogflow.js';
import {
  buildGoogleAuthUrl,
  createGoogleClient,
  DEFAULT_GOOGLE_REDIRECT_URI,
  exchangeCodeForTokens,
  GOOGLE_OAUTH_START_URL,
} from './google.js';
import {
  PHONE_GEMINI_TIMEOUT_MS,
  PHONE_GEMINI_TOOL_ROUNDS,
  runPhoneFastPath,
} from './phone.js';
import { lookupIheartStations } from './radio.js';
import { searchNewsItems } from './search.js';
import { createPreloadCache } from './cache.js';
import { verifySlackSignature } from './slack.js';
import { lookupPhoneWeather } from './weather.js';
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

function renderCallbackPage(token) {
  const safeToken = escapeHtml(token);
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Google connected</title></head>',
    '<body style="font-family: sans-serif; padding: 24px;">',
    '<h1>Google is connected</h1>',
    '<p>Copy this into GOOGLE_REFRESH_TOKEN in Render, then save and redeploy.</p>',
    `<pre id="refresh-token" style="font-size: 20px; font-family: monospace; white-space: pre-wrap; word-break: break-all; background: #f4f4f4; padding: 16px; border: 1px solid #ccc;">${safeToken}</pre>`,
    `<p>GOOGLE_REFRESH_TOKEN=${safeToken}</p>`,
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
  webhookMemory,
  webhookOptions = {},
  googleAuth = {},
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
  const deduplicator = createEventDeduplicator();
  const memory = createConversationMemory();
  const callMemory =
    webhookMemory ??
    createConversationMemory({
      maxMessages: 6,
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
      ...(typeof webhookOptions.cacheNow === 'function'
        ? { now: webhookOptions.cacheNow }
        : {}),
      logger,
    });

  app.disable('x-powered-by');

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok' });
  });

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

      const { source } = request;
      const isTelephony = source === TELEPHONY_SOURCE;
      const startedAt = Date.now();
      const remainingMs = () =>
        Math.max(1, webhookDeadlineMs - (Date.now() - startedAt));

      // Phone-only fast paths (time, music, news) skip Dialogflow and Gemini so
      // the caller gets a quick spoken answer.
      if (isTelephony) {
        const fastOutcome = await withDeadline(
          Promise.resolve().then(() =>
            runPhoneFastPath({
              text: request.text,
              now: webhookNow,
              radioLookup: webhookRadioLookup,
              newsSearch: preloadCache.getNews,
              weatherLookup: preloadCache.getWeather,
              readSports: () => preloadCache.readSports(),
              logger,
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
          res.status(200).json(
            buildWebhookResponse({ reply: fastOutcome.reply, source }),
          );
          return;
        }
      }

      // Never let Dialogflow time out with an error response. If the brain is
      // not done by the hard deadline, answer 200 with a short spoken line.
      let reply = WEBHOOK_UNAVAILABLE_REPLY;
      const outcome = await withDeadline(
        answerMessage({
          text: request.text,
          userId: request.session,
          conversationKey: request.session,
          sessionId: request.session,
          dialogflow: requestDialogflow,
          ai,
          backupAi,
          memory: callMemory,
          ...(isTelephony ? { limits: webhookGeminiLimits } : {}),
          logger,
        }),
        remainingMs(),
      );

      if (outcome === DEADLINE_REACHED) {
        reply = WEBHOOK_TIMEOUT_REPLY;
      } else if (outcome?.error) {
        logger.error(
          'Dialogflow webhook failed: %s',
          outcome.error?.message ?? outcome.error,
        );
      } else {
        reply = outcome.reply;
      }

      res.status(200).json(buildWebhookResponse({ reply, source }));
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
    res.status(200).type('html').send(renderCallbackPage(refreshToken));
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

    const lines = [
      `GOOGLE_REFRESH_TOKEN: ${refreshToken ? 'set' : 'not set'}`,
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
    } catch (error) {
      lines.push(`Token refresh: failed (${error?.message ?? 'error'})`);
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

    logger.error('HTTP request failed: %s', error?.message ?? error);
    const status = error?.status === 413 ? 413 : 500;
    res.status(status).type('text/plain').send('Request failed.');
  });

  return app;
}
