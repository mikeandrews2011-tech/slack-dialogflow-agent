import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createWebPictureService,
  parseWebPictureQuestion,
} from '../src/web-pictures.js';

const silentLogger = { error() {}, warn() {}, log() {} };
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function imageResponse(bytes, contentType) {
  return new Response(bytes, {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

function htmlResponse() {
  return new Response('<html><body>Source page</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
}

const WIKI_THUMB =
  'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/George_Clooney_2016.jpg/1000px-George_Clooney_2016.jpg';
const COMMONS_FILE_PAGE =
  'https://commons.wikimedia.org/wiki/File:George_Clooney_2016.jpg';

function wikipediaFetch({ imageBytes = JPEG_BYTES } = {}) {
  return async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return jsonResponse({
        query: {
          pages: [
            {
              title: 'George Clooney',
              index: 1,
              pageimage: 'George_Clooney_2016.jpg',
              thumbnail: { source: WIKI_THUMB },
            },
          ],
        },
      });
    }
    if (value.startsWith('https://commons.wikimedia.org/w/api.php')) {
      return jsonResponse({
        query: {
          pages: [
            {
              imageinfo: [
                {
                  thumburl: WIKI_THUMB,
                  url: WIKI_THUMB,
                  descriptionurl: COMMONS_FILE_PAGE,
                  extmetadata: {
                    LicenseShortName: { value: 'CC BY-SA 4.0' },
                  },
                },
              ],
            },
          ],
        },
      });
    }
    if (value === WIKI_THUMB) {
      return imageResponse(imageBytes, 'image/jpeg');
    }
    if (value === COMMONS_FILE_PAGE) {
      return htmlResponse();
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
}

test('web picture parser accepts need, get, find, and show wording', () => {
  for (const [text, name] of [
    ['i need a picture of george clooney', 'george clooney'],
    ['get me a photo of george clooney', 'george clooney'],
    ['find a picture of George Clooney', 'George Clooney'],
    ['show me a picture of george clooney', 'george clooney'],
  ]) {
    assert.deepEqual(parseWebPictureQuestion(text), { matched: true, name }, text);
  }
  for (const text of [
    '',
    'what time is it',
    'make me a picture of a cat',
    'i need a picture of hailey from my google drive',
  ]) {
    assert.equal(parseWebPictureQuestion(text).matched, false, text);
  }
});

test('web picture uses the Wikipedia page image and names Wikimedia Commons', async () => {
  const service = createWebPictureService({
    fetchImpl: wikipediaFetch(),
    logger: silentLogger,
  });

  const outcome = await service.handle('i need a picture of george clooney');
  assert.equal(outcome.handled, true);
  assert.equal(outcome.reply, 'George Clooney, photo from Wikimedia Commons.');
  assert.equal(outcome.image.filename, 'George_Clooney.jpg');
  assert.equal(outcome.image.contentType, 'image/jpeg');
  assert.deepEqual(outcome.image.bytes, JPEG_BYTES);
  assert.equal(outcome.image.link, COMMONS_FILE_PAGE);
});

test('web picture falls back to Openverse when Wikipedia has no image', async () => {
  const landing = 'https://example.com/photos/george';
  const thumb = 'https://cdn.example.com/george-thumb.png';
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return jsonResponse({ query: { pages: [] } });
    }
    if (value.startsWith('https://api.openverse.org/v1/images/')) {
      return jsonResponse({
        results: [
          {
            title: 'George Clooney',
            thumbnail: thumb,
            url: 'https://cdn.example.com/george-full.png',
            license: 'by',
            license_version: '2.0',
            foreign_landing_url: landing,
          },
        ],
      });
    }
    if (value === thumb) {
      return imageResponse(PNG_BYTES, 'image/png');
    }
    if (value === landing) {
      return htmlResponse();
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
  const service = createWebPictureService({
    fetchImpl,
    logger: silentLogger,
  });

  const outcome = await service.handle('show me a picture of george clooney');
  assert.equal(outcome.handled, true);
  assert.equal(
    outcome.reply,
    'George Clooney, photo from Openverse (by 2.0).',
  );
  assert.equal(outcome.image.filename, 'George_Clooney.png');
  assert.equal(outcome.image.contentType, 'image/png');
  assert.deepEqual(outcome.image.bytes, PNG_BYTES);
  assert.equal(outcome.image.link, landing);
});

test('web picture not found says so plainly and offers Drive or AI', async () => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return jsonResponse({ query: { pages: [] } });
    }
    if (value.startsWith('https://api.openverse.org/v1/images/')) {
      return jsonResponse({ results: [] });
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
  const service = createWebPictureService({
    fetchImpl,
    logger: silentLogger,
  });

  const outcome = await service.handle('i need a picture of george clooney');
  assert.equal(outcome.handled, true);
  assert.equal(
    outcome.reply,
    'I could not find a real photo of george clooney. I can check your Google Drive photos or make an AI picture instead.',
  );
  assert.equal(outcome.image, undefined);
});

test('web picture never attaches non-image bytes or invents a photo', async () => {
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.startsWith('https://en.wikipedia.org/w/api.php')) {
      return jsonResponse({
        query: {
          pages: [
            {
              title: 'George Clooney',
              index: 1,
              pageimage: 'George_Clooney_2016.jpg',
              thumbnail: { source: WIKI_THUMB },
            },
          ],
        },
      });
    }
    if (value.startsWith('https://commons.wikimedia.org/w/api.php')) {
      return jsonResponse({ query: { pages: [] } });
    }
    if (value === WIKI_THUMB) {
      return imageResponse(Buffer.from('<html>not an image</html>'), 'text/html');
    }
    if (value.startsWith('https://api.openverse.org/v1/images/')) {
      return jsonResponse({ results: [] });
    }
    throw new Error(`Unexpected URL: ${value}`);
  };
  const service = createWebPictureService({
    fetchImpl,
    logger: silentLogger,
  });

  const outcome = await service.handle('i need a picture of george clooney');
  assert.equal(outcome.handled, true);
  assert.equal(outcome.image, undefined);
  assert.match(outcome.reply, /I could not find a real photo of george clooney/);
  assert.match(outcome.reply, /Google Drive photos or make an AI picture/);
});
