import { randomUUID } from 'node:crypto';

import { EntityTypesClient, SessionsClient } from '@google-cloud/dialogflow';

const NO_REPLY_TEXT = "I don't have a reply for that yet.";
const FALLBACK_INTENT_NAME = 'Default Fallback Intent';
const FALLBACK_CONFIDENCE = 0.5;
// Slack and voice use a set answer only when the match is this strong.
export const DIALOGFLOW_SET_ANSWER_MIN_CONFIDENCE = 0.9;
// The live agent's Default Fallback Intent text. Treat the same text as a
// fallback even when Dialogflow labels the intent differently.
const FALLBACK_TEXTS = new Set([
  'sorry, i could not answer that right now. please try again.',
]);

function normalizeReplyText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// Dialogflow ES intent that reads text back through the agent's Settings voice.
export const SPEAK_INTENT_NAME = 'Speak Text For Voice';
export const SPEAK_TEXT_PREFIX = 'speak this text';
export const VOICE_SYNTH_TIMEOUT_MS = 6000;
export const AGENT_VOICE_MIME = 'audio/mpeg';
// OutputAudioEncoding.OUTPUT_AUDIO_ENCODING_MP3 in the Dialogflow ES protos.
const OUTPUT_AUDIO_MP3 = 2;
const OUTPUT_AUDIO_SAMPLE_RATE = 24000;

/** Remove the leading "speak this text" trigger and any colon or spaces. */
export function stripSpeakPrefix(text) {
  const raw = String(text ?? '').trim();
  const match = raw.match(/^speak\s+this\s+text\s*[:-]?\s*/i);
  return match ? raw.slice(match[0].length).trim() : raw;
}

function getReplyText(queryResult) {
  const fulfillmentText = queryResult?.fulfillmentText?.trim();
  if (fulfillmentText) {
    return fulfillmentText;
  }

  const parts = (queryResult?.fulfillmentMessages ?? [])
    .flatMap((message) => message?.text?.text ?? [])
    .map((part) => part.trim())
    .filter(Boolean);

  return parts.length > 0 ? parts.join('\n') : NO_REPLY_TEXT;
}

export function summarizeQueryResult(queryResult) {
  const intent = queryResult?.intent;
  const intentName =
    typeof intent?.displayName === 'string' ? intent.displayName.trim() : '';
  const confidence =
    typeof queryResult?.intentDetectionConfidence === 'number'
      ? queryResult.intentDetectionConfidence
      : undefined;

  const reply = getReplyText(queryResult);
  const fallbackIntent =
    intent?.isFallback === true ||
    intentName.toLowerCase() === FALLBACK_INTENT_NAME.toLowerCase();
  const fallbackText = FALLBACK_TEXTS.has(normalizeReplyText(reply));
  const lowConfidence =
    confidence !== undefined && confidence < FALLBACK_CONFIDENCE;
  const hasIntent = Boolean(intentName) || confidence !== undefined;

  return {
    reply,
    intentName,
    confidence,
    isFallback: fallbackIntent || fallbackText || lowConfidence || !hasIntent,
  };
}

/**
 * Create a small wrapper around the Dialogflow ES Sessions API.
 * The agent is selected by its Google Cloud project ID.
 */
export const CONTACT_ALIAS_CACHE_MS = 5 * 60 * 1000;
export const CONTACT_ALIAS_TIMEOUT_MS = 1500;

