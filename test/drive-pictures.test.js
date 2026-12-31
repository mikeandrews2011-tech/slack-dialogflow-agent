import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDrivePictureService,
  parseDrivePictureQuestion,
} from '../src/drive-pictures.js';
import { runPhoneFastPath } from '../src/phone.js';
import { createToolbox } from '../src/tools.js';

const silentLogger = { error() {}, warn() {}, log() {} };
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

test('Drive picture parser accepts the misspelled piture request', () => {
  assert.deepEqual(
    parseDrivePictureQuestion('i want a piture of hailey from my google drive'),
    { matched: true, name: 'hailey', plural: false },
  );
  assert.equal(
    parseDrivePictureQuestion('i want a picture of aiden from my google drive').name,
    'aiden',
  );
  assert.deepEqual(
    parseDrivePictureQuestion('i need a pic of hailey at aidens birthday'),
    { matched: true, name: 'hailey', plural: false },
  );
  assert.equal(parseDrivePictureQuestion('make me a picture of a cat').matched, false);
  assert.equal(
    parseDrivePictureQuestion('make me a picture of a cat at the beach').matched,
    false,
  );
});

test('Drive picture parser accepts singular and plural show, send, and see wording', () => {
  const cases = [
    ['show me pictures of hailey]', 'hailey', true],
    ['show me pictures of shyler', 'shyler', true],
    ['pictures of shyler', 'shyler', true],
    ['send me a photo of hailey', 'hailey', false],
    ['i want to see hailey photos', 'hailey', true],
    ['show me a picture of hailey', 'hailey', false],
  ];
  for (const [text, name, plural] of cases) {
    assert.deepEqual(
      parseDrivePictureQuestion(text),
      { matched: true, name, plural },
      text,
    );
  }
  assert.deepEqual(
    parseDrivePictureQuestion('find a picture of Jeff Andrews in Minnesota'),
    { matched: true, name: 'Jeff Andrews in Minnesota', plural: false },
  );
});

test('drive_list_folder lists all images newest first with no name filter', async () => {
  const folderUrl = 'https://drive.google.com/drive/folders/folder-hailey';
  const files = [
    {
      id: 'old',
      name: 'Snapchat-1786501133.jpg',
      mimeType: 'image/jpeg',
      modifiedTime: '2026-01-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/old/view',
    },
    {
      id: 'new',
      name: 'received_170315560922491.jpeg',
      mimeType: 'image/jpeg',
      modifiedTime: '2026-12-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/new/view',
    },
    {
      id: 'doc',
      name: 'notes.txt',
      mimeType: 'text/plain',
      modifiedTime: '2026-12-02T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/doc/view',
    },
  ];
  const toolbox = createToolbox({
    google: {
      configured: true,
      async listDriveFolder({ folder }) {
        assert.equal(folder, 'Hailey');
        return {
          folder: { id: 'folder-hailey', name: 'Hailey', webViewLink: folderUrl },
          files,
          hasMore: false,
        };
      },
    },
    logger: silentLogger,
  });

  const outcome = await toolbox.run(
    'drive_list_folder',
    { folder: 'Hailey', type: 'image', filter: 'hailey' },
    {
      userId: 'U1',
      conversationKey: 'D1',
      text: 'i want a piture of hailey from my google drive',
    },
  );
  assert.doesNotMatch(outcome.result, /none match/i);
  const lines = outcome.result.split('\n');
  assert.match(lines[0], /Folder "Hailey": 2 files\./);
  assert.match(lines[1], /received_170315560922491\.jpeg/);
  assert.match(lines[2], /Snapchat-1786501133\.jpg/);
  assert.doesNotMatch(outcome.result, /notes\.txt/);
});

