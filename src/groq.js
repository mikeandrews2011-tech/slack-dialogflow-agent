import { GEMINI_SYSTEM_PROMPT } from './gemini.js';

export const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
// Groq free-tier quota is per model. When one model returns HTTP 429, try the
// next model so a daily limit on one model does not stop plain answers.
export const DEFAULT_GROQ_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
];

const MAX_REPLY_CHARS = 3500;
const MAX_TOKENS = 300;

export const GROQ_SYSTEM_PROMPT = [
  GEMINI_SYSTEM_PROMPT,
  'Reply in plain text only.',
  'Do not use Markdown, bullet symbols, or code fences.',
  'Never show tokens, secrets, links, or long IDs.',
].join(' ');

// Questions that need a tool (Gmail, Calendar, Drive, Sheets, web lookup,
// web pages, iHeartRadio, to-do list, time, news) stay on the Gemini path.
const TOOL_PATTERNS = [
  /\b(?:gmail|e-?mails?|inbox|unread|mailbox|mail)\b/i,
  /\b(?:calendar|meetings?|appointments?|schedule)\b/i,
  /\b(?:google\s+drive|my\s+drive|drive|folders?|my\s+files?)\b/i,
  /\b(?:google\s+sheets?|spreadsheets?|sheets?)\b/i,
  /\b(?:search|google|look\s*up|lookup|internet|online|web|website|webpage|web\s+page|url|links?|https?|browse)\b/i,
  /^open\b/i,
  /\b(?:go\s+back|iheart(?:radio)?|radio|stations?|play|music|songs?|stream|fm)\b/i,
  /\b(?:to-?dos?|tasks?|list|remind(?:er)?s?)\b/i,
  /\b(?:how\s+long|how\s+far|directions?|distance|miles?|airport|maps?)\b/i,
  /\b(?:translate|translation|spanish|french|german|italian|japanese|korean|chinese|language)\b/i,
  /\b(?:youtube|video|transcript|channel)\b/i,
  /\b(?:contacts?|phone\s+number|call|text)\b/i,
  /\b(?:spending|expenses?|budget|note|document|doc|google\s+doc)\b/i,
  /\b(?:news|headlines?|weather|forecast|stocks?|scores?|latest|breaking|current)\b/i,
  /\b(?:time|date|today|tomorrow|tonight)\b/i,
];

/**
 * True when the question may need the Gemini toolbox. When unsure, return
 * true so the tool path keeps working.
 */
export function needsTools(text) {
  const value = String(text ?? '').trim();
  if (!value) {
    return true;
  }
  return TOOL_PATTERNS.some((pattern) => pattern.test(value));
}

