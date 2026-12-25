const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_REPLY_CHARS = 3500;

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

export const GEMINI_SYSTEM_PROMPT = [
  'You are a helpful assistant in the CASE11 Slack workspace.',
  'Answer in plain text with short, simple sentences.',
  'Do not use Markdown tables or long code blocks.',
  'Keep the answer under 120 words unless the user asks for more.',
  'If you do not know the answer, say so plainly.',
].join(' ');

function truncateReply(text) {
  if (text.length <= MAX_REPLY_CHARS) {
    return text;
  }

  return `${text.slice(0, MAX_REPLY_CHARS - 1)}…`;
}

function getReplyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

/**
 * Small Gemini REST client. It uses the built-in fetch and the API key header,
 * so the key stays out of URLs and logs.
 */
export function createGeminiService({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('A Gemini API key is required.');
  }

  const modelName =
    (typeof model === 'string' ? model.trim() : '').replace(/^models\//, '') ||
    DEFAULT_GEMINI_MODEL;

  return {
    model: modelName,

    async generateReply({ text, history = [] }) {
      const message = typeof text === 'string' ? text.trim() : '';
      if (!message) {
        throw new Error('Message text must not be empty.');
      }

      const previous = (Array.isArray(history) ? history : [])
        .filter(
          (entry) =>
            (entry?.role === 'user' || entry?.role === 'model') &&
            typeof entry?.text === 'string' &&
            entry.text.trim(),
        )
        .map((entry) => ({
          role: entry.role,
          parts: [{ text: entry.text.trim() }],
        }));

      const response = await fetchImpl(
        `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: GEMINI_SYSTEM_PROMPT }],
            },
            contents: [...previous, { role: 'user', parts: [{ text: message }] }],
            generationConfig: {
              temperature: 0.4,
              maxOutputTokens: 300,
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response.ok) {
        throw new Error(`Gemini API returned HTTP ${response.status}.`);
      }

      const data = await response.json().catch(() => null);
      const reply = getReplyText(data);
      if (!reply) {
        throw new Error('Gemini API returned no text.');
      }

      return truncateReply(reply);
    },
  };
}
