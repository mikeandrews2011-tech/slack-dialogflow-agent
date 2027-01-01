import {
  MAX_PICTURE_BYTES,
  buildPictureFilename,
  sniffImageMime,
} from './picture-send.js';

const IMAGE_EXTENSION_RE = /\.(?:jpe?g|png|gif|webp|bmp)$/i;
const MAX_FOUND_NAMES = 6;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** Lowercase letters and digits only, so "Bee Bop" matches "beebop_manly". */
export function normalizePictureName(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function fileNameOf(file) {
  return cleanText(file?.name ?? file?.title ?? '');
}

function isImageFile(file) {
  const mime = String(
    file?.mimetype ?? file?.mime_type ?? file?.mimeType ?? '',
  ).toLowerCase();
  if (mime.startsWith('image/')) {
    return true;
  }
  return IMAGE_EXTENSION_RE.test(fileNameOf(file));
}

function inChannel(file, channel) {
  if (!channel) {
    return true;
  }
  if (Array.isArray(file?.ims) && file.ims.length > 0) {
    return file.ims.includes(channel);
  }
  if (Array.isArray(file?.channels) && file.channels.length > 0) {
    return false;
  }
  if (Array.isArray(file?.groups) && file.groups.length > 0) {
    return false;
  }
  return true;
}

function createdValue(file) {
  const created = Number(file?.created ?? 0);
  if (Number.isFinite(created) && created > 0) {
    return created;
  }
  const ts = Number(file?.ts ?? 0);
  return Number.isFinite(ts) ? ts : 0;
}

function matchesName(file, query) {
  if (!query) {
    return false;
  }
  const names = [fileNameOf(file), cleanText(file?.title ?? '')];
  return names.some((value) => {
    const base = value.replace(/\.[^.]+$/, '');
    return normalizePictureName(base).startsWith(query);
  });
}

/**
 * Pick the newest image in the Slack chat whose file name or title starts
 * with the asked-for name. A stock photo with the name later in a long title
 * does not match.
 */
export function findSlackPicture(files, name, { channel = '' } = {}) {
  const lookedFor = cleanText(name);
  const query = normalizePictureName(lookedFor);
  const list = Array.isArray(files) ? files : [];
  const chatImages = list
    .filter((file) => isImageFile(file) && inChannel(file, channel))
    .slice()
    .sort((left, right) => createdValue(right) - createdValue(left));
  if (!query) {
    return {
      ok: false,
      error: `I did not get a picture name to look for. Recent pictures I found: ${formatFound(chatImages)}`,
      found: chatImages,
    };
  }
  const matches = chatImages.filter((file) => matchesName(file, query));
  if (matches.length === 0) {
    return {
      ok: false,
      error: `I looked for a picture named "${lookedFor}" in your Slack chat, but I found no match. Recent pictures I found: ${formatFound(chatImages)}`,
      lookedFor,
      found: chatImages,
    };
  }
  return { ok: true, file: matches[0], lookedFor };
}

function formatFound(files) {
  const names = [];
  for (const file of files.slice(0, MAX_FOUND_NAMES)) {
    const name = fileNameOf(file) || 'unnamed picture';
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  if (names.length === 0) {
    return 'none.';
  }
  return `${names.join(', ')}.`;
}

/**
 * Find a named picture in Mike's Slack chat. It uses the Slack files:read
 * scope (files.list) and the bot's file download. It never uses a web or
 * stock photo, and it never sends anything when no file matches.
 */
export function createSlackPictureService({
  listFiles,
  downloadFile,
  maxBytes = MAX_PICTURE_BYTES,
  logger = console,
} = {}) {
  async function findPicture(name, { channel = '' } = {}) {
    const lookedFor = cleanText(name);
    if (!lookedFor) {
      return { ok: false, error: 'no picture name was given' };
    }
    if (typeof listFiles !== 'function') {
      return {
        ok: false,
        error: `I looked for a picture named "${lookedFor}" in your Slack chat, but chat picture lookup is not set up`,
      };
    }
    let files;
    try {
      files = await listFiles({ channel });
    } catch (error) {
      return {
        ok: false,
        error: `I looked for a picture named "${lookedFor}" in your Slack chat, but I could not read the chat pictures: ${
          cleanText(error?.message ?? error) || 'Slack error'
        }`,
      };
    }
    const found = findSlackPicture(files, lookedFor, { channel });
    if (!found.ok) {
      return found;
    }
    const file = found.file;
    const size = Number(file?.size ?? 0);
    if (Number.isFinite(size) && size > maxBytes) {
      return {
        ok: false,
        error: `I found "${fileNameOf(file)}" for "${lookedFor}", but it is too big. Use a picture under 8 MB`,
      };
    }
    if (typeof downloadFile !== 'function') {
      return {
        ok: false,
        error: `I found "${fileNameOf(file)}" for "${lookedFor}", but picture download is not set up`,
      };
    }
    try {
      const bytes = Buffer.from(await downloadFile(file));
      if (bytes.length === 0) {
        return {
          ok: false,
          error: `I found "${fileNameOf(file)}" for "${lookedFor}", but the file was empty`,
        };
      }
      if (bytes.length > maxBytes) {
        return {
          ok: false,
          error: `I found "${fileNameOf(file)}" for "${lookedFor}", but it is too big. Use a picture under 8 MB`,
        };
      }
      const contentType = sniffImageMime(bytes);
      if (!contentType) {
        return {
          ok: false,
          error: `I found "${fileNameOf(file)}" for "${lookedFor}", but it is not a jpg, png, gif, webp, or bmp picture`,
        };
      }
      return {
        ok: true,
        bytes,
        filename: buildPictureFilename(
          file.name ?? file.title ?? 'picture',
          contentType,
        ),
        contentType,
        file: {
          id: String(file.id ?? ''),
          name: fileNameOf(file),
          created: createdValue(file),
        },
      };
    } catch (error) {
      logger?.warn?.(
        'Slack picture download failed for %s: %s',
        fileNameOf(file) || lookedFor,
        error?.message ?? error,
      );
      return {
        ok: false,
        error: `I found "${fileNameOf(file)}" for "${lookedFor}", but I could not download it: ${
          cleanText(error?.message ?? error) || 'Slack error'
        }`,
      };
    }
  }

  return { findPicture };
}

export { isImageFile as isSlackImageFile };