function fakeGoogle({
  contacts = [],
  files = [],
  fetchImage,
  downloadDriveFile,
} = {}) {
  return {
    configured: true,
    async listContactDirectory() {
      return contacts;
    },
    async listDriveFolder() {
      return {
        folder: {
          id: 'folder-hailey',
          name: 'Hailey',
          webViewLink: 'https://drive.google.com/drive/folders/folder-hailey',
        },
        files,
        hasMore: false,
      };
    },
    async fetchImage(url, options) {
      if (fetchImage) {
        return fetchImage(url, options);
      }
      if (String(url).includes('thumbnail')) {
        return { bytes: PNG_BYTES, mimeType: 'image/png' };
      }
      return { bytes: JPEG_BYTES, mimeType: 'image/jpeg' };
    },
    async downloadDriveFile(input) {
      if (downloadDriveFile) {
        return downloadDriveFile(input);
      }
      return {
        bytes: Buffer.concat([JPEG_BYTES, Buffer.from(String(input.fileId))]),
        mimeType: 'image/jpeg',
      };
    },
  };
}

const haileyFiles = [
  {
    id: 'old',
    name: 'Snapchat-1786501133.jpg',
    mimeType: 'image/jpeg',
    size: '1200',
    modifiedTime: '2026-01-01T00:00:00Z',
    webViewLink: 'https://drive.google.com/file/d/old/view',
  },
  {
    id: 'new',
    name: 'received_170315560922491.jpeg',
    mimeType: 'image/jpeg',
    size: '2400',
    modifiedTime: '2026-12-01T00:00:00Z',
    webViewLink: 'https://drive.google.com/file/d/new/view',
  },
];

test('Drive picture picks the matching picture and returns the real image', async () => {
  const service = createDrivePictureService({
    google: fakeGoogle({
      contacts: [
        {
          names: [{ displayName: 'Hailey', givenName: 'Hailey' }],
          photos: [{ url: 'https://lh3.googleusercontent.com/hailey', default: false }],
        },
      ],
      files: haileyFiles,
    }),
    photoMatcher: {
      enabled: true,
      async match({ candidates }) {
        assert.equal(candidates.length, 2);
        return { enabled: true, matchIndex: 0, checked: 2 };
      },
    },
    logger: silentLogger,
  });

  const outcome = await service.handle(
    'i want a piture of hailey from my google drive',
    { conversationKey: 'D-pic' },
  );
  assert.equal(outcome.handled, true);
  assert.match(outcome.reply, /This looks like Hailey: received_170315560922491\.jpeg/);
  assert.match(outcome.reply, /Reply with a number or file name/);
  assert.equal(outcome.image.filename, 'received_170315560922491.jpeg');
  assert.equal(outcome.image.contentType, 'image/jpeg');
  assert.equal(outcome.image.link, 'https://drive.google.com/file/d/new/view');
  assert.ok(outcome.image.bytes.length > 0);
  assert.equal(outcome.image.bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
});

test('plural show pictures request posts up to the 3 newest real images', async () => {
  const files = [
    {
      id: 'one',
      name: 'oldest.jpg',
      mimeType: 'image/jpeg',
      size: '1000',
      modifiedTime: '2026-01-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/one/view',
    },
    {
      id: 'four',
      name: 'newest.jpg',
      mimeType: 'image/jpeg',
      size: '1000',
      modifiedTime: '2026-12-04T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/four/view',
    },
    {
      id: 'two',
      name: 'third.jpg',
      mimeType: 'image/jpeg',
      size: '1000',
      modifiedTime: '2026-12-02T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/two/view',
    },
    {
      id: 'three',
      name: 'second.jpg',
      mimeType: 'image/jpeg',
      size: '1000',
      modifiedTime: '2026-12-03T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/three/view',
    },
  ];
  const service = createDrivePictureService({
    google: fakeGoogle({ contacts: [], files }),
    logger: silentLogger,
  });

  const outcome = await service.handle('show me pictures of hailey]', {
    conversationKey: 'D-plural',
  });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.image, undefined);
  assert.equal(outcome.images.length, 3);
  assert.deepEqual(
    outcome.images.map((item) => item.filename),
    ['newest.jpg', 'second.jpg', 'third.jpg'],
  );
  assert.match(
    outcome.reply,
    /Here are the newest pictures in the "Hailey" folder: newest\.jpg, second\.jpg, third\.jpg\./,
  );
  assert.match(outcome.reply, /More are in the folder\./);
  assert.doesNotMatch(outcome.reply, /drive\.google\.com\/file/);
  for (const attachment of outcome.images) {
    assert.equal(
      attachment.bytes.subarray(0, 3).toString('hex'),
      'ffd8ff',
    );
  }
});

