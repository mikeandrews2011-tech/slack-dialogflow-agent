import 'dotenv/config';

import { existsSync } from 'node:fs';

import { createApp } from './app.js';
import { createDailyBriefing, createDailyBriefingScheduler } from './briefing.js';
import { createLinkSummaries } from './links.js';
import { createMapsService } from './maps.js';
import { createMediaStore } from './media-store.js';
import { createDrivePictureService } from './drive-pictures.js';
import { createPhotoMatcher } from './photo-match.js';
import { createReminderService, formatReminderText } from './reminders.js';
import { createStateStore } from './state-store.js';
import { createMessagingService } from './messaging.js';
import { createPcService } from './pc.js';
import { createTranslateService } from './translate.js';
import { createWebBrowser } from './web.js';
import { createProjectRequestClassifier } from './bot.js';
import {
  createBigQueryLogger,
  DEFAULT_BQ_DATASET,
  DEFAULT_BQ_PROJECT,
  DEFAULT_BQ_TABLE,
  runBigQueryQuery,
} from './bigquery.js';
import { createSlackHistory } from './history.js';
import {
  createSystemCheckScheduler,
  runSystemCheck,
  SCHEDULER_USER_ID,
  SCHEDULER_TIME_ZONE,
} from './system-check.js';
import {
  buildTalkLiveUrl,
  talkLiveBlocks,
  DEFAULT_PUBLIC_BASE_URL,
} from './talk-live.js';
import { createDialogflowService } from './dialogflow.js';
import {
  createGeminiService,
  createGroundedSearch,
  DEFAULT_GEMINI_MODEL,
} from './gemini.js';
import {
  createGoogleClient,
  DEFAULT_GOOGLE_REDIRECT_URI,
  GOOGLE_OAUTH_START_URL,
} from './google.js';
import { createGroqService, DEFAULT_GROQ_MODEL } from './groq.js';
import {
  downloadSlackFile,
  listSlackFiles,
  postSlackMessage,
  uploadSlackFile,
} from './slack.js';
import { createSlackPictureService } from './slack-pictures.js';
import { createStationListStore } from './radio.js';
import { createSpeech } from './speech.js';
import { createToolbox, createTodoStore } from './tools.js';
import { createTranscriptionService } from './transcribe.js';
import { deriveVoiceToken } from './voice-web.js';

