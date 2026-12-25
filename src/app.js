import express from 'express';

import {
  createConversationMemory,
  createEventDeduplicator,
  processSlackEvent,
} from './bot.js';
import { verifySlackSignature } from './slack.js';

/**
 * Build the Express app. Dependencies are passed in so tests can mock
 * Dialogflow and Slack without any network calls.
 */
export function createApp({
  signingSecret,
  dialogflow,
  ai,
  postMessage,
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