test('Drive picture sends the newest picture when no contact photo is saved', async () => {
  let compared = 0;
  const service = createDrivePictureService({
    google: fakeGoogle({
      contacts: [
        {
          names: [{ displayName: 'Hailey', givenName: 'Hailey' }],
          photos: [{ url: 'https://lh3.googleusercontent.com/default', default: true }],
        },
      ],
      files: haileyFiles,
    }),
    photoMatcher: {
      enabled: true,
      async match() {
        compared += 1;
        return { matchIndex: 0 };
      },
    },
    logger: silentLogger,
  });

  const sent = await service.handle(
    'i want a piture of hailey from my google drive',
    { conversationKey: 'D-nopic' },
  );
  assert.equal(sent.handled, true);
  assert.match(sent.reply, /no photo saved in Google Contacts/i);
  assert.match(sent.reply, /will not guess/i);
  assert.match(
    sent.reply,
    /Here is the newest picture in the "Hailey" folder: received_170315560922491\.jpeg/,
  );
  assert.match(sent.reply, /Reply with a number or file name/);
  assert.equal(sent.image.filename, 'received_170315560922491.jpeg');
  assert.equal(sent.image.contentType, 'image/jpeg');
  assert.equal(compared, 0);

  const picked = await service.handle('2', { conversationKey: 'D-nopic' });
  assert.match(
    picked.reply,
    /Here is the picture you picked from the "Hailey" folder: Snapchat-1786501133\.jpg/,
  );
  assert.equal(picked.image.filename, 'Snapchat-1786501133.jpg');
});

test('Drive picture sends the newest picture for an event request with no clear match', async () => {
  const service = createDrivePictureService({
    google: fakeGoogle({ contacts: [], files: haileyFiles }),
    logger: silentLogger,
  });

  const outcome = await service.handle(
    'i need a pic of hailey at aidens birthday',
    { conversationKey: 'D-event' },
  );
  assert.equal(outcome.handled, true);
  assert.match(outcome.reply, /I did not find a Google Contact named "hailey"/);
  assert.match(
    outcome.reply,
    /Here is the newest picture in the "Hailey" folder: received_170315560922491\.jpeg/,
  );
  assert.match(outcome.reply, /Reply with a number or file name/);
  assert.equal(outcome.image.filename, 'received_170315560922491.jpeg');
});

test('Drive picture uses the Drive thumbnail when the full file is over 10 MB', async () => {
  const files = [
    {
      id: 'big',
      name: 'big-photo.jpg',
      mimeType: 'image/jpeg',
      size: String(12 * 1024 * 1024),
      modifiedTime: '2026-12-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/big/view',
      thumbnailLink: 'https://lh3.googleusercontent.com/thumbnail/big',
    },
  ];
  let downloads = 0;
  const service = createDrivePictureService({
    google: fakeGoogle({
      contacts: [],
      files,
      downloadDriveFile() {
        downloads += 1;
        throw new Error('should not download a full file over 10 MB');
      },
      fetchImage(url) {
        assert.match(url, /thumbnail/);
        return { bytes: PNG_BYTES, mimeType: 'image/png' };
      },
    }),
    logger: silentLogger,
  });

  const outcome = await service.handle(
    'i want a picture of hailey from my google drive',
    { conversationKey: 'D-big' },
  );
  assert.equal(outcome.handled, true);
  assert.equal(downloads, 0);
  assert.equal(outcome.image.usedThumbnail, true);
  assert.equal(outcome.image.contentType, 'image/png');
  assert.equal(outcome.image.filename, 'big-photo.png');
  assert.match(outcome.reply, /sent the Drive thumbnail/);
});

test('Drive picture skips non-previewable image types and never uploads non-images', async () => {
  const files = [
    {
      id: 'heic',
      name: 'IMG_0001.HEIC',
      mimeType: 'image/heic',
      modifiedTime: '2026-12-02T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/heic/view',
    },
    ...haileyFiles,
    {
      id: 'pdf',
      name: 'notes.pdf',
      mimeType: 'application/pdf',
      modifiedTime: '2026-12-03T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/pdf/view',
    },
  ];
  const service = createDrivePictureService({
    google: fakeGoogle({ contacts: [], files }),
    logger: silentLogger,
  });

  const outcome = await service.handle(
    'i want a picture of hailey from my google drive',
    { conversationKey: 'D-types' },
  );
  assert.equal(outcome.image.filename, 'received_170315560922491.jpeg');
  assert.equal(outcome.image.contentType, 'image/jpeg');
  assert.doesNotMatch(outcome.reply, /IMG_0001|notes\.pdf/);
});