function requireEnv(env, name) {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. Copy .env.example to .env and fill it in.`,
    );
  }
  return value;
}

function parseServiceAccountJson(raw) {
  let credentials;
  try {
    credentials = JSON.parse(raw);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON must be valid JSON.');
  }

  // Some hosts keep the escaped newlines from the key file as literal "\n".
  if (typeof credentials?.private_key === 'string') {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
  }

  return credentials;
}

function loadConfig(env = process.env) {
  const slackSigningSecret = requireEnv(env, 'SLACK_SIGNING_SECRET');
  const slackBotToken = requireEnv(env, 'SLACK_BOT_TOKEN');
  const dialogflowProjectId = requireEnv(env, 'DIALOGFLOW_PROJECT_ID');

  const port = Number(env.PORT?.trim() || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }

  const keyFilename = env.GOOGLE_APPLICATION_CREDENTIALS?.trim() || undefined;
  const inlineJson = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || undefined;

  if (keyFilename && !inlineJson && !existsSync(keyFilename)) {
    throw new Error(
      `GOOGLE_APPLICATION_CREDENTIALS points to a file that does not exist: ${keyFilename}`,
    );
  }

  return {
    port,
    slackSigningSecret,
    slackBotToken,
    dialogflowProjectId,
    dialogflowLanguageCode: env.DIALOGFLOW_LANGUAGE_CODE?.trim() || 'en',
    keyFilename: inlineJson ? undefined : keyFilename,
    credentials: inlineJson ? parseServiceAccountJson(inlineJson) : undefined,
    groqApiKey: env.GROQ_API_KEY?.trim() || undefined,
    groqModel: env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || undefined,
    geminiModel: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
    geminiTtsModel: env.GEMINI_TTS_MODEL?.trim() || undefined,
    dialogflowWebhookToken: env.DIALOGFLOW_WEBHOOK_TOKEN?.trim() || undefined,
    voiceToken: env.VOICE_TOKEN?.trim() || undefined,
    publicBaseUrl: env.PUBLIC_BASE_URL?.trim() || DEFAULT_PUBLIC_BASE_URL,
    ownerSlackUserId: env.OWNER_SLACK_USER_ID?.trim() || SCHEDULER_USER_ID,
    bigQueryProjectId: env.BIGQUERY_PROJECT_ID?.trim() || undefined,
    bigQueryDataset: env.BIGQUERY_DATASET?.trim() || undefined,
    googleClientId: env.GOOGLE_CLIENT_ID?.trim() || undefined,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET?.trim() || undefined,
    googleRefreshToken: env.GOOGLE_REFRESH_TOKEN?.trim() || undefined,
    googleRedirectUri:
      env.GOOGLE_REDIRECT_URI?.trim() || DEFAULT_GOOGLE_REDIRECT_URI,
    bridgeUrl: env.BRIDGE_URL?.trim() || '',
    bridgeToken: env.BRIDGE_TOKEN?.trim() || '',
  };
}

function main() {
  const config = loadConfig();

  const dialogflow = createDialogflowService({
    projectId: config.dialogflowProjectId,
    languageCode: config.dialogflowLanguageCode,
    keyFilename: config.keyFilename,
    credentials: config.credentials,
  });

  // Usage logging to BigQuery. Same service account as Dialogflow.
  const eventLogger = createBigQueryLogger({
    projectId: config.bigQueryProjectId,
    dataset: config.bigQueryDataset,
    credentials: config.credentials,
  });

  // Slack DM memory: recent chat rows from the same BigQuery table.
  const slackHistory = createSlackHistory({
    projectId: config.bigQueryProjectId,
    dataset: config.bigQueryDataset,
    credentials: config.credentials,
  });

  // The voice widget keeps one stable key across restarts. A fixed VOICE_TOKEN
  // wins; otherwise it is derived from the existing Slack signing secret.
  const resolvedVoiceToken =
    config.voiceToken || deriveVoiceToken(config.slackSigningSecret);
  const talkLiveUrl = buildTalkLiveUrl({
    baseUrl: config.publicBaseUrl,
    token: resolvedVoiceToken,
  });

  // System check: one report from the last 24 hours, used by the Slack
  // "system check" DM and the daily 8 AM Chicago DM.
  const runSystemCheckNow = () =>
    runSystemCheck({
      projectId: config.bigQueryProjectId,
      dataset: config.bigQueryDataset,
      credentials: config.credentials,
    });
  const systemCheckUserId =
    process.env.SYSTEM_CHECK_USER_ID?.trim() || SCHEDULER_USER_ID;
  const systemCheckProjectId = config.bigQueryProjectId || DEFAULT_BQ_PROJECT;
  const systemCheckDataset = config.bigQueryDataset || DEFAULT_BQ_DATASET;
  const systemCheckScheduler = createSystemCheckScheduler({
    runCheck: runSystemCheckNow,
    hasRunToday: async () => {
      const rows = await runBigQueryQuery({
        query: [
          'SELECT COUNT(*) AS n FROM',
          `\`${systemCheckProjectId}.${systemCheckDataset}.${DEFAULT_BQ_TABLE}\``,
          "WHERE kind = 'system_check' AND source = 'scheduler'",
          `AND DATE(ts, '${SCHEDULER_TIME_ZONE}') = DATE(CURRENT_TIMESTAMP(), '${SCHEDULER_TIME_ZONE}')`,
        ].join(' '),
        projectId: systemCheckProjectId,
        credentials: config.credentials,
      });
      return Number(rows[0]?.n ?? 0) > 0;
    },
    send: (text) => {
      const blocks =
        systemCheckUserId === config.ownerSlackUserId
          ? talkLiveBlocks(talkLiveUrl, { text })
          : undefined;
      return postSlackMessage({
        token: config.slackBotToken,
        channel: systemCheckUserId,
        text,
        ...(blocks ? { blocks } : {}),
      });
    },
    record: (event) => eventLogger.logEvent?.(event),
    logger: console,
  });

  const google = createGoogleClient({
    clientId: config.googleClientId,
    clientSecret: config.googleClientSecret,
    refreshToken: config.googleRefreshToken,
    redirectUri: config.googleRedirectUri,
  });

  // Voice clips need no extra key. Gemini TTS is tried first when a Gemini key
  // is set; Google Translate's spoken audio endpoint is the free fallback.
  const speech = createSpeech({
    geminiApiKey: config.geminiApiKey,
    geminiTtsModel: config.geminiTtsModel,
  });

  // Bot-owned state for reminders, muted senders, and the daily briefing
  // marker. It survives restarts on Render when BOT_STATE_FILE is set to a
  // persistent disk path; otherwise it uses data/bot-state.json.
  const stateStore = createStateStore({
    file: process.env.BOT_STATE_FILE?.trim() || 'data/bot-state.json',
  });
  const mediaStore = createMediaStore();
  const pictureService = createDrivePictureService({
    google,
    contactAliases:
      typeof dialogflow.getContactAliases === 'function'
        ? () => dialogflow.getContactAliases()
        : undefined,
    photoMatcher: createPhotoMatcher({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      logger: console,
    }),
    logger: console,
  });
  const slackPictureService = createSlackPictureService({
    listFiles: () => listSlackFiles({ token: config.slackBotToken }),
    downloadFile: (file) =>
      downloadSlackFile({
        token: config.slackBotToken,
        url: file?.url_private,
      }),
    logger: console,
  });
  const messaging = createMessagingService({
    google,
    contactAliases:
      typeof dialogflow.getContactAliases === 'function'
        ? () => dialogflow.getContactAliases()
        : undefined,
    store: stateStore,
    bridgeUrl: config.bridgeUrl,
    bridgeToken: config.bridgeToken,
    ownerSlackUserId: config.ownerSlackUserId,
    mediaStore,
    publicBaseUrl: config.publicBaseUrl,
    pictureResolver: (person) => pictureService.findPicture(person),
    slackPictureResolver: (name, options) =>
      slackPictureService.findPicture(name, options),
    logger: console,
  });
  const pc = createPcService({
    bridgeUrl: config.bridgeUrl,
    bridgeToken: config.bridgeToken,
    ownerSlackUserId: config.ownerSlackUserId,
    ownerSlackChannelId:
      process.env.OWNER_SLACK_DM_CHANNEL_ID?.trim() || 'D0B2JMUH43B',
    logger: console,
  });
  const maps = createMapsService({
    apiKey:
      process.env.GOOGLE_MAPS_API_KEY?.trim() ||
      process.env.MAPS_API_KEY?.trim(),
  });
  const translator = createTranslateService();
  const webBrowser = createWebBrowser();
  const linkSummaries = createLinkSummaries({ browser: webBrowser });
  const reminderService = createReminderService({
    store: stateStore,
    send: (reminder) =>
      postSlackMessage({
        token: config.slackBotToken,
        channel: reminder.target || config.ownerSlackUserId,
        text: formatReminderText(reminder),
      }),
    logger: console,
  });
  const dailyBriefing = createDailyBriefing({
    google,
    store: stateStore,
    logger: console,
  });
  const dailyBriefingScheduler = createDailyBriefingScheduler({
    build: () => dailyBriefing.build(),
    send: (text) =>
      postSlackMessage({
        token: config.slackBotToken,
        channel: config.ownerSlackUserId,
        text,
      }),
    record: (event) => eventLogger.logEvent?.(event),
    store: stateStore,
    logger: console,
  });

  // One station list memory for the whole bot, shared by Slack, phone, voice,
  // and the iheart_station tool, so "play one" picks from the last list.
  const stationListStore = createStationListStore();

  let ai;
  if (config.geminiApiKey) {
    const toolbox = createToolbox({
      todoStore: createTodoStore(),
      stationListStore,
      google,
      contactAliases:
        typeof dialogflow.getContactAliases === 'function'
          ? () => dialogflow.getContactAliases()
          : undefined,
      maps,
      translator,
      reminderService,
      linkSummaries,
      stateStore,
      messaging,
      ownerSlackUserId: config.ownerSlackUserId,
      browser: webBrowser,
      lookup: createGroundedSearch({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
      }),
      eventLogger,
    });
    ai = createGeminiService({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      toolbox,
    });
  } else {
    console.warn(
      'Warning: GEMINI_API_KEY is not set. The bot will reply only with Dialogflow answers and the Dialogflow fallback.',
    );
  }

  let backupAi;
  let transcribe;
  if (config.groqApiKey) {
    backupAi = createGroqService({
      apiKey: config.groqApiKey,
      model: config.groqModel,
    });
    transcribe = createTranscriptionService({
      apiKey: config.groqApiKey,
    });
  } else {
    console.warn(
      'Warning: GROQ_API_KEY is not set. Plain fallback answers use Gemini only, and voice clips cannot be transcribed.',
    );
  }

  // Short AI check for unclear project wording (YES or NO, capped wait).
  const projectClassifier = createProjectRequestClassifier({ ai, backupAi });

  const app = createApp({
    signingSecret: config.slackSigningSecret,
    dialogflow,
    ai,
    backupAi,
    eventLogger,
    google,
    messaging,
    pc,
    pictureService,
    mediaStore,
    publicBaseUrl: config.publicBaseUrl,
    googleAuth: {
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
      refreshToken: config.googleRefreshToken,
      redirectUri: config.googleRedirectUri,
    },
    toolsCheckDeps: {
      google,
      slackToken: config.slackBotToken,
      countEvents: () =>
        runBigQueryQuery({
          query: [
            'SELECT COUNT(*) AS n FROM',
            `\`${config.bigQueryProjectId || DEFAULT_BQ_PROJECT}.${config.bigQueryDataset || DEFAULT_BQ_DATASET}.${DEFAULT_BQ_TABLE}\``,
            'WHERE ts >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)',
          ].join(' '),
          projectId: config.bigQueryProjectId || DEFAULT_BQ_PROJECT,
          credentials: config.credentials,
        }),
    },
    postMessage: (message) =>
      postSlackMessage({
        token: config.slackBotToken,
        ...message,
      }),
    speech,
    uploadFile: (file) =>
      uploadSlackFile({
        token: config.slackBotToken,
        ...file,
      }),
    transcribe,
    downloadFile: (file) =>
      downloadSlackFile({
        token: config.slackBotToken,
        url: file?.url_private,
      }),
    dialogflowWebhookToken: config.dialogflowWebhookToken,
    voiceToken: resolvedVoiceToken,
    talkLive: {
      baseUrl: config.publicBaseUrl,
      ownerSlackUserId: config.ownerSlackUserId,
    },
    webhookOptions: { warmOnStart: true },
    slackHistory,
    systemCheck: runSystemCheckNow,
    linkSummaries,
    stationLists: stationListStore,
    projectClassifier,
  });
  systemCheckScheduler.start();
  reminderService.start();
  dailyBriefingScheduler.start();

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(
      `Slack-Dialogflow bot listening on http://0.0.0.0:${config.port}`,
    );
    console.log(
      `Slack Events URL: https://<your-public-host>/slack/events`,
    );
    console.log(
      ai
        ? `Slack answers use Gemini model first: ${ai.model}`
        : 'Gemini is off. Set GEMINI_API_KEY to turn it on.',
    );
    console.log(
      backupAi
        ? `Groq backup model: ${backupAi.model}`
        : 'Groq backup is off. Set GROQ_API_KEY to turn it on.',
    );
    if (ai) {
      console.log(
        'Tools on: web lookup, web pages (in memory), iHeartRadio links, to-do list (in memory), Minneapolis time.',
      );
    }
    console.log(
      'Voice clips use the Dialogflow agent voice (Settings, Speech) first, then Gemini TTS or Google Translate.',
    );
    console.log(
      transcribe
        ? `Voice clip transcription on: Groq Whisper (${transcribe.model}).`
        : 'Voice clip transcription off. Set GROQ_API_KEY to turn it on.',
    );
    console.log(
      google.configured
        ? 'Google tools on: Gmail, Calendar, Drive, Sheets.'
        : `Google tools are off. Open ${GOOGLE_OAUTH_START_URL} once to connect.`,
    );
    console.log(
      config.dialogflowWebhookToken
        ? 'Phone webhook on: POST /dialogflow-webhook (token required).'
        : 'Phone webhook off. Set DIALOGFLOW_WEBHOOK_TOKEN to turn on /dialogflow-webhook.',
    );
    console.log(
      messaging.configured
        ? `Text/Messenger sends on via PC bridge: ${config.bridgeUrl}`
        : 'Text/Messenger sends off. Set BRIDGE_URL and BRIDGE_TOKEN, and start the bridge on Mike\'s PC.',
    );
    console.log(
      pc.configured
        ? `PC actions on for Mike's Slack DM via PC bridge: ${config.bridgeUrl}`
        : 'PC actions off. Set BRIDGE_URL and BRIDGE_TOKEN, and start the bridge on Mike\'s PC.',
    );
    console.log(
      eventLogger.enabled
        ? `Usage logging on: BigQuery ${config.bigQueryProjectId ?? 'slack-bot-518722'}.${config.bigQueryDataset ?? 'slack_bot_logs'}.bot_events.`
        : 'Usage logging off: set GOOGLE_SERVICE_ACCOUNT_JSON to turn it on.',
    );
  });

  const shutdown = () => {
    const force = setTimeout(() => process.exit(0), 5000);
    force.unref?.();
    systemCheckScheduler.stop();
    reminderService.stop();
    dailyBriefingScheduler.stop();
    Promise.resolve(eventLogger.stop?.())
      .catch(() => {})
      .finally(() => server.close(() => process.exit(0)));
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

try {
  main();
} catch (error) {
  console.error(`Startup failed: ${error.message}`);
  process.exit(1);
}
