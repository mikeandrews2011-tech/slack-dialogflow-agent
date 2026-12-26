import { SessionsClient } from '@google-cloud/dialogflow';

const NO_REPLY_TEXT = "I don't have a reply for that yet.";
const FALLBACK_INTENT_NAME = 'Default Fallback Intent';
const FALLBACK_CONFIDENCE = 0.5;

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

  const fallbackIntent =
    intent?.isFallback === true ||
    intentName.toLowerCase() === FALLBACK_INTENT_NAME.toLowerCase();
  const lowConfidence =
    confidence !== undefined && confidence < FALLBACK_CONFIDENCE;
  const hasIntent = Boolean(intentName) || confidence !== undefined;

  return {
    reply: getReplyText(queryResult),
    intentName,
    confidence,
    isFallback: fallbackIntent || lowConfidence || !hasIntent,
  };
}

/**
 * Create a small wrapper around the Dialogflow ES Sessions API.
 * The agent is selected by its Google Cloud project ID.
 */
export function createDialogflowService({
  projectId,
  languageCode = 'en',
  keyFilename,
  credentials,
  client,
}) {
  if (!projectId) {
    throw new Error('A Dialogflow project ID is required.');
  }

  const sessionClient =
    client ??
    new SessionsClient({
      ...(keyFilename ? { keyFilename } : {}),
      ...(credentials ? { credentials } : {}),
    });

  return {
    async detectIntentDetailed({ sessionId, text }) {
      if (!sessionId) {
        throw new Error('A session ID is required.');
      }

      const message = typeof text === 'string' ? text.trim() : '';
      if (!message) {
        throw new Error('Message text must not be empty.');
      }

      const session = sessionClient.projectAgentSessionPath(projectId, sessionId);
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
  };
}
