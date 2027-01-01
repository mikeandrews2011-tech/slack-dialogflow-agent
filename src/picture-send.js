export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cleanName(value) {
  return cleanText(value)
    .replace(/^(?:to|for)\s+/i, '')
    .replace(/^[\s"'([,;-]+|[\s"')(,;:!?.-]+$/g, '')
    .trim();
}

function cleanPictureName(value) {
  return cleanName(value)
    .replace(/^(?:the|a|an|some)\s+/i, '')
    .replace(/^(?:picture|photo|image|pic)\s+(?:called|named|titled)\s+/i, '')
    .trim();
}

function cleanBody(value) {
  let body = cleanText(value);
  if (
    body.length >= 2 &&
    ((body.startsWith('"') && body.endsWith('"')) ||
      (body.startsWith("'") && body.endsWith("'")))
  ) {
    body = body.slice(1, -1).trim();
  }
  return body;
}

/** Find the real image type from the first bytes. Returns '' when unknown. */
export function sniffImageMime(bytes) {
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
  if (
    buffer.length >= 2 &&
    buffer[0] === 0x42 &&
    buffer[1] === 0x4d
  ) {
    return 'image/bmp';
  }
  return '';
}

function pictureFilename(name, mimeType) {
  const raw = cleanText(name) || 'picture';
  const ext =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/gif'
        ? 'gif'
        : mimeType === 'image/webp'
          ? 'webp'
          : mimeType === 'image/bmp'
            ? 'bmp'
            : 'jpg';
  const base = raw.replace(/\.[^.]+$/, '').replace(/[^\w -]+/g, '').trim();
  return `${(base || 'picture').slice(0, 60)}.${ext}`;
}

function result({
  recipient,
  picturePerson = '',
  pictureName = '',
  channel = '',
  body = '',
}) {
  const who = cleanName(recipient);
  const person = cleanName(picturePerson);
  const name = cleanPictureName(pictureName);
  if (
    !who ||
    who.length > 80 ||
    /^(?:me|us|myself|you|him|her|them|it|this|that|picture|photo|image|pic)$/i.test(
      who,
    ) ||
    /^(?:the|a|an|some)\b/i.test(who)
  ) {
    return { matched: false };
  }
  if (person.length > 80 || name.length > 80) {
    return { matched: false };
  }
  return {
    matched: true,
    query: who,
    recipient: who,
    picturePerson: person,
    pictureName: name,
    channel,
    body: cleanBody(body),
  };
}

const PICTURE_WORD = '(?:pictures?|piture|pictur|photos?|images?|pics?)';

// Read the picture part of a send command, such as "this picture",
// "the picture of Hailey", "Hailey's picture", or "the Bee Bop picture".
// Returns null when the words do not name a picture.
function parsePictureObject(value) {
  const left = cleanText(value).replace(/^with\s+/i, '');
  if (!left) {
    return null;
  }
  let match = left.match(
    new RegExp(`^(.+?)['\\u2019]s\\s+${PICTURE_WORD}$`, 'i'),
  );
  if (match) {
    const person = cleanName(match[1]);
    return person ? { picturePerson: person } : null;
  }
  match = left.match(
    new RegExp(
      `^(?:(?:a|an|the|some|this|that)\\s+)?${PICTURE_WORD}\\s+(?:called|named|titled)\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    const name = cleanPictureName(match[1]);
    return name ? { pictureName: name } : null;
  }
  match = left.match(
    new RegExp(
      `^(?:(?:a|an|the|some|this|that)\\s+)?${PICTURE_WORD}\\s+of\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    const person = cleanName(match[1]);
    return person ? { picturePerson: person } : null;
  }
  if (
    new RegExp(
      `^(?:(?:a|an|the|some|this|that)\\s+)?${PICTURE_WORD}$`,
      'i',
    ).test(left)
  ) {
    return {};
  }
  match = left.match(new RegExp(`^(.+?)\\s+${PICTURE_WORD}$`, 'i'));
  if (match) {
    const modifier = match[1]
      .replace(/^(?:a|an|the|some)\s+/i, '')
      .trim();
    if (
      !modifier ||
      /^(?:this|that|it|one|a|an|the|some|my|your|his|her|their)$/i.test(
        modifier,
      )
    ) {
      return {};
    }
    const name = cleanPictureName(modifier);
    return name ? { pictureName: name } : null;
  }
  return null;
}

function stripRequestPrefix(value) {
  let rest = cleanText(value);
  for (let step = 0; step < 6; step += 1) {
    const before = rest;
    rest = rest
      .replace(/^(?:please|hey|ok(?:ay)?|so|now)\s+/i, '')
      .replace(/^i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+/i, '')
      .replace(/^i['\u2019]d\s+like\s+(?:you\s+)?to\s+/i, '')
      .replace(/^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i, '')
      .replace(/^please\s+/i, '');
    if (rest === before) {
      break;
    }
  }
  return rest;
}

/**
 * Find a request to send a picture to a named person, such as
 * "send this picture to Jeff on Messenger",
 * "send Jeff this picture on Messenger",
 * "send the picture of Hailey to Jeff",
 * "send the Bee Bop picture to Jeff", or
 * "I want you to send the Bee Bop picture to Jeff".
 *
 * A named picture ("the Bee Bop picture") is looked up in Mike's Slack chat.
 * "the picture of Hailey" and "Hailey's picture" use the Google Drive folder
 * for Hailey. The recipient must be named in the request. It never guesses a
 * recipient. Questions and "show me pictures of X" do not match.
 */
export function parsePictureSendRequest(text) {
  const raw = cleanText(text);
  if (!raw) {
    return { matched: false };
  }
  let rest = stripRequestPrefix(raw);
  if (!/^(?:send|message)\b/i.test(rest)) {
    return { matched: false };
  }
  if (/^(?:send|message)\s+(?:me|us|myself)\b/i.test(rest)) {
    return { matched: false };
  }
  const send = '^(?:send|message)\\s+';

  let body = '';
  const sayMatch = rest.match(
    /^(.+?)\s+(?:saying|that\s+says?|with\s+(?:the\s+)?message(?:\s+is)?|message\s+is|and\s+say|say)\s+(.+)$/i,
  );
  if (sayMatch) {
    rest = sayMatch[1].trim();
    body = sayMatch[2];
  }

  let channel = '';
  const channelMatch = rest.match(
    /\b(?:on|via|through|using)\s+(?:facebook\s+messenger|messenger|facebook|fb|text\s*now|textnow)\b/i,
  );
  if (channelMatch) {
    channel = /text\s*now|textnow/i.test(channelMatch[0])
      ? 'textnow'
      : 'messenger';
    rest = rest
      .replace(
        /\s+(?:on|via|through|using)\s+(?:facebook\s+messenger|messenger|facebook|fb|text\s*now|textnow)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();
  }
  rest = rest.replace(/\s+(?:please|now|right now)$/i, '').trim();

  // "send this to Jeff" or "send it to Jeff": the picture is attached to the
  // message or comes from the next step.
  let match = rest.match(
    /^(?:send|message)\s+(?:this|it|this\s+one)\s+to\s+(.+)$/i,
  );
  if (match) {
    return result({ recipient: match[1], channel, body });
  }

  // "send <picture> to <recipient>", such as "send the Bee Bop picture to
  // Jeff" or "send the picture of Hailey to Jeff on Messenger".
  match = rest.match(new RegExp(`${send}(.+?)\\s+to\\s+(.+)$`, 'i'));
  if (match) {
    const object = parsePictureObject(match[1]);
    if (object) {
      return result({
        recipient: match[2],
        picturePerson: object.picturePerson ?? '',
        pictureName: object.pictureName ?? '',
        channel,
        body,
      });
    }
  }

  // "send <recipient> with the Bee Bop picture".
  match = rest.match(
    new RegExp(`${send}(.+?)\\s+with\\s+(.+)$`, 'i'),
  );
  if (match) {
    const object = parsePictureObject(match[2]);
    if (object) {
      return result({
        recipient: match[1],
        picturePerson: object.picturePerson ?? '',
        pictureName: object.pictureName ?? '',
        channel,
        body,
      });
    }
  }

  // "send <recipient> Hailey's picture".
  match = rest.match(
    new RegExp(`${send}(.+?)\\s+(.+?)['\\u2019]s\\s+${PICTURE_WORD}$`, 'i'),
  );
  if (match) {
    return result({
      recipient: match[1],
      picturePerson: match[2],
      channel,
      body,
    });
  }

  // "send <recipient> a picture of Hailey".
  match = rest.match(
    new RegExp(
      `${send}(.+?)\\s+(?:a\\s+|an\\s+|the\\s+|this\\s+|that\\s+)?${PICTURE_WORD}\\s+of\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    return result({
      recipient: match[1],
      picturePerson: match[2],
      channel,
      body,
    });
  }

  // "send <recipient> the picture called Bee Bop".
  match = rest.match(
    new RegExp(
      `${send}(.+?)\\s+(?:a\\s+|an\\s+|the\\s+|this\\s+|that\\s+)?${PICTURE_WORD}\\s+(?:called|named|titled)\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    return result({
      recipient: match[1],
      pictureName: match[2],
      channel,
      body,
    });
  }

  // "send Jeff the Bee Bop picture" (recipient, article, name, picture).
  match = rest.match(
    new RegExp(
      `${send}(.+?)\\s+(?:the|a|an|some)\\s+(.+?)\\s+${PICTURE_WORD}$`,
      'i',
    ),
  );
  if (match) {
    const name = cleanPictureName(match[2]);
    if (name && !/^(?:this|that|it|one)$/i.test(name)) {
      return result({
        recipient: match[1],
        pictureName: name,
        channel,
        body,
      });
    }
  }

  // "send Jeff this picture" or "send Jeff a picture".
  match = rest.match(
    new RegExp(
      `${send}(.+?)\\s+(?:(?:a|an|the|this|that)\\s+)?${PICTURE_WORD}$`,
      'i',
    ),
  );
  if (match) {
    return result({ recipient: match[1], channel, body });
  }

  return { matched: false };
}

export function isPictureSendRequest(text) {
  return parsePictureSendRequest(text).matched;
}

export { pictureFilename as buildPictureFilename };
