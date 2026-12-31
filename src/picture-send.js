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

function result({ recipient, picturePerson = '', channel = '', body = '' }) {
  const who = cleanName(recipient);
  const person = cleanName(picturePerson);
  if (
    !who ||
    who.length > 80 ||
    /^(?:me|us|myself|you|him|her|them|it|this|that|picture|photo|image|pic)$/i.test(
      who,
    )
  ) {
    return { matched: false };
  }
  if (person.length > 80) {
    return { matched: false };
  }
  return {
    matched: true,
    query: who,
    recipient: who,
    picturePerson: person,
    channel,
    body: cleanBody(body),
  };
}

/**
 * Find a request to send a picture to a named person, such as
 * "send this picture to Jeff on Messenger",
 * "send Jeff this picture on Messenger",
 * "send the picture of Hailey to Jeff", or
 * "send Jeff a picture of Hailey".
 *
 * The recipient must be named in the request. It never guesses a recipient.
 * Questions and "show me pictures of X" do not match.
 */
export function parsePictureSendRequest(text) {
  const raw = cleanText(text);
  if (!raw || raw.endsWith('?')) {
    return { matched: false };
  }
  let rest = raw
    .replace(
      /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?/i,
      '',
    )
    .trim();
  if (!/^send\b/i.test(rest)) {
    return { matched: false };
  }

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

  const pic = '(?:pictures?|piture|pictur|photos?|images?|pics?)';
  const send = '^send\\s+';

  let match = rest.match(
    new RegExp(`${send}(.+?)['\\u2019]s\\s+${pic}\\s+to\\s+(.+)$`, 'i'),
  );
  if (match) {
    return result({
      recipient: match[2],
      picturePerson: match[1],
      channel,
      body,
    });
  }

  match = rest.match(
    new RegExp(
      `${send}(?:a\\s+|an\\s+|the\\s+|this\\s+|that\\s+)?${pic}\\s+of\\s+(.+?)\\s+to\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    return result({
      recipient: match[2],
      picturePerson: match[1],
      channel,
      body,
    });
  }

  match = rest.match(
    new RegExp(
      `${send}(?:a\\s+|an\\s+|the\\s+|this\\s+|that\\s+)?${pic}\\s+to\\s+(.+)$`,
      'i',
    ),
  );
  if (match) {
    return result({ recipient: match[1], channel, body });
  }

  match = rest.match(/^send\s+(?:this|it|this\s+one)\s+to\s+(.+)$/i);
  if (match) {
    return result({ recipient: match[1], channel, body });
  }

  match = rest.match(
    new RegExp(
      `${send}(.+?)\\s+(?:a\\s+|an\\s+|the\\s+|this\\s+|that\\s+)?${pic}(?:\\s+of\\s+(.+))?$`,
      'i',
    ),
  );
  if (match) {
    return result({
      recipient: match[1],
      picturePerson: match[2] ?? '',
      channel,
      body,
    });
  }

  match = rest.match(
    new RegExp(`${send}(.+?)\\s+(.+?)['\\u2019]s\\s+${pic}$`, 'i'),
  );
  if (match) {
    return result({
      recipient: match[1],
      picturePerson: match[2],
      channel,
      body,
    });
  }

  return { matched: false };
}

export function isPictureSendRequest(text) {
  return parsePictureSendRequest(text).matched;
}

export { pictureFilename as buildPictureFilename };
