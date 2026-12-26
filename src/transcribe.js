export const GROQ_TRANSCRIPTION_URL =
  'https://api.groq.com/openai/v1/audio/transcriptions';
export const DEFAULT_TRANSCRIPTION_MODEL = 'whisper-large-v3-turbo';
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

export const AUDIO_FAILURE_REPLY =
  'I could not hear that audio clip. Please type what you want to say.';

// Slack audio files and voice clips use these MIME types.
const AUDIO_EXTENSIONS = new Map([
  ['audio/mp4', 'audio.mp4'],
  ['audio/m4a', 'audio.m4a'],
  ['audio/x-m4a', 'audio.m4a'],
  ['audio/webm', 'audio.webm'],
  ['audio/ogg', 'audio.ogg'],
  ['audio/mpeg', 'audio.mp3'],
  ['audio/mp3', 'audio.mp3'],
  ['audio/wav', 'audio.wav'],
  ['audio/x-wav', 'audio.wav'],
  ['audio/wave', 'audio.wav'],
]);

function mimeTypeOf(file) {
  const raw = file?.mimetype ?? file?.mime_type ?? '';
  return String(raw).split(';')[0].trim().toLowerCase();
}

/** True for a Slack audio file or voice clip the bot can transcribe. */
export function isSupportedAudioFile(file) {
  if (!file || typeof file !== 'object') {
    return false;
  }
  const mime = mimeTypeOf(file);
  if (AUDIO_EXTENSIONS.has(mime)) {
    return true;
  }
  // A Slack voice clip may come with a generic MIME type but mode "voice".
  return file.mode === 'voice' && (!mime || mime === 'application/octet-stream');
}

/** True for any file that looks like audio, even with an unsupported type. */
export function isAudioLikeFile(file) {
  if (!file || typeof file !== 'object') {
    return false;
  }
  const mime = mimeTypeOf(file);
  return mime.startsWith('audio/') || file.mode === 'voice';
}

export function audioFilename(file) {
  const mime = mimeTypeOf(file);
  const fromExtension = AUDIO_EXTENSIONS.get(mime);
  const rawName = typeof file?.name === 'string' ? file.name.trim() : '';
  const safeName = rawName.replace(/[^\w.-]+/g, '_').slice(0, 80);
  return safeName || fromExtension || 'audio.webm';
}

export function audioMimeType(file) {
  const mime = mimeTypeOf(file);
  if (mime) {
    return mime;
  }
  return 'application/octet-stream';
}

/**
 * Small Groq Whisper client. It sends the clip as multipart form data with the
 * key in a header, so the key stays out of URLs and logs.
 */
export function createTranscriptionService({
  apiKey,
  model = DEFAULT_TRANSCRIPTION_MODEL,
  fetchImpl = fetch,
  timeoutMs = 30000,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('A Groq API key is required for transcription.');
  }
  const modelName =
    (typeof model === 'string' ? model.trim() : '') ||
    DEFAULT_TRANSCRIPTION_MODEL;

  return {
    model: modelName,

    async transcribe({
      audio,
      mimeType = 'application/octet-stream',
      filename = 'audio.webm',
      timeoutMs: timeoutOverride,
    } = {}) {
      const bytes = Buffer.isBuffer(audio) ? audio : Buffer.from(audio ?? []);
      if (bytes.length === 0) {
        throw new Error('Audio data must not be empty.');
      }
      if (bytes.length > MAX_AUDIO_BYTES) {
        throw new Error('Audio file is too large.');
      }
      const requestTimeoutMs =
        Number.isFinite(timeoutOverride) && timeoutOverride > 0
          ? timeoutOverride
          : timeoutMs;

      const form = new FormData();
      form.append(
        'file',
        new Blob([bytes], { type: mimeType || 'application/octet-stream' }),
        filename || 'audio.webm',
      );
      form.append('model', modelName);
      form.append('response_format', 'json');

      const response = await fetchImpl(GROQ_TRANSCRIPTION_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
        },
        body: form,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Groq transcription returned HTTP ${response.status}.`);
      }

      const data = await response.json().catch(() => null);
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!text) {
        throw new Error('Groq transcription returned no text.');
      }
      return text;
    },
  };
}
