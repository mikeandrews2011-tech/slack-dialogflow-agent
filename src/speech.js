import { BROWSER_USER_AGENT } from './web.js';

export const SPEECH_MAX_CHARS = 600;
export const SPEECH_UNAVAILABLE_REPLY =
  'I cannot make a voice clip right now. Text to speech is not available.';
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_TTS_VOICE = 'Kore';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const TRANSLATE_TTS_URL = 'https://translate.google.com/translate_tts';
const TRANSLATE_CHUNK_CHARS = 170;
const SPEECH_TIMEOUT_MS = 25000;

export class SpeechError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpeechError';
    this.userMessage = SPEECH_UNAVAILABLE_REPLY;
  }
}

/**
 * Turn a Slack reply into short plain text that is safe to read out loud.
 * Links become their labels, raw URLs are dropped, and the text is capped at
 * about 600 characters at a word boundary.
 */
export function prepareSpeechText(text) {
  let value = String(text ?? '');
  value = value.replace(/<([a-z][a-z0-9+.-]*:\/\/[^|>\s]+)\|([^>]+)>/gi, '$2');
  value = value.replace(/<https?:\/\/[^>]+>/gi, ' ');
  value = value.replace(/<@[^>]+>/g, ' ');
  value = value.replace(/https?:\/\/\S+/gi, ' ');
  value = value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&(?:#39|apos);/gi, "'");
  value = value.replace(/[\s\u00a0]+/g, ' ').trim();
  if (value.length <= SPEECH_MAX_CHARS) {
    return value;
  }
  const cut = value.slice(0, SPEECH_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > SPEECH_MAX_CHARS * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Build the REST request for Gemini text to speech with the existing API key.
 */
export function buildGeminiTtsRequest({
  apiKey,
  model = DEFAULT_GEMINI_TTS_MODEL,
  text,
  voice = DEFAULT_TTS_VOICE,
}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new SpeechError('A Gemini API key is required for Gemini TTS.');
  }
  const modelName =
    String(model ?? '').trim().replace(/^models\//, '') || DEFAULT_GEMINI_TTS_MODEL;
  return {
    url: `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent`,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
    body: {
      contents: [{ role: 'user', parts: [{ text: String(text ?? '') }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: { voice: String(voice || DEFAULT_TTS_VOICE) },
        },
      },
    },
  };
}

function splitSpeechChunks(text, maxChars = TRANSLATE_CHUNK_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chunks = [];
  let rest = value;
  while (rest.length > maxChars) {
    let cut = rest.slice(0, maxChars);
    const sentenceEnd = Math.max(
      cut.lastIndexOf('. '),
      cut.lastIndexOf('! '),
      cut.lastIndexOf('? '),
    );
    const space = cut.lastIndexOf(' ');
    if (sentenceEnd > maxChars * 0.5) {
      cut = cut.slice(0, sentenceEnd + 1);
    } else if (space > 0) {
      cut = cut.slice(0, space);
    }
    const piece = cut.trim();
    if (piece) {
      chunks.push(piece);
      rest = rest.slice(cut.length).trim();
    } else {
      rest = rest.slice(maxChars).trim();
    }
  }
  if (rest) {
    chunks.push(rest);
  }
  return chunks;
}

/**
 * Build the no-key fallback requests for Google Translate's spoken audio
 * endpoint. The endpoint takes short text, so longer text is split into small
 * chunks and the MP3 parts are joined later.
 */
export function buildTranslateTtsRequests({ text, language = 'en' }) {
  const chunks = splitSpeechChunks(text);
  return chunks.map((chunk) => {
    const url = new URL(TRANSLATE_TTS_URL);
    url.searchParams.set('ie', 'UTF-8');
    url.searchParams.set('client', 'tw-ob');
    url.searchParams.set('tl', String(language || 'en'));
    url.searchParams.set('q', chunk);
    return {
      chunk,
      url: url.toString(),
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.5',
      },
    };
  });
}

/** Wrap raw 16-bit mono PCM in a WAV container. */
export function wrapPcmAsWav(pcm, sampleRate = 24000) {
  const data = Buffer.from(pcm ?? []);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function stripId3(buffer) {
  if (
    buffer.length >= 10 &&
    buffer.subarray(0, 3).toString('ascii') === 'ID3'
  ) {
    const size =
      ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    const start = 10 + size;
    if (start < buffer.length) {
      return buffer.subarray(start);
    }
  }
  return buffer;
}

function extractGeminiAudio(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    const inline = part?.inlineData ?? part?.inline_data;
    const encoded = inline?.data;
    if (typeof encoded !== 'string' || !encoded) {
      continue;
    }
    let audio;
    try {
      audio = Buffer.from(encoded, 'base64');
    } catch {
      continue;
    }
    if (audio.length === 0) {
      continue;
    }
    const mime = String(
      inline?.mimeType ?? inline?.mime_type ?? '',
    ).toLowerCase();
    if (
      audio.subarray(0, 4).toString('ascii') === 'RIFF' ||
      mime.includes('wav')
    ) {
      return { audio, mimeType: 'audio/wav', filename: 'reply.wav' };
    }
    if (mime.includes('mpeg') || mime.includes('mp3')) {
      return { audio, mimeType: 'audio/mpeg', filename: 'reply.mp3' };
    }
    if (mime.includes('l16') || mime.includes('pcm')) {
      return {
        audio: wrapPcmAsWav(audio, 24000),
        mimeType: 'audio/wav',
        filename: 'reply.wav',
      };
    }
  }
  return null;
}

/**
 * Make a short voice clip. It tries Gemini TTS with the existing API key
 * first. When Gemini TTS is not available (no key, model not allowed on the
 * project, quota error, or no audio), it falls back to Google Translate's free
 * spoken audio endpoint, which returns MP3 and needs no key.
 */
export function createSpeech({
  geminiApiKey,
  geminiTtsModel = DEFAULT_GEMINI_TTS_MODEL,
  voice = DEFAULT_TTS_VOICE,
  fetchImpl = fetch,
  timeoutMs = SPEECH_TIMEOUT_MS,
  logger = console,
} = {}) {
  const apiKey = typeof geminiApiKey === 'string' ? geminiApiKey.trim() : '';
  const modelName =
    String(geminiTtsModel ?? '').trim().replace(/^models\//, '') ||
    DEFAULT_GEMINI_TTS_MODEL;

  async function speakWithGemini(text) {
    if (!apiKey) {
      return null;
    }
    const request = buildGeminiTtsRequest({
      apiKey,
      model: modelName,
      text,
      voice,
    });
    let response;
    try {
      response = await fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      logger?.warn?.(
        'Gemini TTS request failed: %s',
        error?.message ?? error,
      );
      return null;
    }
    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch {
        // The body is not needed.
      }
      logger?.warn?.('Gemini TTS unavailable: HTTP %s', response.status);
      return null;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      logger?.warn?.('Gemini TTS returned invalid JSON.');
      return null;
    }
    const clip = extractGeminiAudio(data);
    if (!clip) {
      logger?.warn?.('Gemini TTS returned no audio.');
      return null;
    }
    return { ...clip, provider: 'gemini' };
  }

  async function speakWithTranslate(text) {
    const requests = buildTranslateTtsRequests({ text });
    const buffers = [];
    for (const request of requests) {
      const response = await fetchImpl(request.url, {
        method: 'GET',
        headers: request.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        try {
          await response.body?.cancel?.();
        } catch {
          // The body is not needed.
        }
        throw new SpeechError(`Translate TTS returned HTTP ${response.status}.`);
      }
      const contentType = String(
        response.headers.get('content-type') ?? '',
      ).toLowerCase();
      if (
        contentType &&
        !contentType.includes('audio') &&
        !contentType.includes('mpeg') &&
        !contentType.includes('octet-stream')
      ) {
        throw new SpeechError('Translate TTS did not return audio.');
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) {
        throw new SpeechError('Translate TTS returned no audio.');
      }
      buffers.push(stripId3(buffer));
    }
    if (buffers.length === 0) {
      throw new SpeechError('Translate TTS returned no audio.');
    }
    return {
      audio: Buffer.concat(buffers),
      mimeType: 'audio/mpeg',
      filename: 'reply.mp3',
      provider: 'translate',
    };
  }

  return {
    geminiTtsModel: apiKey ? modelName : null,

    async speak(text) {
      const spoken = prepareSpeechText(text);
      if (!spoken) {
        throw new SpeechError('There is no text to read.');
      }

      let geminiClip = null;
      try {
        geminiClip = await speakWithGemini(spoken);
      } catch (error) {
        logger?.warn?.('Gemini TTS failed: %s', error?.message ?? error);
      }
      if (geminiClip) {
        return geminiClip;
      }

      try {
        return await speakWithTranslate(spoken);
      } catch (error) {
        logger?.error?.('Text to speech failed: %s', error?.message ?? error);
        throw new SpeechError('Text to speech is not available.');
      }
    },
  };
}
