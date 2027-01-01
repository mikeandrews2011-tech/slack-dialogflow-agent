import { parsePictureSendRequest } from './picture-send.js';
import { normalizePictureName } from './slack-pictures.js';

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

const STOP_PICTURE_NAMES = new Set([
  'the',
  'a',
  'an',
  'one',
  'this',
  'that',
  'it',
  'its',
  'it\'s',
  'no',
  'nope',
  'yes',
  'picture',
  'photo',
  'image',
  'pic',
  'same',
  'from',
  'before',
  'chat',
  'already',
  'been',
  'made',
  'that picture',
  'the picture',
  'the one',
  'this picture',
]);

/**
 * True when Mike's words point back at a picture already named or posted
 * earlier, such as "the one from before", "it's already been made", "it is
 * in chat", or "the picture of Bee Bop".
 */
export function isPictureFollowUpText(value) {
  const text = clean(value);
  if (!text) {
    return false;
  }
  return (
    /\b(?:already\s+(?:been\s+)?made|one\s+from\s+before|picture\s+from\s+before|photo\s+from\s+before|image\s+from\s+before|from\s+before|in\s+(?:the\s+)?chat|it\s+is\s+in\s+chat|that\s+picture|the\s+picture\s+i\s+mean|i\s+mean\s+the|same\s+picture|the\s+one\s+(?:i|you)\s+(?:sent|posted|showed|made)|one\s+you\s+(?:sent|posted|showed|made))\b/i.test(
      text,
    ) ||
    /\bpicture\s+of\s+[a-z0-9][a-z0-9 '_-]{1,40}\b/i.test(text)
  );
}

function pictureNameFromPhrase(value) {
  const text = clean(value);
  let match = text.match(
    /\b(?:picture|photo|image|pic)\s+(?:of\s+)?([a-z0-9][a-z0-9 '_-]{1,50})/i,
  );
  if (!match) {
    match = text.match(
      /\b([a-z0-9][a-z0-9 '_-]{1,50}?)\s+(?:picture|photo|image|pic)\b/i,
    );
  }
  if (!match) {
    return '';
  }
  let name = clean(match[1])
    .replace(
      /\b(?:already|from|before|in|chat|the|that|this|one|to|for|on|via|messenger|please)\b.*$/i,
      '',
    )
    .replace(/^(?:the|a|an|no|nope|it's|its|it|is)\s+/i, '')
    .trim();
  if (!name || STOP_PICTURE_NAMES.has(name.toLowerCase())) {
    return '';
  }
  return name.slice(0, 80);
}

function fileBaseName(fileName) {
  return clean(fileName)
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function latestFileName(files) {
  const list = Array.isArray(files) ? files : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const name = clean(list[index]?.fileName ?? list[index]?.name);
    if (name) {
      return {
        fileName: name,
        fileId: clean(list[index]?.fileId ?? list[index]?.id),
      };
    }
  }
  return null;
}

/**
 * Read recent chat rows and bot posted file rows to find the picture and the
 * recipient from the last picture-send conversation. Newest rows win.
 */
export function pictureContextFromHistory(rows, files = []) {
  const list = Array.isArray(rows) ? rows : [];
  const posted = Array.isArray(files) ? files : [];
  let recipient = '';
  let pictureName = '';
  let fileName = '';
  let fileId = '';

  for (let index = list.length - 1; index >= 0; index -= 1) {
    const row = list[index];
    if (!row) {
      continue;
    }
    const question = clean(row.question);
    const answer = clean(row.answer);
    if (!question && !answer) {
      continue;
    }
    const parsed = parsePictureSendRequest(question);
    if (parsed.matched) {
      if (!recipient && parsed.recipient) {
        recipient = parsed.recipient;
      }
      if (!pictureName && parsed.pictureName) {
        pictureName = parsed.pictureName;
      }
      if (!pictureName && parsed.picturePerson) {
        pictureName = parsed.picturePerson;
      }
    }
    if (!pictureName) {
      const phrase = pictureNameFromPhrase(question);
      if (phrase) {
        pictureName = phrase;
      }
    }
    // Match a named bot file from the recent chat, for example "beebop_manly".
    if (!fileName && posted.length > 0) {
      const questionNorm = normalizePictureName(question);
      for (let fileIndex = posted.length - 1; fileIndex >= 0; fileIndex -= 1) {
        const entry = posted[fileIndex];
        const name = clean(entry?.fileName ?? entry?.name);
        const baseNorm = normalizePictureName(fileBaseName(name));
        if (name && baseNorm.length >= 4 && questionNorm.includes(baseNorm)) {
          fileName = name;
          fileId = clean(entry?.fileId ?? entry?.id);
          if (!pictureName) {
            pictureName = fileBaseName(name);
          }
          break;
        }
      }
    }
    if (recipient && (pictureName || fileName)) {
      break;
    }
  }

  return { recipient, pictureName, fileName, fileId };
}

function recipientFromFollowUp(text) {
  const value = clean(text)
    .replace(/\b(?:please|right now|now)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let match = value.match(
    /^(?:please\s+)?send\s+(?:the\s+|this\s+|that\s+|a\s+)?(?:one|picture|photo|image|it)\b.*?\bto\s+(.+)$/i,
  );
  if (match) {
    return clean(
      match[1].replace(/\s+(?:on|via|through|using)\s+(?:facebook\s+)?messenger\b.*$/i, ''),
    );
  }
  match = value.match(
    /^(?:please\s+)?send\s+([a-z][a-z .'-]{1,60}?)\s+(?:the\s+|this\s+|that\s+)?(?:one|picture|photo|image)\b/i,
  );
  if (match) {
    return clean(match[1]);
  }
  return '';
}

/**
 * Resolve a vague picture follow-up into a normal picture-send command using
 * the recent chat log and the files the bot posted in the DM. Returns null
 * when there is not enough context to pick a contact and a picture.
 */
export function resolvePictureFollowUp(text, { rows = [], files = [] } = {}) {
  const value = clean(text);
  if (!value) {
    return null;
  }
  const parsed = parsePictureSendRequest(value);
  const vagueSend =
    parsed.matched && !parsed.pictureName && !parsed.picturePerson;
  const followUp = !parsed.matched && isPictureFollowUpText(value);
  if (!vagueSend && !followUp) {
    return null;
  }
  const context = pictureContextFromHistory(rows, files);
  const recipient =
    (parsed.matched ? clean(parsed.recipient) : '') ||
    recipientFromFollowUp(value) ||
    context.recipient;
  if (!recipient) {
    return null;
  }
  let pictureName =
    clean(parsed.pictureName) ||
    clean(parsed.picturePerson) ||
    context.pictureName ||
    pictureNameFromPhrase(value);
  let fileName = context.fileName;
  let fileId = context.fileId;
  if (!pictureName && fileName) {
    pictureName = fileBaseName(fileName);
  }
  if (
    !pictureName &&
    /\b(?:posted|sent|showed|made|chat)\b/i.test(value)
  ) {
    const latest = latestFileName(files);
    if (latest) {
      fileName = latest.fileName;
      fileId = latest.fileId;
      pictureName = fileBaseName(latest.fileName);
    }
  }
  if (!pictureName) {
    return null;
  }
  const safeName = clean(pictureName).replace(/[.!?,;:]+$/g, '');
  if (!safeName) {
    return null;
  }
  return {
    recipient,
    pictureName: safeName,
    fileName,
    fileId,
    sendText: `Send the ${safeName} picture to ${recipient}`,
  };
}
