import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { createConversationMemory, createEventDeduplicator, extractSlackMessage, processSlackEvent } from './bot.js';
import { answerMessage } from './brain.js';
import { createPreloadCache } from './cache.js';
import { createDriveService } from './drive.js';
import { createGeminiService } from './gemini.js';
import { createGoogleClient } from './google.js';
import { createGroqService } from './groq.js';
import { runPhoneFastPath } from './phone.js';
import { MAX_AUDIO_BYTES } from './transcribe.js';
import { createSpeechService } from './speech.js';
import { createToolbox } from './tools.js';
import {
  createVoiceToken,
  extractVoiceAudio,
  renderVoicePage,
  sanitizeVoiceReply,
  VOICE_TRANSCRIBE_BODY_LIMIT,
} from './voice-web.js';
import { createVoiceService } from './voice.js';

export { createApp };

const SLACK_REQUEST_MAX_AGE_SECONDS = 5 * 60;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 2500;
const WEBHOOK_ENVELOPE = {
  google: {
    expectUserResponse: true,
    richResponse: { items: [{ simpleResponse: { textToSpeech: '' } }] },
  },
};

function stripPhoneChannel(text) {
  const match = /^phone:\s*(.*)$/i.exec(text ?? '');
  return match ? match[1].trim() : String(text ?? '').trim();
}

function formatPhoneWebhookReply(text) {
  return {
    fulfillmentText: text,
    fulfillmentMessages: [{ text: { text: [text] } }],
    payload: WEBHOOK_ENVELOPE,
  };
}

/**
 * Build the Express app. Tests inject fake Slack, Dialogflow, Gemini, speech,
 * and Gmail clients; production wiring lives in server.js.
 */