function cleanGroqText(text) {
  return String(text ?? '')
    .replace(/```[a-z0-9-]*\n?/gi, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$)/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Small Groq chat completions client. It uses the OpenAI-compatible API with
 * the key in a header, so the key stays out of URLs and logs.
 */
export function createGroqService({
  apiKey,
  model = DEFAULT_GROQ_MODEL,
  fetchImpl = fetch,
  timeoutMs = 12000,
  logger = console,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('A Groq API key is required.');
  }
  const modelName =
    (typeof model === 'string' ? model.trim() : '') || DEFAULT_GROQ_MODEL;
  const modelCandidates = [
    modelName,
    ...DEFAULT_GROQ_MODELS.filter((name) => name !== modelName),
  ];
  // Start with the last model that worked so an exhausted model does not add a
  // failed request to every later call.
  let preferredIndex = 0;

  return {
    model: modelName,

    async generateReply({
      text,
      history = [],
      context = '',
      timeoutMs: timeoutOverride,
      isRetry = false,
    } = {}) {
      const message = typeof text === 'string' ? text.trim() : '';
      if (!message) {
        throw new Error('Message text must not be empty.');
      }
      const requestTimeoutMs =
        Number.isFinite(timeoutOverride) && timeoutOverride > 0
          ? timeoutOverride
          : timeoutMs;

      const contextBlock = typeof context === 'string' ? context.trim() : '';
      const messages = [
        {
          role: 'system',
          content: contextBlock
            ? `${GROQ_SYSTEM_PROMPT}\n\n${contextBlock}`
            : GROQ_SYSTEM_PROMPT,
        },
      ];
      for (const entry of Array.isArray(history) ? history : []) {
        if (
          (entry?.role === 'user' || entry?.role === 'model') &&
          typeof entry?.text === 'string' &&
          entry.text.trim()
        ) {
          messages.push({
            role: entry.role === 'model' ? 'assistant' : 'user',
            content: entry.text.trim(),
          });
        }
      }
      messages.push({ role: 'user', content: message });

      const deadline = Date.now() + requestTimeoutMs;
      const startOffset =
        (preferredIndex + (isRetry ? 1 : 0)) % modelCandidates.length;
      const order = modelCandidates.map(
        (_, offset) => (startOffset + offset) % modelCandidates.length,
      );
      const attempts = [];
      let lastStatus = null;
      let lastRejectedBody = '';

      for (const index of order) {
        const candidateModel = modelCandidates[index];
        const payload = {
          model: candidateModel,
          messages,
          max_tokens: MAX_TOKENS,
          temperature: 0.4,
        };

        for (let optionRetry = 0; optionRetry <= 1; optionRetry += 1) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            throw new Error('Groq API timed out.');
          }
          let response;
          try {
            response = await fetchImpl(GROQ_API_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(remainingMs),
            });
          } catch (error) {
            if (
              deadline - Date.now() <= 0 ||
              /timeout|abort/i.test(`${error?.name ?? ''} ${error?.message ?? ''}`)
            ) {
              throw new Error('Groq API timed out.');
            }
            throw error;
          }

          if (!response.ok) {
            const status = response.status;
            if (status === 429 || status === 404 || status === 503) {
              attempts.push(`${candidateModel}: ${status}`);
              lastStatus = status;
              break;
            }
            if (status === 400 || status === 422) {
              const raw = await response.text().catch(() => '');
              const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 400);
              logger?.error?.(
                `Groq API rejected request: HTTP ${status} ${detail || '(empty body)'}`,
              );
              attempts.push(`${candidateModel}: ${status}`);
              lastStatus = status;
              lastRejectedBody = detail;
              const modelRejected =
                /\bmodel\b/i.test(detail) &&
                /(?:not\s+found|does\s+not\s+exist|invalid|unsupported|decommission|unknown)/i.test(
                  detail,
                );
              if (
                optionRetry === 0 &&
                !modelRejected &&
                ('max_tokens' in payload || 'temperature' in payload)
              ) {
                if (/temperature/i.test(detail)) {
                  delete payload.temperature;
                }
                if (/max_tokens|max_completion_tokens/i.test(detail)) {
                  delete payload.max_tokens;
                }
                if ('max_tokens' in payload) {
                  delete payload.max_tokens;
                }
                if ('temperature' in payload) {
                  delete payload.temperature;
                }
                continue;
              }
              break;
            }
            throw new Error(`Groq API returned HTTP ${status}.`);
          }

          const data = await response.json().catch(() => null);
          const content = data?.choices?.[0]?.message?.content;
          const reply = cleanGroqText(typeof content === 'string' ? content : '');
          if (!reply) {
            throw new Error('Groq API returned no text.');
          }
          preferredIndex = index;
          return reply.length > MAX_REPLY_CHARS
            ? `${reply.slice(0, MAX_REPLY_CHARS - 1)}…`
            : reply;
        }
      }

      throw new Error(
        `Groq API returned HTTP ${lastStatus}${lastRejectedBody ? ` (body: ${lastRejectedBody})` : ''} (models: ${attempts.join(', ')}).`,
      );
    },
  };
}
