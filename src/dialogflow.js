import { SessionsClient } from '@google-cloud/dialogflow';

const NO_REPLY_TEXT = "I don't have a reply for that yet.";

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
    async detectIntent({ sessionId, text }) {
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

      return getReplyText(response?.queryResult);
    },
  };
}