function createApp({
  signingSecret,
  dialogflow,
  ai,
  backupAi,
  memory,
  todoStore,
  postMessage,
  postFile,
  downloadFile,
  speech,
  uploadFile,
  transcribe,
  google,
  drive,
  weatherLocation,
  webLookup,
  radioLookup,
  newsSearch,
  weatherLookup,
  readSports,
  now = () => new Date(),
  logger = console,
  waitUntil = null,
  telegram,
  webhookTimeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS,
  radio = {},
  voiceToken,
  voiceOptions = {},
}) {
  const app = express();
  const seenEvents = createEventDeduplicator();
  const chatMemory = memory ?? createConversationMemory();
  const voiceMemory = createConversationMemory();
  const preloadCache = createPreloadCache({
    weatherLookup,
    newsSearch,
    readSports,
    logger,
  });
  const resolvedVoiceToken =
    voiceToken ?? createVoiceToken(voiceOptions);

  const waitForIdle = async () => {
    if (typeof waitUntil !== 'function') {
      return;
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const result = await Promise.resolve(waitUntil());
      if (!result) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const webhookNow = () => now();
  const webhookRadioLookup = radioLookup ?? radio.lookup;

  const stopEverything = () => {
    process?.off?.('SIGINT', stopEverything);
    process?.off?.('SIGTERM', stopEverything);
    preloadCache.stop();
  };
  process?.once?.('SIGINT', stopEverything);
  process?.once?.('SIGTERM', stopEverything);

  // Slack signs every request; reject anything that is not from Slack.
  function isValidSlackRequest(req) {
    if (!signingSecret) {
      return false;
    }
    const timestamp = req.get('x-slack-request-timestamp');
    const signature = req.get('x-slack-signature');
    if (!timestamp || !signature) {
      return false;
    }
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(age) || age > SLACK_REQUEST_MAX_AGE_SECONDS) {
      return false;
    }
    const rawBody = req.rawBody ?? '';
    const expected = 'v0=' + createHmac('sha256', signingSecret)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  app.post(
    '/slack/events',
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
    async (req, res) => {
      if (!isValidSlackRequest(req)) {
        res.status(401).json({ error: 'invalid signature' });
        return;
      }

      const payload = req.body;

      if (payload?.type === 'url_verification') {
        res.type('text/plain').send(payload.challenge ?? '');
        return;
      }

      if (payload?.event_id && !seenEvents.firstTime(payload.event_id)) {
        res.status(200).json({ ok: true, duplicate: true });
        return;
      }

      res.status(200).json({ ok: true });

      const work = processSlackEvent(payload, {
        dialogflow,
        ai,
        backupAi,
        memory: chatMemory,
        postMessage,
        postFile,
        downloadFile,
        speech,
        uploadFile,
        transcribe,
        logger,
      }).catch((error) => {
        logger.error?.('Slack event failed: %s', error?.message ?? error);
      });

      if (typeof waitUntil === 'function') {
        waitUntil(work);
      }
    },
  );

  // Dialogflow phone gateway webhook: Google sends phone turns here.
  app.post(
    '/webhook',
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
    async (req, res) => {
      const start = Date.now();
      const deadline = start + webhookTimeoutMs;
      const queryResult = req.body?.queryResult ?? {};
      const rawQueryText = queryResult.queryText;
      const queryText =
        typeof rawQueryText === 'string'
          ? stripPhoneChannel(rawQueryText)
          : '';
      const sessionId = req.body?.session ?? `webhook-${Date.now()}`;

      if (!queryText) {
        res.json(formatPhoneWebhookReply('Please tell me what you need.'));
        return;
      }

      // Short phone questions answer from local data without the model.
      let handled = false;
      let reply = '';
      try {
        const fast = await runPhoneFastPath({
          text: queryText,
          now: webhookNow,
          radioLookup: webhookRadioLookup,
          newsSearch: preloadCache.getNews,
          weatherLookup: preloadCache.getWeather,
          readSports: () => preloadCache.readSports(),
          logger,
        });
        handled = Boolean(fast?.handled);
        reply = String(fast?.reply ?? '');
      } catch (error) {
        logger.warn?.('Phone fast path failed: %s', error?.message ?? error);
      }

      if (handled && reply) {
        res.json(formatPhoneWebhookReply(reply));
        return;
      }

      const remaining = deadline - Date.now();
      const brainTimeoutMs = Math.max(250, remaining - 150);
      let timer;
      try {
        const outcome = await Promise.race([
          answerMessage({
            text: queryText,
            userId: 'phone-caller',
            conversationKey: sessionId,
            sessionId,
            dialogflow,
            ai,
            backupAi,
            memory: chatMemory,
            limits: { timeoutMs: brainTimeoutMs },
            logger,
          }),
          new Promise((resolve) => {
            timer = setTimeout(
              () => resolve({ reply: '' }),
              brainTimeoutMs + 100,
            );
          }),
        ]);
        reply = String(outcome?.reply ?? '');
      } catch (error) {
        logger.error?.('Phone webhook failed: %s', error?.message ?? error);
      } finally {
        clearTimeout(timer);
      }

      if (Date.now() >= deadline) {
        res.json(formatPhoneWebhookReply(''));
        return;
      }

      res.json(formatPhoneWebhookReply(reply || 'Sorry, please try again.'));
    },
  );

  // Voice site: the token is embedded in the page and checked on every call.
  function requireVoiceToken(req, res, next) {
    const supplied = String(req.get('x-voice-token') ?? '');
    const a = Buffer.from(supplied);
    const b = Buffer.from(resolvedVoiceToken);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    next();
  }

  app.get('/voice', (_req, res) => {
    res.type('html').send(renderVoicePage({ token: resolvedVoiceToken }));
  });

  app.get('/voice/config', (_req, res) => {
    res.json({
      token: resolvedVoiceToken,
      transcribe: typeof transcribe?.transcribe === 'function',
    });
  });

  app.post('/voice/answer', express.json(), requireVoiceToken, async (req, res) => {
    const sessionId = String(req.body?.sessionId ?? '').trim().slice(0, 80);
    const text = String(req.body?.text ?? '').trim().slice(0, 1000);
    if (!sessionId) {
      res.status(400).json({ error: 'Missing sessionId.' });
      return;
    }
    if (text.length < 2) {
      res.status(400).json({ error: 'Text is too short.' });
      return;
    }

    const memoryKey = `voice-web:${sessionId}`;

    // Fast local answers first (time, weather, news, scores, music).
    try {
      const fast = await runPhoneFastPath({
        text,
        now: webhookNow,
        radioLookup: webhookRadioLookup,
        newsSearch: preloadCache.getNews,
        weatherLookup: preloadCache.getWeather,
        readSports: () => preloadCache.readSports(),
        logger,
      });
      if (fast?.handled && fast?.reply) {
        const reply = sanitizeVoiceReply(fast.reply) || fast.reply;
        voiceMemory.add(memoryKey, 'user', text);
        voiceMemory.add(memoryKey, 'model', reply);
        res.json({ reply });
        return;
      }
    } catch (error) {
      logger.warn?.('Voice fast path failed: %s', error?.message ?? error);
    }

    try {
      // The voice site never uses Dialogflow set answers. It goes straight
      // to Groq or Gemini with tools, plus the pending-action check.
      const outcome = await answerMessage({
        text,
        userId: memoryKey,
        conversationKey: memoryKey,
        sessionId: `voice-web-${sessionId}`,
        ai,
        backupAi,
        memory: voiceMemory,
        skipDialogflow: true,
        skipHelp: true,
        logger,
      });
      const reply = sanitizeVoiceReply(outcome?.reply ?? '');
      res.json({ reply });
    } catch (error) {
      logger.error?.('Voice answer failed: %s', error?.message ?? error);
      res.status(502).json({ error: 'Could not answer right now.' });
    }
  });

  app.post(
    '/voice/transcribe',
    express.json({ limit: VOICE_TRANSCRIBE_BODY_LIMIT }),
    requireVoiceToken,
    async (req, res) => {
      if (typeof transcribe?.transcribe !== 'function') {
        res.status(503).json({ error: 'VOICE_TRANSCRIBE_NOT_CONFIGURED' });
        return;
      }
      const audio = extractVoiceAudio(req);
      if (!audio) {
        res.status(415).json({ error: 'Send audio as audio/* or multipart.' });
        return;
      }
      const buffer = Buffer.isBuffer(audio.body) ? audio.body : Buffer.from(audio.body);
      if (buffer.length === 0) {
        res.status(400).json({ error: 'Empty audio.' });
        return;
      }
      if (buffer.length > MAX_AUDIO_BYTES) {
        res.status(413).json({ error: 'Audio is too large.' });
        return;
      }
      try {
        const text = await transcribe.transcribe({
          audio: buffer,
          mimeType: audio.mimeType,
          filename: audio.filename,
        });
        const cleaned = String(text ?? '').trim();
        if (!cleaned) {
          res.status(422).json({ error: 'No speech found.' });
          return;
        }
        res.json({ text: cleaned });
      } catch (error) {
        logger.error?.('Voice transcribe failed: %s', error?.message ?? error);
        res.status(502).json({ error: 'Could not transcribe audio.' });
      }
    },
  );

  app.locals.waitForIdle = waitForIdle;
  app.locals.preloadCache = preloadCache;
  app.locals.chatMemory = chatMemory;
  app.locals.voiceMemory = voiceMemory;
  app.locals.voiceToken = resolvedVoiceToken;

  return app;
}
