import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDrivePictureService,
  parseDrivePictureQuestion,
} from '../src/drive-pictures.js';
import { createToolbox } from '../src/tools.js';

const silentLogger = { error() {}, warn() {}, log() {} };

test('Drive picture parser accepts the misspelled piture request', () => {
  assert.deepEqual(
    parseDrivePictureQuestion('i want a piture of hailey from my google drive'),
    { matched: true, name: 'hailey' },
  );
  assert.equal(
    parseDrivePictureQuestion('i want a picture of aiden from my google drive').name,
    'aiden',
  );
  assert.equal(parseDrivePictureQuestion('make me a picture of a cat').matched, false);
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

function fakeGoogle({ contacts = [], files = [] } = {}) {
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
    async fetchImage() {
      return { bytes: Buffer.from('contact-photo'), mimeType: 'image/jpeg' };
    },
    async downloadDriveFile({ fileId }) {
      return {
        bytes: Buffer.from(`candidate-${fileId}`),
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
];

test('Drive picture picks the matching picture from the saved contact photo', async () => {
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
  assert.match(outcome.reply, /https:\/\/drive\.google\.com\/file\/d\/new\/view/);
});

test('Drive picture says no photo saved and asks which picture, never guesses', async () => {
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

  const asked = await service.handle(
    'i want a piture of hailey from my google drive',
    { conversationKey: 'D-nopic' },
  );
  assert.equal(asked.handled, true);
  assert.match(asked.reply, /no photo saved in Google Contacts/i);
  assert.match(asked.reply, /will not guess/i);
  assert.match(asked.reply, /1\. received_170315560922491\.jpeg/);
  assert.match(asked.reply, /Which picture should I pick for Hailey/);
  assert.equal(compared, 0);

  const picked = await service.handle('1', { conversationKey: 'D-nopic' });
  assert.match(picked.reply, /Picked received_170315560922491\.jpeg/);
});
