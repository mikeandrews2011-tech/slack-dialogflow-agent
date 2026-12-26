const TRANSLATE_URL = 'https://translate.googleapis.com/translate_a/single';

export const LANGUAGES = new Map([
  ['spanish', { code: 'es', name: 'Spanish' }],
  ['es', { code: 'es', name: 'Spanish' }],
  ['español', { code: 'es', name: 'Spanish' }],
  ['espanol', { code: 'es', name: 'Spanish' }],
  ['french', { code: 'fr', name: 'French' }],
  ['fr', { code: 'fr', name: 'French' }],
  ['français', { code: 'fr', name: 'French' }],
  ['francais', { code: 'fr', name: 'French' }],
  ['german', { code: 'de', name: 'German' }],
  ['de', { code: 'de', name: 'German' }],
  ['deutsch', { code: 'de', name: 'German' }],
  ['italian', { code: 'it', name: 'Italian' }],
  ['it', { code: 'it', name: 'Italian' }],
  ['portuguese', { code: 'pt', name: 'Portuguese' }],
  ['pt', { code: 'pt', name: 'Portuguese' }],
  ['brazilian portuguese', { code: 'pt', name: 'Portuguese' }],
  ['japanese', { code: 'ja', name: 'Japanese' }],
  ['ja', { code: 'ja', name: 'Japanese' }],
  ['korean', { code: 'ko', name: 'Korean' }],
  ['ko', { code: 'ko', name: 'Korean' }],
  ['chinese', { code: 'zh-CN', name: 'Chinese' }],
  ['chinese simplified', { code: 'zh-CN', name: 'Chinese (Simplified)' }],
  ['mandarin', { code: 'zh-CN', name: 'Chinese' }],
  ['zh', { code: 'zh-CN', name: 'Chinese' }],
  ['chinese traditional', { code: 'zh-TW', name: 'Chinese (Traditional)' }],
  ['arabic', { code: 'ar', name: 'Arabic' }],
  ['ar', { code: 'ar', name: 'Arabic' }],
  ['hindi', { code: 'hi', name: 'Hindi' }],
  ['hi', { code: 'hi', name: 'Hindi' }],
  ['russian', { code: 'ru', name: 'Russian' }],
  ['ru', { code: 'ru', name: 'Russian' }],
  ['dutch', { code: 'nl', name: 'Dutch' }],
  ['nl', { code: 'nl', name: 'Dutch' }],
  ['polish', { code: 'pl', name: 'Polish' }],
  ['pl', { code: 'pl', name: 'Polish' }],
  ['swedish', { code: 'sv', name: 'Swedish' }],
  ['sv', { code: 'sv', name: 'Swedish' }],
  ['norwegian', { code: 'no', name: 'Norwegian' }],
  ['no', { code: 'no', name: 'Norwegian' }],
  ['danish', { code: 'da', name: 'Danish' }],
  ['da', { code: 'da', name: 'Danish' }],
  ['turkish', { code: 'tr', name: 'Turkish' }],
  ['tr', { code: 'tr', name: 'Turkish' }],
  ['vietnamese', { code: 'vi', name: 'Vietnamese' }],
  ['vi', { code: 'vi', name: 'Vietnamese' }],
  ['thai', { code: 'th', name: 'Thai' }],
  ['th', { code: 'th', name: 'Thai' }],
  ['ukrainian', { code: 'uk', name: 'Ukrainian' }],
  ['uk', { code: 'uk', name: 'Ukrainian' }],
  ['greek', { code: 'el', name: 'Greek' }],
  ['el', { code: 'el', name: 'Greek' }],
  ['hebrew', { code: 'he', name: 'Hebrew' }],
  ['he', { code: 'he', name: 'Hebrew' }],
  ['swahili', { code: 'sw', name: 'Swahili' }],
  ['sw', { code: 'sw', name: 'Swahili' }],
  ['tagalog', { code: 'tl', name: 'Tagalog' }],
  ['filipino', { code: 'tl', name: 'Tagalog' }],
  ['tl', { code: 'tl', name: 'Tagalog' }],
]);

export function resolveLanguage(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) {
    return null;
  }
  const direct = LANGUAGES.get(raw);
  if (direct) {
    return direct;
  }
  for (const [key, value] of LANGUAGES) {
    if (raw.includes(key)) {
      return value;
    }
  }
  return null;
}

function userError(message, userMessage) {
  const error = new Error(message);
  error.userMessage = userMessage;
  return error;
}

export function createTranslateService({
  fetchImpl = fetch,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  async function translate({ text, target, source = 'auto' } = {}) {
    const clean = String(text ?? '').trim().slice(0, 2000);
    if (!clean) {
      throw userError('No text to translate.', 'Tell me what text to translate.');
    }
    const language = resolveLanguage(target);
    if (!language) {
      throw userError(
        `Unsupported language: ${target}`,
        'I can translate to Spanish, French, German, Italian, Portuguese, Japanese, Korean, Chinese, Arabic, Hindi, Russian, and more.',
      );
    }
    const url = new URL(TRANSLATE_URL);
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('sl', source || 'auto');
    url.searchParams.set('tl', language.code);
    url.searchParams.set('dt', 't');
    url.searchParams.set('q', clean);

    let response;
    try {
      response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; CASE11SlackBot/1.0)',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw userError(
        `Translate network error: ${error?.message ?? error}`,
        'Translation failed right now. Please try again.',
      );
    }
    if (!response.ok) {
      throw userError(
        `Translate returned HTTP ${response.status}.`,
        'Translation failed right now. Please try again.',
      );
    }
    const data = await response.json().catch(() => null);
    const translated = Array.isArray(data?.[0])
      ? data[0]
          .map((part) => (Array.isArray(part) ? String(part[0] ?? '') : ''))
          .join('')
          .trim()
      : '';
    if (!translated) {
      throw userError('Translate returned no text.', 'Translation failed right now. Please try again.');
    }
    return {
      text: translated,
      language: language.name,
      code: language.code,
      sourceText: clean,
    };
  }

  return { translate };
}

export function formatTranslationReply({ sourceText, text, language }) {
  if (sourceText) {
    return `In ${language}, "${sourceText}" is "${text}".`;
  }
  return `In ${language}: "${text}".`;
}
