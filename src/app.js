import express from 'express';

import {
  createConversationMemory,
  createEventDeduplicator,
  processSlackEvent,
} from './bot.js';
import {
  buildGoogleAuthUrl,
  createGoogleClient,
  DEFAULT_GOOGLE_REDIRECT_URI,
  exchangeCodeForTokens,
  GOOGLE_OAUTH_START_URL,
} from './google.js';
import { verifySlackSignature } from './slack.js';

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
  postMessage,
  speech,
  uploadFile,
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
  if (typeof postMessage !== 'function') {
    throw new Error('A Slack postMessage function is required.');
  }

  const app = express();
  const pending = new Set();
  const deduplicator = createEventDeduplicator();
  const memory = createConversationMemory();

  app.disable('x-powered-by');

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok' });
  });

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
        memory,
        postMessage,
        speech,
        uploadFile,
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
