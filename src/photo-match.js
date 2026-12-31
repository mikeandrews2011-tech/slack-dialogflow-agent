import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MODELS,
} from './gemini.js';

const GEMINI_API_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models';

function replyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

/**
 * Compare one saved contact photo with a few Drive pictures. Returns the
 * matching candidate index (0-based), or -1 when no picture matches. If the
 * service is not configured or fails, enabled/failed make that plain so the
 * caller never guesses a face.
 */
export function createPhotoMatcher({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  timeoutMs = 9000,
  logger = console,
} = {}) {
  const key = String(apiKey ?? '').trim();
  const preferred = String(model ?? '').trim() || DEFAULT_GEMINI_MODEL;
  const models = [
    preferred,
    ...DEFAULT_GEMINI_MODELS.filter((name) => name !== preferred),
  ];
  const enabled = Boolean(key);

  async function matchBatch(contactPhoto, candidates) {
    const parts = [
      {
        text:
          `Image 1 is the saved Google Contact photo. ` +
          `Pictures 1 to ${candidates.length} are image${
            candidates.length === 1 ? '' : 's'
          } 2 to ${candidates.length + 1} from Google Drive. ` +
          'Does one picture show the same person as image 1? ' +
          'Reply with the picture number only, from 1 to ' +
          `${candidates.length}, or NONE. Never guess.`,
      },
      {
        inlineData: {
          mimeType: contactPhoto.mimeType || 'image/jpeg',
          data: Buffer.from(contactPhoto.bytes).toString('base64'),
        },
      },
    ];
    for (const candidate of candidates) {
      parts.push({
        inlineData: {
          mimeType: candidate.mimeType || 'image/jpeg',
          data: Buffer.from(candidate.bytes).toString('base64'),
        },
      });
    }
    let lastError = null;
    for (const modelName of models) {
      try {
        const response = await fetchImpl(
          `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': key,
            },
            body: JSON.stringify({
              contents: [{ role: 'user', parts }],
              generationConfig: { temperature: 0, maxOutputTokens: 20 },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        if (!response.ok) {
          lastError = new Error(`Photo match returned HTTP ${response.status}.`);
          if ([404, 429, 503].includes(response.status)) {
            continue;
          }
          throw lastError;
        }
        const data = await response.json().catch(() => null);
        const answer = replyText(data);
        if (!answer) {
          lastError = new Error('Photo match returned no text.');
          continue;
        }
        if (/\bnone\b/i.test(answer)) {
          return { index: -1, raw: answer };
        }
        const number = answer.match(/(\d{1,2})/);
        const picked = number ? Number(number[1]) : 0;
        if (picked >= 1 && picked <= candidates.length) {
          return { index: picked - 1, raw: answer };
        }
        return { index: -1, raw: answer };
      } catch (error) {
        lastError = error;
        logger?.warn?.('Photo match failed: %s', error?.message ?? error);
      }
    }
    throw lastError ?? new Error('Photo match failed.');
  }

  return {
    enabled,
    model: preferred,
    async match({ contactPhoto, candidates = [], batchSize = 4 } = {}) {
      if (!enabled) {
        return { enabled: false, matchIndex: -1, checked: 0 };
      }
      if (!contactPhoto?.bytes?.length || candidates.length === 0) {
        return { enabled: true, matchIndex: -1, checked: 0 };
      }
      let checked = 0;
      for (let start = 0; start < candidates.length; start += batchSize) {
        const batch = candidates.slice(start, start + batchSize);
        const result = await matchBatch(contactPhoto, batch);
        checked += batch.length;
        if (result.index >= 0) {
          return {
            enabled: true,
            matchIndex: start + result.index,
            checked,
            raw: result.raw,
          };
        }
      }
      return { enabled: true, matchIndex: -1, checked };
    },
  };
}
