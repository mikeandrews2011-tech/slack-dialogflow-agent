import {
  CONTACTS_FAILED_REPLY,
  CONTACTS_QUICK_TIMEOUT_MS,
  resolveContacts,
} from './contacts.js';
import { GOOGLE_NOT_CONNECTED_REPLY } from './google.js';
import { createStateStore } from './state-store.js';

export const PICTURE_CHOICE_TTL_MS = 10 * 60 * 1000;
const PICTURE_CHOICE_PREFIX = 'pictureChoice:';
const MAX_COMPARE_IMAGES = 12;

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
    .replace(/^["']|["']$/g, '')
    .replace(/[?!.,]+$/g, '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .trim();
}

function isImageFile(file) {
  const mime = String(file?.mimeType ?? '').toLowerCase();
  return mime.startsWith('image/') || mime === 'application/vnd.google-apps.drawing';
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
    link: String(file?.webViewLink ?? ''),
    modifiedTime: String(file?.modifiedTime ?? ''),
  };
}

function listPicturesReply(images, limit = 5) {
  return images
    .slice(0, limit)
    .map((file, index) => formatPictureLine(file, index))
    .join('\n');
}

function askWhichPicture(name, folderName, images, reason = '') {
  const intro = reason
    ? `${reason} `
    : '';
  const list = listPicturesReply(images);
  return `${intro}The folder "${folderName}" has ${images.length} picture${
    images.length === 1 ? '' : 's'
  }, newest first:\n${list}\n\nWhich picture should I pick for ${name}? Reply with the number or file name.`;
}

/**
 * Find a request for a picture of a person from Google Drive, such as
 * "i want a picture of hailey from my google drive". A plain request to make
 * a picture is not a Drive lookup and does not match.
 */
export function parseDrivePictureQuestion(text) {
  const raw = cleanText(text);
  if (!raw) {
    return { matched: false, name: '' };
  }
  if (!/\bdrive\b/i.test(raw)) {
    return { matched: false, name: '' };
  }
  const pictureWord =
    '(?:piture|pictur|picture|pictures|photo|photos|image|images|pic|pics)';
  if (!new RegExp(`\\b${pictureWord}\\b`, 'i').test(raw)) {
    return { matched: false, name: '' };
  }
  const patterns = [
    new RegExp(
      `\\b${pictureWord}\\s+of\\s+(.+?)\\s+(?:from|in|on)\\s+(?:my\\s+|the\\s+)?(?:google\\s+)?drive(?:\\s+folder)?\\b`,
      'i',
    ),
    new RegExp(
      `\\b(?:from|in|on)\\s+(?:my\\s+|the\\s+)?(?:google\\s+)?drive(?:\\s+folder)?\\s+(?:for\\s+)?(?:a\\s+)?${pictureWord}s?\\s+of\\s+(.+)$`,
      'i',
    ),
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match) {
      continue;
    }
    const name = cleanName(match[1]);
    if (
      !name ||
      name.length > 60 ||
      /^(?:me|us|myself|it|this|that|a|the|picture|photo|image)$/i.test(name) ||
      /\b(?:please|thanks)\b/i.test(name)
    ) {
      continue;
    }
    return { matched: true, name };
  }
  return { matched: false, name: '' };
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
 * by mime type, newest first, then uses the saved Google Contact photo to pick
 * a matching picture. With no saved photo or no confirmed match, it asks Mike
 * which picture and never guesses a face.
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

  function saveChoices(conversationKey, name, folderName, images) {
    writeState(conversationKey, {
      name,
      folderName,
      choices: images.slice(0, 10).map(pictureFromFile),
    });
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
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          `${name} has no photo saved in Google Contacts, so I cannot compare faces and will not guess.`,
        ),
      };
    }
    if (!photoMatcher?.enabled || typeof photoMatcher.match !== 'function') {
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          'Photo matching is not set up right now, so I cannot compare faces and will not guess.',
        ),
      };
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
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          `I could not load the saved Google Contact photo for ${name}, so I cannot compare faces and will not guess.`,
        ),
      };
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
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          'I could not read the pictures in that folder, so I cannot compare faces and will not guess.',
        ),
      };
    }

    let result;
    try {
      result = await photoMatcher.match({
        contactPhoto,
        candidates: candidates.map((item) => item.image),
      });
    } catch (error) {
      logger?.warn?.('Photo comparison failed: %s', error?.message ?? error);
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          'I could not compare the photos right now, so I will not guess.',
        ),
      };
    }
    if (Number.isInteger(result?.matchIndex) && result.matchIndex >= 0) {
      const picked = candidates[result.matchIndex]?.file;
      if (picked) {
        clearState(conversationKey);
        const link = picked.webViewLink
          ? ` — ${picked.webViewLink}`
          : picked.id
            ? ` — id: ${picked.id}`
            : '';
        return {
          handled: true,
          reply: `This looks like ${name}: ${cleanText(picked.name) || 'Picture'}${link}`,
        };
      }
    }
    saveChoices(conversationKey, name, folderName, images);
    const checkedNote =
      images.length > maxCompareImages
        ? `I checked the newest ${Math.min(candidates.length, maxCompareImages)} pictures. `
        : '';
    return {
      handled: true,
      reply: askWhichPicture(
        name,
        folderName,
        images,
        `${checkedNote}I could not confirm a face match with the saved Google Contact photo, so I will not guess.`,
      ),
    };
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
          clearState(conversationKey);
          const link = chosen.link ? ` — ${chosen.link}` : chosen.id ? ` — id: ${chosen.id}` : '';
          return {
            handled: true,
            reply: `Picked ${chosen.name}${link}`,
          };
        }
        clearState(conversationKey);
        return { handled: false, reply: '' };
      }
    }
    if (!parsed.matched) {
      return { handled: false, reply: '' };
    }
    if (!google || !google.configured) {
      return { handled: true, reply: GOOGLE_NOT_CONNECTED_REPLY };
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

    if (contactLookupFailed) {
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          `${CONTACTS_FAILED_REPLY} I cannot compare faces, so I will not guess.`,
        ),
      };
    }
    if (contacts.length > 1) {
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          `More than one Google Contact matches "${name}", so I cannot tell whose photo to compare and will not guess.`,
        ),
      };
    }
    const contact = contacts[0] ?? { name, photoUrl: '' };
    if (contacts.length === 0) {
      saveChoices(conversationKey, name, folderName, images);
      return {
        handled: true,
        reply: askWhichPicture(
          name,
          folderName,
          images,
          `I did not find a Google Contact named "${name}", so I have no saved photo to compare and will not guess a face.`,
        ),
      };
    }
    return chooseWithPhoto({
      conversationKey,
      contact,
      name: cleanText(contact.name) || name,
      folderName,
      images,
    });
  }

  return {
    handle(text, options = {}) {
      return handleLocked(text, options);
    },
    isPending(conversationKey) {
      return Boolean(readState(conversationKey));
    },
  };
}
