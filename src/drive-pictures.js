import {
  CONTACTS_FAILED_REPLY,
  CONTACTS_QUICK_TIMEOUT_MS,
  resolveContacts,
} from './contacts.js';
import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import { createStateStore } from './state-store.js';

export const PICTURE_CHOICE_TTL_MS = 10 * 60 * 1000;
export const MAX_SLACK_PICTURE_BYTES = 10 * 1024 * 1024;
const PLURAL_MAX_PICTURES = 3;
const PICTURE_CHOICE_PREFIX = 'pictureChoice:';
const MAX_COMPARE_IMAGES = 12;

const SLACK_PICTURE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
]);
const SLACK_PICTURE_EXTENSION = /\.(?:jpe?g|png|gif|webp)$/i;
const CREATE_PICTURE_RE = /\b(?:make|create|draw|generate|design|render)\b/i;
const PICTURE_REQUEST_PREFIX_RE =
  /\b(?:i\s+(?:want|need|would like)|can you\s+(?:send|get|show|find)|(?:send|show|get|give|find)(?:\s+me)?)\b/i;

const ORDINALS = new Map([
  ['first', 1],
  ['second', 2],
  ['third', 3],
  ['fourth', 4],
  ['fifth', 5],
  ['sixth', 6],
  ['seventh', 7],
  ['eighth', 8],
  ['ninth', 9],
  ['tenth', 10],
]);

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cleanName(value) {
  return cleanText(value)
    .replace(/^[\["']+|[\[\]"'?!.,;:]+$/g, '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .trim();
}

function isImageFile(file) {
  const mime = String(file?.mimeType ?? '').toLowerCase();
  return mime.startsWith('image/') || mime === 'application/vnd.google-apps.drawing';
}

function isSlackPictureFile(file) {
  const mime = String(file?.mimeType ?? '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  const name = cleanText(file?.name);
  if (mime === 'application/vnd.google-apps.drawing') {
    return false;
  }
  if (mime) {
    return SLACK_PICTURE_TYPES.has(mime);
  }
  return SLACK_PICTURE_EXTENSION.test(name);
}

function sniffImageMime(bytes) {
  const buffer = Buffer.from(bytes ?? []);
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return '';
}

function pictureFilename(file, mimeType) {
  const name = cleanText(file?.name) || 'picture';
  const originalExt = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  const typeExt =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/gif'
        ? 'gif'
        : mimeType === 'image/webp'
          ? 'webp'
          : originalExt === 'jpeg'
            ? 'jpeg'
            : 'jpg';
  const base = name.replace(/\.[^.]+$/, '') || 'picture';
  return `${base}.${typeExt}`;
}

function driveFileLink(file) {
  const direct = cleanText(file?.webViewLink) || cleanText(file?.link);
  if (direct) {
    return direct;
  }
  return file?.id ? `https://drive.google.com/file/d/${file.id}/view` : '';
}

function modifiedTimeValue(file) {
  const value = Date.parse(String(file?.modifiedTime ?? ''));
  return Number.isFinite(value) ? value : 0;
}

function formatPictureLine(file, index) {
  const name = cleanText(file?.name) || 'Picture';
  const link = file?.webViewLink
    ? ` — ${file.webViewLink}`
    : file?.id
      ? ` — id: ${file.id}`
      : '';
  return `${index + 1}. ${name}${link}`;
}

function pictureFromFile(file) {
  return {
    id: String(file?.id ?? ''),
    name: cleanText(file?.name) || 'Picture',
    link: driveFileLink(file),
    modifiedTime: String(file?.modifiedTime ?? ''),
    mimeType: String(file?.mimeType ?? ''),
    size: String(file?.size ?? ''),
    thumbnailLink: String(file?.thumbnailLink ?? ''),
  };
}

function listPicturesReply(images, limit = 5) {
  return images
    .slice(0, limit)
    .map((file, index) => formatPictureLine(file, index))
    .join('\n');
}

function askWhichPicture(name, folderName, images, reason = '') {
  const intro = reason ? `${reason} ` : '';
  const list = listPicturesReply(images);
  return `${intro}The folder "${folderName}" has ${images.length} picture${
    images.length === 1 ? '' : 's'
  }, newest first:\n${list}\n\nWhich picture should I pick for ${name}? Reply with the number or file name.`;
}

/**
 * Find a request for a picture of a person from Google Drive, such as
 * "i want a picture of hailey from my google drive" or
 * "i need a pic of hailey at aidens birthday". A plain request to make
 * a picture is not a Drive lookup and does not match.
 */
export function parseDrivePictureQuestion(text) {
  const raw = cleanText(text);
  if (!raw) {
    return { matched: false, name: '', plural: false };
  }
  const pictureWord =
    '(?:piture|pictur|picture|pictures|photo|photos|image|images|pic|pics)';
  const hasDrive = /\bdrive\b/i.test(raw);
  const hasPicture = new RegExp(`\\b${pictureWord}\\b`, 'i').test(raw);
  const createsPicture = CREATE_PICTURE_RE.test(raw);
  const eventRequest =
    !createsPicture && PICTURE_REQUEST_PREFIX_RE.test(raw);
  const standaloneRequest =
    !createsPicture &&
    new RegExp(
      `^\\s*(?:the\\s+|some\\s+|newest\\s+)?${pictureWord}s?\\s+of\\s+(?!(?:a|an|the|some|this|that)\\b).+$`,
      'i',
    ).test(raw);
  const plural = /\b(?:pictures|photos|images|pics)\b/i.test(raw);
  if (!hasPicture || (!hasDrive && !eventRequest && !standaloneRequest)) {
    return { matched: false, name: '', plural: false };
  }
  const patterns = [];
  if (hasDrive) {
    patterns.push(
      new RegExp(
        `\\b${pictureWord}\\s+of\\s+(.+?)\\s+(?:from|in|on)\\s+(?:my\\s+|the\\s+)?(?:google\\s+)?drive(?:\\s+folder)?\\b`,
        'i',
      ),
      new RegExp(
        `\\b(?:from|in|on)\\s+(?:my\\s+|the\\s+)?(?:google\\s+)?drive(?:\\s+folder)?\\s+(?:for\\s+)?(?:a\\s+)?${pictureWord}s?\\s+of\\s+(.+)$`,
        'i',
      ),
    );
  }
  if (eventRequest) {
    patterns.push(
      new RegExp(
        `\\b${pictureWord}s?\\s+of\\s+(.+?)\\s+(?:at|from)\\s+.+$`,
        'i',
      ),
    );
  }
  // Slack show/send/see picture requests, singular or plural, such as
  // "show me pictures of hailey", "pictures of shyler", "send me a photo of
  // hailey", and "i want to see hailey photos". Plain make/create requests
  // stay out. "find a picture ..." is not included so web lookups stay AI.
  if (!createsPicture) {
    const verb = '(?:show|send|get|give|see|view|find|need|want)';
    const actionVerb = '(?:show|send|get|give|see|view|find)';
    patterns.push(
      new RegExp(
        `\\b${verb}\\b(?:\\s+me)?(?:\\s+(?:a|an|some|the|newest))?\\s+${pictureWord}s?\\s+(?:of|for)\\s+(.+)$`,
        'i',
      ),
      new RegExp(
        `\\b${actionVerb}\\b(?:\\s+me)?\\s+(.+?)\\s+${pictureWord}s?\\b`,
        'i',
      ),
      new RegExp(
        `^\\s*(?:the\\s+|some\\s+|newest\\s+)?${pictureWord}s?\\s+of\\s+(.+)$`,
        'i',
      ),
    );
  }
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match) {
      continue;
    }
    const name = cleanName(match[1])
      .replace(/\s+(?:at|from)\s+.+$/i, '')
      .trim();
    if (
      !name ||
      name.length > 60 ||
      /^(?:me|us|myself|it|this|that|a|the|picture|photo|image)$/i.test(name) ||
      /\b(?:please|thanks)\b/i.test(name)
    ) {
      continue;
    }
    return { matched: true, name, plural };
  }
  return { matched: false, name: '', plural: false };
}

export function isDrivePictureRequest(text) {
  return parseDrivePictureQuestion(text).matched;
}

function pickPictureChoice(text, choices) {
  const raw = cleanText(text).toLowerCase().replace(/[.!?,;:]+$/g, '');
  if (!raw || !Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  let index = 0;
  const numeric = raw.match(
    /^(?:(?:number|option|the|picture)\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?$/,
  );
  if (numeric) {
    index = Number(numeric[1]);
  } else {
    const ordinal = raw.match(
      /^(?:the\s+|number\s+|option\s+|picture\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:\s+one)?$/,
    );
    index = ordinal ? ORDINALS.get(ordinal[1]) ?? 0 : 0;
  }
  if (index >= 1 && index <= choices.length) {
    return choices[index - 1];
  }
  const byName = choices.find((choice) => {
    const name = String(choice?.name ?? '').toLowerCase();
    return name && (name === raw || raw.includes(name) || name.includes(raw));
  });
  return byName ?? null;
}

async function withTimeout(task, ms) {
  if (!(Number.isFinite(ms) && ms > 0)) {
    return Promise.resolve(task);
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Request timed out.')), ms);
  });
  return Promise.race([Promise.resolve(task), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * Direct Drive picture lookup for a named contact folder. It lists every image
 * by mime type, newest first, then picks the matching picture from the saved
 * Google Contact photo. When no face match is confirmed, it sends the newest
 * picture in the folder, says which file it is, and offers other pictures.
 * Slack gets the real image file; the phone path gets text only.
 */
export function createDrivePictureService({
  google,
  contactAliases,
  photoMatcher,
  store = createStateStore(),
  now = () => Date.now(),
  logger = console,
  contactTimeoutMs = CONTACTS_QUICK_TIMEOUT_MS,
  maxCompareImages = MAX_COMPARE_IMAGES,
  ttlMs = PICTURE_CHOICE_TTL_MS,
} = {}) {
  function stateKey(conversationKey) {
    return `${PICTURE_CHOICE_PREFIX}${conversationKey}`;
  }

  function readState(conversationKey) {
    if (!conversationKey) {
      return null;
    }
    const state = store.get(stateKey(conversationKey), null);
    if (!state || typeof state !== 'object') {
      return null;
    }
    if (Number(state.expiresAt ?? 0) <= now()) {
      store.delete(stateKey(conversationKey));
      return null;
    }
    return state;
  }

  function writeState(conversationKey, state) {
    if (!conversationKey) {
      return;
    }
    store.set(stateKey(conversationKey), {
      ...state,
      updatedAt: now(),
      expiresAt: now() + ttlMs,
    });
  }

  function clearState(conversationKey) {
    if (conversationKey) {
      store.delete(stateKey(conversationKey));
    }
  }

  async function loadAliases() {
    if (typeof contactAliases !== 'function') {
      return [];
    }
    try {
      const aliases = await withTimeout(
        Promise.resolve().then(() => contactAliases()),
        1200,
      );
      return Array.isArray(aliases) ? aliases : [];
    } catch {
      return [];
    }
  }

  async function downloadCandidateImage(file, maxBytes = 4 * 1024 * 1024) {
    if (file?.thumbnailLink && typeof google?.fetchImage === 'function') {
      try {
        return await google.fetchImage(file.thumbnailLink, { maxBytes });
      } catch {
        // Fall through to the full file download.
      }
    }
    if (typeof google?.downloadDriveFile === 'function' && file?.id) {
      return google.downloadDriveFile({ fileId: file.id, maxBytes });
    }
    return null;
  }

  function imageError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  /**
   * Download one Drive picture into a Slack-previewable image. It skips files
   * that are not jpg/png/gif/webp and uses the Drive thumbnail when the full
   * file is too large for Slack. It never returns non-image bytes.
   */
  async function prepareImage(file) {
    if (!isSlackPictureFile(file)) {
      throw imageError('Not a Slack preview image type.', 'unsupported');
    }
    const declaredSize = Number(file?.size);
    const tooLarge =
      Number.isFinite(declaredSize) && declaredSize > MAX_SLACK_PICTURE_BYTES;
    let directError = null;
    if (!tooLarge) {
      if (typeof google?.downloadDriveFile !== 'function' || !file?.id) {
        directError = imageError(
          'Google Drive download is not ready.',
          'download_failed',
        );
      } else {
        try {
          const downloaded = await google.downloadDriveFile({
            fileId: file.id,
            maxBytes: MAX_SLACK_PICTURE_BYTES,
          });
          const bytes = downloaded?.bytes?.length
            ? Buffer.from(downloaded.bytes)
            : null;
          if (!bytes || bytes.length === 0) {
            directError = imageError(
              'The Drive picture was empty.',
              'download_failed',
            );
          } else if (bytes.length > MAX_SLACK_PICTURE_BYTES) {
            directError = imageError(
              'The picture is too large for Slack.',
              'too_large',
            );
          } else {
            const mimeType = sniffImageMime(bytes);
            if (mimeType) {
              return {
                bytes,
                contentType: mimeType,
                filename: pictureFilename(file, mimeType),
                usedThumbnail: false,
              };
            }
            directError = imageError(
              'The Drive file is not a jpg, png, gif, or webp picture.',
              'unsupported',
            );
          }
        } catch (error) {
          directError = /too large/i.test(String(error?.message ?? error))
            ? imageError('The picture is too large for Slack.', 'too_large')
            : imageError('Google Drive download failed.', 'download_failed');
          logger?.warn?.(
            'Drive picture download failed for %s: %s',
            file?.name ?? file?.id ?? 'picture',
            error?.message ?? error,
          );
        }
      }
    }

    if (file?.thumbnailLink && typeof google?.fetchImage === 'function') {
      try {
        const thumbnail = await google.fetchImage(file.thumbnailLink, {
          maxBytes: MAX_SLACK_PICTURE_BYTES,
        });
        const bytes = thumbnail?.bytes?.length
          ? Buffer.from(thumbnail.bytes)
          : null;
        if (bytes && bytes.length > 0 && bytes.length <= MAX_SLACK_PICTURE_BYTES) {
          const mimeType = sniffImageMime(bytes);
          if (mimeType) {
            return {
              bytes,
              contentType: mimeType,
              filename: pictureFilename(file, mimeType),
              usedThumbnail: true,
            };
          }
        }
      } catch (error) {
        logger?.warn?.(
          'Drive picture thumbnail failed for %s: %s',
          file?.name ?? file?.id ?? 'picture',
          error?.message ?? error,
        );
      }
    }

    if (tooLarge || directError?.code === 'too_large') {
      throw directError ?? imageError('The picture is too large for Slack.', 'too_large');
    }
    throw directError ?? imageError('Google Drive download failed.', 'download_failed');
  }

  function pictureAttachment(file, prepared) {
    const fileName = cleanText(file?.name) || prepared.filename;
    return {
      filename: prepared.filename,
      title: fileName,
      bytes: prepared.bytes,
      contentType: prepared.contentType,
      usedThumbnail: prepared.usedThumbnail === true,
      link: driveFileLink(file),
    };
  }

  function thumbnailNote(prepared) {
    return prepared.usedThumbnail
      ? ' The full picture is too large for Slack, so I sent the Drive thumbnail.'
      : '';
  }

  async function sendChosenPicture({ file, folderName, intro }) {
    let prepared;
    try {
      prepared = await prepareImage(file);
    } catch (error) {
      const fileName = cleanText(file?.name) || 'the picture';
      const link = driveFileLink(file);
      const reason =
        error?.code === 'too_large'
          ? `The picture "${fileName}" is too large for Slack and I could not get a smaller thumbnail.`
          : error?.code === 'unsupported'
            ? `The file "${fileName}" is not a jpg, png, gif, or webp picture, so Slack cannot show it as a picture.`
            : `I could not download "${fileName}" from Google Drive, so I could not post the picture in Slack.`;
      return {
        handled: true,
        reply: `${reason}${link ? ` Here is the file link: ${link}` : ''}`,
      };
    }
    const fileName = cleanText(file?.name) || prepared.filename;
    const reply =
      `${intro ? `${intro} ` : ''}${fileName}.` +
      thumbnailNote(prepared) +
      ' Reply with a number or file name if you want a different picture.';
    return {
      handled: true,
      reply,
      image: pictureAttachment(file, prepared),
    };
  }

  function saveChoices(conversationKey, name, folderName, images) {
    writeState(conversationKey, {
      name,
      folderName,
      choices: images.slice(0, 10).map(pictureFromFile),
    });
  }

  async function sendNewestPicture({
    conversationKey,
    name,
    folderName,
    images,
    reason = '',
  }) {
    saveChoices(conversationKey, name, folderName, images);
    const candidates = images.filter(isSlackPictureFile);
    const newest = images[0];
    if (candidates.length === 0) {
      const link = driveFileLink(newest);
      return {
        handled: true,
        reply:
          `The folder "${folderName}" has image files, but none are jpg, png, gif, or webp, so Slack cannot show them as pictures.` +
          (link ? ` Here is the newest file link: ${link}` : ''),
      };
    }
    let lastError = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const file = candidates[index];
      try {
        const prepared = await prepareImage(file);
        const fileName = cleanText(file?.name) || prepared.filename;
        const label = file === images[0] ? 'the newest picture' : 'a picture';
        const intro = reason ? `${reason} ` : '';
        const reply =
          `${intro}Here is ${label} in the "${folderName}" folder: ${fileName}.` +
          thumbnailNote(prepared) +
          ' Reply with a number or file name if you want a different picture.';
        return {
          handled: true,
          reply,
          image: pictureAttachment(file, prepared),
        };
      } catch (error) {
        lastError = error;
        logger?.warn?.(
          'Drive picture could not be prepared for %s: %s',
          file?.name ?? file?.id ?? 'picture',
          error?.message ?? error,
        );
      }
    }
    const fileName = cleanText(candidates[0]?.name) || 'the picture';
    const link = driveFileLink(candidates[0]);
    const reasonText =
      lastError?.code === 'too_large'
        ? `The pictures in the "${folderName}" folder are too large for Slack and have no usable thumbnail, so I could not post one.`
        : lastError?.code === 'unsupported'
          ? `The folder "${folderName}" has no jpg, png, gif, or webp pictures that Slack can show.`
          : `I could not download "${fileName}" from Google Drive, so I could not post it in Slack.`;
    return {
      handled: true,
      reply:
        reasonText +
        (link
          ? ` Here is the newest file link: ${link}`
          : ` Newest file: ${fileName}.`),
    };
  }

  async function sendNewestPictures({
    conversationKey,
    name,
    folderName,
    images,
  }) {
    saveChoices(conversationKey, name, folderName, images);
    const candidates = images.filter(isSlackPictureFile);
    if (candidates.length === 0) {
      const newest = images[0];
      const link = driveFileLink(newest);
      return {
        handled: true,
        reply:
          `The folder "${folderName}" has image files, but none are jpg, png, gif, or webp, so Slack cannot show them as pictures.` +
          (link ? ` Here is the newest file link: ${link}` : ''),
      };
    }
    const attachments = [];
    const sent = [];
    const failures = [];
    let lastError = null;
    for (const file of candidates) {
      if (attachments.length >= PLURAL_MAX_PICTURES) {
        break;
      }
      try {
        const prepared = await prepareImage(file);
        attachments.push(pictureAttachment(file, prepared));
        sent.push({ file, prepared });
      } catch (error) {
        lastError = error;
        failures.push({ file, error });
        logger?.warn?.(
          'Drive picture could not be prepared for %s: %s',
          file?.name ?? file?.id ?? 'picture',
          error?.message ?? error,
        );
      }
    }
    if (attachments.length === 0) {
      const newest = candidates[0];
      const fileName = cleanText(newest?.name) || 'the picture';
      const link = driveFileLink(newest);
      const reasonText =
        lastError?.code === 'too_large'
          ? `The newest pictures in the "${folderName}" folder are too large for Slack and have no usable thumbnail, so I could not post them.`
          : lastError?.code === 'unsupported'
            ? `The folder "${folderName}" has no jpg, png, gif, or webp pictures that Slack can show.`
            : `I could not download "${fileName}" from Google Drive, so I could not post it in Slack.`;
      return {
        handled: true,
        reply:
          reasonText +
          (link
            ? ` Here is the newest file link: ${link}`
            : ` Newest file: ${fileName}.`),
      };
    }
    const fileNames = sent.map(
      ({ file, prepared }) => cleanText(file?.name) || prepared.filename,
    );
    const moreCount = images.length - sent.length;
    const moreNote = moreCount > 0 ? ' More are in the folder.' : '';
    const thumbnailNoteText = sent.some(
      ({ prepared }) => prepared.usedThumbnail,
    )
      ? ' Some pictures are too large for Slack, so I sent the Drive thumbnails.'
      : '';
    const intro =
      fileNames.length === 1
        ? `Here is the newest picture in the "${folderName}" folder: ${fileNames[0]}.`
        : `Here are the newest pictures in the "${folderName}" folder: ${fileNames.join(', ')}.`;
    let failureNote = '';
    if (failures.length > 0) {
      const failed = failures.map(({ file }) => {
        const failedName = cleanText(file?.name) || 'a picture';
        const failedLink = driveFileLink(file);
        return failedLink ? `${failedName} (${failedLink})` : failedName;
      });
      failureNote = ` I could not download ${failed.join(', ')}.`;
    }
    return {
      handled: true,
      reply: `${intro}${moreNote}${thumbnailNoteText}${failureNote}`,
      images: attachments,
    };
  }

  async function chooseWithPhoto({
    conversationKey,
    contact,
    name,
    folderName,
    images,
  }) {
    const photoUrl = String(contact?.photoUrl ?? '').trim();
    if (!photoUrl) {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: `${name} has no photo saved in Google Contacts, so I cannot compare faces and will not guess.`,
      });
    }
    if (!photoMatcher?.enabled || typeof photoMatcher.match !== 'function') {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason:
          'Photo matching is not set up right now, so I cannot compare faces and will not guess.',
      });
    }
    let contactPhoto;
    try {
      if (typeof google?.fetchImage !== 'function') {
        throw new Error('Image fetch is not ready.');
      }
      contactPhoto = await google.fetchImage(photoUrl);
    } catch (error) {
      logger?.warn?.(
        'Contact photo fetch failed: %s',
        error?.message ?? error,
      );
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: `I could not load the saved Google Contact photo for ${name}, so I cannot compare faces and will not guess.`,
      });
    }

    const candidates = [];
    for (const file of images.slice(0, maxCompareImages)) {
      try {
        const image = await downloadCandidateImage(file);
        if (image?.bytes?.length) {
          candidates.push({ file, image });
        }
      } catch (error) {
        logger?.warn?.(
          'Drive picture download failed for %s: %s',
          file?.name ?? file?.id ?? 'picture',
          error?.message ?? error,
        );
      }
    }
    if (candidates.length === 0) {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason:
          'I could not read the pictures in that folder, so I cannot compare faces and will not guess.',
      });
    }

    let result;
    try {
      result = await photoMatcher.match({
        contactPhoto,
        candidates: candidates.map((item) => item.image),
      });
    } catch (error) {
      logger?.warn?.('Photo comparison failed: %s', error?.message ?? error);
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: 'I could not compare the photos right now, so I will not guess.',
      });
    }
    if (Number.isInteger(result?.matchIndex) && result.matchIndex >= 0) {
      const picked = candidates[result.matchIndex]?.file;
      if (picked) {
        saveChoices(conversationKey, name, folderName, images);
        return sendChosenPicture({
          file: picked,
          folderName,
          intro: `This looks like ${name}:`,
        });
      }
    }
    const checkedNote =
      images.length > maxCompareImages
        ? `I checked the newest ${Math.min(candidates.length, maxCompareImages)} pictures. `
        : '';
    return sendNewestPicture({
      conversationKey,
      name,
      folderName,
      images,
      reason: `${checkedNote}I could not confirm a face match with the saved Google Contact photo, so I will not guess.`,
    });
  }

  async function handleLocked(text, { conversationKey } = {}) {
    const raw = cleanText(text);
    if (!raw || !conversationKey) {
      return { handled: false, reply: '' };
    }
    const state = readState(conversationKey);
    const parsed = parseDrivePictureQuestion(raw);
    if (state) {
      if (parsed.matched) {
        clearState(conversationKey);
      } else {
        const chosen = pickPictureChoice(raw, state.choices ?? []);
        if (chosen) {
          return sendChosenPicture({
            file: chosen,
            folderName: state.folderName,
            intro: `Here is the picture you picked from the "${state.folderName}" folder:`,
          });
        }
        clearState(conversationKey);
        return { handled: false, reply: '' };
      }
    }
    if (!parsed.matched) {
      return { handled: false, reply: '' };
    }
    const explicitDrive = /\bdrive\b/i.test(raw);
    if (!google || !google.configured) {
      return {
        handled: true,
        reply: GOOGLE_NOT_CONNECTED_REPLY,
        ...(explicitDrive ? {} : { notFound: true }),
      };
    }

    const name = parsed.name;
    let contacts = [];
    let contactLookupFailed = false;
    try {
      const aliases = await loadAliases();
      const outcome = await resolveContacts({
        google,
        query: name,
        aliases,
        timeoutMs: contactTimeoutMs,
      });
      contacts = Array.isArray(outcome?.contacts) ? outcome.contacts : [];
    } catch (error) {
      contactLookupFailed = true;
      logger?.warn?.(
        'Drive picture contact lookup failed: %s',
        error?.message ?? error,
      );
    }

    let listing;
    try {
      listing = await google.listDriveFolder({
        folder: name,
        maxResults: 500,
      });
    } catch (error) {
      return {
        handled: true,
        reply:
          typeof error?.userMessage === 'string' && error.userMessage.trim()
            ? error.userMessage.trim()
            : `I could not list the Google Drive folder "${name}" right now. Please try again.`,
      };
    }
    if (!listing) {
      return {
        handled: true,
        reply: `I could not find a Google Drive folder named "${name}".`,
        ...(explicitDrive ? {} : { notFound: true }),
      };
    }
    const folderName = cleanText(listing.folder?.name) || name;
    const allFiles = Array.isArray(listing.files) ? listing.files : [];
    if (allFiles.length === 0) {
      return {
        handled: true,
        reply: `The Google Drive folder "${folderName}" is empty.`,
      };
    }
    const images = allFiles
      .filter(isImageFile)
      .slice()
      .sort((left, right) => modifiedTimeValue(right) - modifiedTimeValue(left));
    if (images.length === 0) {
      return {
        handled: true,
        reply: `The folder "${folderName}" has ${allFiles.length} files, but no image files.`,
      };
    }

    // Plural show/send/see requests post up to three of the newest real images
    // from the folder. They keep folder order and never use a bare link list.
    if (parsed.plural) {
      return sendNewestPictures({
        conversationKey,
        name,
        folderName,
        images,
      });
    }

    if (contactLookupFailed) {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: `${CONTACTS_FAILED_REPLY} I cannot compare faces, so I will not guess.`,
      });
    }
    if (contacts.length > 1) {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: `More than one Google Contact matches "${name}", so I cannot tell whose photo to compare and will not guess.`,
      });
    }
    const contact = contacts[0] ?? { name, photoUrl: '' };
    if (contacts.length === 0) {
      return sendNewestPicture({
        conversationKey,
        name,
        folderName,
        images,
        reason: `I did not find a Google Contact named "${name}", so I have no saved photo to compare and will not guess a face.`,
      });
    }
    return chooseWithPhoto({
      conversationKey,
      contact,
      name: cleanText(contact.name) || name,
      folderName,
      images,
    });
  }

  // Find one real picture of a named person from their Google Drive folder.
  // Used when Mike asks to send "the picture of Hailey" to someone else.
  async function findPicture(personName) {
    const name = cleanText(personName);
    if (!name) {
      return { ok: false, error: 'no person name was given' };
    }
    let listing;
    try {
      listing = await google.listDriveFolder({ folder: name, maxResults: 500 });
    } catch (error) {
      return {
        ok: false,
        error:
          (typeof error?.userMessage === 'string' && error.userMessage.trim()) ||
          `I could not list the Google Drive folder "${name}" right now`,
      };
    }
    if (!listing) {
      return {
        ok: false,
        error: `I could not find a Google Drive folder named "${name}"`,
      };
    }
    const folderName = cleanText(listing.folder?.name) || name;
    const allFiles = Array.isArray(listing.files) ? listing.files : [];
    const images = allFiles
      .filter(isImageFile)
      .slice()
      .sort((left, right) => modifiedTimeValue(right) - modifiedTimeValue(left));
    if (images.length === 0) {
      return {
        ok: false,
        error: `the Google Drive folder "${folderName}" has no image files`,
      };
    }
    const candidates = images.filter(isSlackPictureFile);
    if (candidates.length === 0) {
      return {
        ok: false,
        error: `the Google Drive folder "${folderName}" has no jpg, png, gif, or webp pictures`,
      };
    }
    for (const file of candidates) {
      try {
        const prepared = await prepareImage(file);
        return {
          ok: true,
          bytes: prepared.bytes,
          filename: prepared.filename,
          contentType: prepared.contentType,
          folderName,
          file: pictureFromFile(file),
        };
      } catch (error) {
        logger?.warn?.(
          'Drive picture could not be prepared for %s: %s',
          file?.name ?? file?.id ?? 'picture',
          error?.message ?? error,
        );
      }
    }
    return {
      ok: false,
      error: `I could not download a usable picture from the "${folderName}" folder`,
    };
  }

  return {
    findPicture,
    handle(text, options = {}) {
      return handleLocked(text, options);
    },
    isPending(conversationKey) {
      return Boolean(readState(conversationKey));
    },
  };
}