test('Drive picture download failure says so and shows the file link', async () => {
  const files = [
    {
      id: 'broken',
      name: 'broken.jpg',
      mimeType: 'image/jpeg',
      modifiedTime: '2026-12-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/broken/view',
    },
  ];
  const service = createDrivePictureService({
    google: fakeGoogle({
      contacts: [],
      files,
      downloadDriveFile() {
        throw new Error('network down');
      },
    }),
    logger: silentLogger,
  });

  const outcome = await service.handle(
    'i want a picture of hailey from my google drive',
    { conversationKey: 'D-fail' },
  );
  assert.equal(outcome.handled, true);
  assert.equal(outcome.image, undefined);
  assert.match(outcome.reply, /I could not download "broken\.jpg" from Google Drive/);
  assert.match(outcome.reply, /https:\/\/drive\.google\.com\/file\/d\/broken\/view/);
});

test('Phone fast path drops the image and keeps only the text reply', async () => {
  const image = {
    filename: 'pic.jpg',
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  };
  const pictureLookup = async () => ({
    handled: true,
    reply: 'Here is the newest picture in the "Hailey" folder: pic.jpg.',
    image,
  });

  const phone = await runPhoneFastPath({
    text: 'i want a picture of hailey from my google drive',
    pictureLookup,
    conversationKey: 'call-1',
    source: 'phone',
  });
  assert.equal(phone.handled, true);
  assert.match(phone.reply, /Here is the newest picture/);
  assert.equal(phone.image, undefined);

  const slack = await runPhoneFastPath({
    text: 'i want a picture of hailey from my google drive',
    pictureLookup,
    conversationKey: 'D-1',
    source: 'slack',
  });
  assert.equal(slack.handled, true);
  assert.equal(slack.image.filename, 'pic.jpg');
});

test('Phone fast path drops plural images and Slack keeps the image list', async () => {
  const image = {
    filename: 'pic.jpg',
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  };
  const pictureLookup = async () => ({
    handled: true,
    reply:
      'Here are the newest pictures in the "Hailey" folder: a.jpg, b.jpg. More are in the folder.',
    images: [image, image],
  });

  const phone = await runPhoneFastPath({
    text: 'show me pictures of hailey',
    pictureLookup,
    conversationKey: 'call-1',
    source: 'phone',
  });
  assert.equal(phone.handled, true);
  assert.match(phone.reply, /More are in the folder/);
  assert.equal(phone.images, undefined);
  assert.equal(phone.image, undefined);

  const slack = await runPhoneFastPath({
    text: 'show me pictures of hailey',
    pictureLookup,
    conversationKey: 'D-1',
    source: 'slack',
  });
  assert.equal(slack.handled, true);
  assert.equal(slack.images.length, 2);
});

test('plural show pictures download failure falls back to the newest file link', async () => {
  const files = [
    {
      id: 'broken-new',
      name: 'broken-new.jpg',
      mimeType: 'image/jpeg',
      modifiedTime: '2026-12-02T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/broken-new/view',
    },
    {
      id: 'broken-old',
      name: 'broken-old.jpg',
      mimeType: 'image/jpeg',
      modifiedTime: '2026-12-01T00:00:00Z',
      webViewLink: 'https://drive.google.com/file/d/broken-old/view',
    },
  ];
  const service = createDrivePictureService({
    google: fakeGoogle({
      contacts: [],
      files,
      downloadDriveFile() {
        throw new Error('network down');
      },
    }),
    logger: silentLogger,
  });

  const outcome = await service.handle('pictures of shyler', {
    conversationKey: 'D-plural-fail',
  });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.images, undefined);
  assert.match(outcome.reply, /I could not download "broken-new\.jpg" from Google Drive/);
  assert.match(
    outcome.reply,
    /https:\/\/drive\.google\.com\/file\/d\/broken-new\/view/,
  );
});