export function createDialogflowService({
  projectId,
  languageCode = 'en',
  keyFilename,
  credentials,
  client,
  entityClient,
  now = () => Date.now(),
}) {
  if (!projectId) {
    throw new Error('A Dialogflow project ID is required.');
  }

  const authOptions = {
    ...(keyFilename ? { keyFilename } : {}),
    ...(credentials ? { credentials } : {}),
  };
  const sessionClient = client ?? new SessionsClient(authOptions);
  let entityTypesClient = entityClient ?? null;
  let contactAliasCache = null;
  // Sessions this server asked Dialogflow about. Dialogflow may call our
  // fulfillment webhook during detectIntent with the same session; that is a
  // callback for our own request, not a phone caller.
  const localSessions = new Map();
  const LOCAL_SESSION_TTL_MS = 30000;

  function rememberLocalSession(sessionId) {
    const id = String(sessionId ?? '').trim();
    if (!id) {
      return;
    }
    const current = now();
    for (const [key, expiresAt] of localSessions) {
      if (expiresAt <= current) {
        localSessions.delete(key);
      }
    }
    localSessions.set(id, current + LOCAL_SESSION_TTL_MS);
  }

  async function getContactAliases({ timeoutMs = CONTACT_ALIAS_TIMEOUT_MS } = {}) {
    if (
      contactAliasCache &&
      now() < contactAliasCache.expiresAt
    ) {
      return contactAliasCache.aliases;
    }
    if (!entityTypesClient) {
      entityTypesClient = new EntityTypesClient(authOptions);
    }
    const load = (async () => {
      const [types] = await entityTypesClient.listEntityTypes({
        parent: `projects/${projectId}/agent`,
        pageSize: 100,
      });
      const type = (Array.isArray(types) ? types : []).find(
        (item) =>
          String(item?.displayName ?? '').trim().toLowerCase() === 'contact',
      );
      if (!type) {
        return [];
      }
      return (Array.isArray(type.entities) ? type.entities : [])
        .map((entity) => ({
          value: String(entity?.value ?? '').trim(),
          synonyms: (Array.isArray(entity?.synonyms) ? entity.synonyms : [])
            .map((item) => String(item ?? '').trim())
            .filter(Boolean),
        }))
        .filter((entity) => entity.value);
    })();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Contact alias lookup timed out.')),
        timeoutMs,
      );
    });
    try {
      const aliases = await Promise.race([load, timeout]);
      contactAliasCache = {
        aliases,
        expiresAt: now() + CONTACT_ALIAS_CACHE_MS,
      };
      return aliases;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getContactAliases,

    isLocalSession(session) {
      const id = String(session ?? '').trim().split('/').pop();
      if (!id) {
        return false;
      }
      const expiresAt = localSessions.get(id);
      if (!expiresAt) {
        return false;
      }
      if (expiresAt <= now()) {
        localSessions.delete(id);
        return false;
      }
      return true;
    },

    async detectIntentDetailed({ sessionId, text }) {
      if (!sessionId) {
        throw new Error('A session ID is required.');
      }

      const message = typeof text === 'string' ? text.trim() : '';
      if (!message) {
        throw new Error('Message text must not be empty.');
      }

      const session = sessionClient.projectAgentSessionPath(projectId, sessionId);
      rememberLocalSession(sessionId);
      const [response] = await sessionClient.detectIntent({
        session,
        queryInput: {
          text: {
            text: message,
            languageCode,
          },
        },
      });

      return summarizeQueryResult(response?.queryResult);
    },

    async detectIntent({ sessionId, text }) {
      const result = await this.detectIntentDetailed({ sessionId, text });
      return result.reply;
    },

    /**
     * Ask Dialogflow to read text with the voice picked in the agent Settings.
     * Returns { audio, mimeType, filename } or null on any failure. Nothing is
     * cached. The text is sent as "speak this text: <text>" so the
     * "Speak Text For Voice" intent echoes it back as fulfillmentText.
     */
    async synthesizeVoice(text, { timeoutMs = VOICE_SYNTH_TIMEOUT_MS } = {}) {
      const message = String(text ?? '').trim();
      if (!message) {
        return null;
      }
      const limit =
        Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : VOICE_SYNTH_TIMEOUT_MS;
      const session = sessionClient.projectAgentSessionPath(
        projectId,
        `voice-synth-${randomUUID()}`,
      );
      let timer;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Voice synthesis timed out.')),
            limit,
          );
        });
        const request = sessionClient.detectIntent({
          session,
          queryInput: {
            text: {
              text: `${SPEAK_TEXT_PREFIX}: ${message}`,
              languageCode,
            },
          },
          // No synthesizeSpeechConfig: the agent Settings voice is used.
          outputAudioConfig: {
            audioEncoding: OUTPUT_AUDIO_MP3,
            sampleRateHertz: OUTPUT_AUDIO_SAMPLE_RATE,
          },
        });
        const [response] = await Promise.race([request, timeout]);
        const audio = response?.outputAudio;
        if (!audio || audio.length === 0) {
          return null;
        }
        return {
          audio: Buffer.from(audio),
          mimeType: AGENT_VOICE_MIME,
          filename: 'reply.mp3',
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
