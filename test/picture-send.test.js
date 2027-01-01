import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { createDrivePictureService } from '../src/drive-pictures.js';
import { createMediaStore } from '../src/media-store.js';
import { createMessagingService } from '../src/messaging.js';
import {
  MAX_PICTURE_BYTES,
  parsePictureSendRequest,
} from '../src/picture-send.js';
import {
  createSlackPictureService,
  findSlackPicture,
} from '../src/slack-pictures.js';
import { createStateStore } from '../src/state-store.js';
import { parseWebPictureQuestion } from '../src/web-pictures.js';
import { TELEPHONY_SOURCE } from '../src/webhook.js';

const silentLogger = { error() {}, warn() {}, log() {} };
const SIGNING_SECRET = 'test-signing-secret';
const MIKE = { source: 'slack', isDm: true, userId: 'UCPJ17CKW' };
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

const aliases = [
  {
    value: 'Jeff Andrews',
    synonyms: ['Jeff Andrews', 'Jeff', 'brother', 'my brother'],
  },
];

function fakeGoogle() {
  return {
    configured: true,
    async listContactDirectory() {
      return [
        {
          resourceName: 'people/c123456',
          names: [{ displayName: 'Jeff Andrews' }],
          phoneNumbers: [{ value: '+16306963304' }],
        },
      ];
    },
  };
}

function fakeBridge({ sendImpl } = {}) {
  const calls = { send: [] };
  return {
    configured: true,
    calls,
    async send(payload) {
      calls.send.push(payload);
      if (sendImpl) {
        return sendImpl(payload, calls.send.length);
      }
      return { ok: true, sent: true, duplicate: false };
    },
    async status() {
      return { found: true, status: 'sent', sent: true };
    },
  };
}

function makeService({
  bridge = fakeBridge(),
  store = createStateStore(),
  mediaStore = createMediaStore(),
  pictureResolver,
  slackPictureResolver,
  now,
} = {}) {
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store,
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore,
    publicBaseUrl: 'https://bot.example',
    ...(pictureResolver ? { pictureResolver } : {}),
    ...(slackPictureResolver ? { slackPictureResolver } : {}),
    logger: silentLogger,
    contactTimeoutMs: 500,
    bridgeTimeoutMs: 500,
    ...(now ? { now } : {}),
  });
  return { messaging, bridge, store, mediaStore };
}

async function saveJeffLink(messaging, key = 'D-seed') {
  await messaging.handle('message Jeff on Messenger saying hello', {
    conversationKey: key,
    ...MIKE,
  });
  const saved = await messaging.handle('https://www.messenger.com/t/12345', {
    conversationKey: key,
    ...MIKE,
  });
  assert.match(saved.reply, /Sent to Jeff Andrews on Messenger/);
}

test('picture send parser finds named recipients and picture people only', () => {
  const first = parsePictureSendRequest(
    'send this picture to Jeff on Messenger',
  );
  assert.equal(first.matched, true);
  assert.equal(first.recipient, 'Jeff');
  assert.equal(first.channel, 'messenger');
  assert.equal(first.picturePerson, '');

  const second = parsePictureSendRequest('send Jeff this picture on Messenger');
  assert.equal(second.matched, true);
  assert.equal(second.recipient, 'Jeff');

  const of = parsePictureSendRequest(
    'send the picture of Hailey to Jeff on Messenger',
  );
  assert.equal(of.matched, true);
  assert.equal(of.recipient, 'Jeff');
  assert.equal(of.picturePerson, 'Hailey');
  assert.equal(of.channel, 'messenger');

  const possessive = parsePictureSendRequest("send Hailey's picture to Jeff");
  assert.equal(possessive.matched, true);
  assert.equal(possessive.recipient, 'Jeff');
  assert.equal(possessive.picturePerson, 'Hailey');

  const caption = parsePictureSendRequest(
    'send Jeff this picture saying look at this',
  );
  assert.equal(caption.matched, true);
  assert.equal(caption.body, 'look at this');

  for (const text of [
    'Send the bee bop picture to jeff',
    'I want you to send the bee bop picture to jeff',
    'Send the bee bop picture to Jeff on Messenger',
    'Send Jeff the bee bop picture on Messenger',
  ]) {
    const named = parsePictureSendRequest(text);
    assert.equal(named.matched, true, text);
    assert.equal(named.recipient.toLowerCase(), 'jeff', text);
    assert.equal(named.pictureName, 'bee bop', text);
  }
  assert.equal(
    parsePictureSendRequest('Send the bee bop picture to Jeff on Messenger')
      .channel,
    'messenger',
  );
  assert.equal(parseWebPictureQuestion('Send the bee bop picture to jeff').matched, false);

  for (const text of [
    'show me pictures of Hailey',
    'send Jeff a message on messenger',
    'send me this picture to Jeff',
    'send this picture on messenger',
    'what is this picture',
    'send a picture to me',
  ]) {
    assert.equal(parsePictureSendRequest(text).matched, false, text);
  }
});

test('Mike sends a picture to Jeff in his Slack DM with no yes step and a short-lived URL', async () => {
  const { messaging, bridge, mediaStore } = makeService();
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const result = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'D-pic',
      ...MIKE,
      picture: {
        bytes: PNG_BYTES,
        filename: 'photo.png',
        contentType: 'image/png',
      },
    },
  );
  assert.match(result.reply, /^Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  const payload = bridge.calls.send[0];
  assert.equal(payload.channel, 'messenger');
  assert.equal(payload.to.chatUrl, 'https://www.messenger.com/t/12345');
  assert.match(payload.attachment.url, /^https:\/\/bot\.example\/media\/[\w-]+\/photo\.png$/);
  assert.equal(payload.attachment.filename, 'photo.png');
  assert.equal(payload.attachment.contentType, 'image/png');
  const token = payload.attachment.url.split('/media/')[1].split('/')[0];
  assert.deepEqual(mediaStore.get(token).bytes, PNG_BYTES);
  assert.equal(messaging.isPending('D-pic'), false);
});

test('a picture send with no saved link asks once, saves the link, then sends at once', async () => {
  const { messaging, bridge } = makeService();
  const asked = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'D-linkpic',
      ...MIKE,
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.match(asked.reply, /I do not have a Messenger chat link saved for Jeff Andrews/);
  assert.equal(bridge.calls.send.length, 0);

  const saved = await messaging.handle('https://www.messenger.com/t/12345', {
    conversationKey: 'D-linkpic',
    ...MIKE,
  });
  assert.match(saved.reply, /Saved the Messenger link for Jeff Andrews/);
  assert.match(saved.reply, /Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.match(bridge.calls.send[0].attachment.url, /\/media\//);
});

test('the picture of a named person goes to the named recipient only', async () => {
  const askedPeople = [];
  const { messaging, bridge } = makeService({
    pictureResolver: async (person) => {
      askedPeople.push(person);
      if (person !== 'Hailey') {
        return {
          ok: false,
          error: `I could not find a Google Drive folder named "${person}"`,
        };
      }
      return {
        ok: true,
        bytes: PNG_BYTES,
        filename: 'hailey.png',
        contentType: 'image/png',
      };
    },
  });
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const sent = await messaging.handle(
    'send the picture of Hailey to Jeff on Messenger',
    { conversationKey: 'D-of', ...MIKE },
  );
  assert.deepEqual(askedPeople, ['Hailey']);
  assert.match(sent.reply, /^Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].to.name, 'Jeff Andrews');
  assert.match(bridge.calls.send[0].attachment.url, /\/media\/.+\/hailey\.png$/);

  const missing = await messaging.handle(
    'send the picture of Nobody to Jeff on Messenger',
    {
      conversationKey: 'D-of-missing',
      ...MIKE,
    },
  );
  assert.match(missing.reply, /The picture was not sent\./);
  assert.equal(bridge.calls.send.length, 1);
});

test('no picture is sent without a named recipient, a real picture, or a Messenger channel', async () => {
  const { messaging, bridge } = makeService();
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const noRecipient = await messaging.handle(
    'send this picture to me on Messenger',
    {
      conversationKey: 'D-none',
      ...MIKE,
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.equal(noRecipient.handled, false);
  assert.equal(bridge.calls.send.length, 0);

  const unknown = await messaging.handle(
    'send this picture to Nobody on Messenger',
    {
      conversationKey: 'D-unknown',
      ...MIKE,
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.match(unknown.reply, /I do not have a saved contact named "Nobody"/);
  assert.equal(bridge.calls.send.length, 0);

  const noPicture = await messaging.handle(
    'send this picture to Jeff on Messenger',
    { conversationKey: 'D-nopic', ...MIKE },
  );
  assert.match(noPicture.reply, /The picture was not sent\./);
  assert.equal(bridge.calls.send.length, 0);

  const tooBig = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'D-big',
      ...MIKE,
      picture: {
        bytes: Buffer.alloc(MAX_PICTURE_BYTES + 1, 1),
        filename: 'big.png',
      },
    },
  );
  assert.match(tooBig.reply, /too big/);
  assert.match(tooBig.reply, /The picture was not sent\./);
  assert.equal(bridge.calls.send.length, 0);

  const notPicture = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'D-txt',
      ...MIKE,
      picture: { bytes: Buffer.from('hello'), filename: 'photo.txt' },
    },
  );
  assert.match(notPicture.reply, /not a jpg, png, gif, webp, or bmp picture/);
  assert.equal(bridge.calls.send.length, 0);

  const textnow = await messaging.handle(
    'send this picture to Jeff on textnow',
    {
      conversationKey: 'D-textnow',
      ...MIKE,
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.match(textnow.reply, /I can only send pictures on Messenger/);
  assert.equal(bridge.calls.send.length, 0);
});

test('a bridge picture failure says plainly it was not sent and never retries on its own', async () => {
  const { messaging, bridge } = makeService({
    bridge: fakeBridge({
      sendImpl: async (payload) =>
        payload.attachment
          ? {
              ok: false,
              sent: false,
              error:
                'Could not find the Messenger photo button. The picture was not sent.',
            }
          : { ok: true, sent: true, duplicate: false },
    }),
  });
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const failed = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'D-fail',
      ...MIKE,
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.match(failed.reply, /The picture was not sent/);
  assert.match(failed.reply, /Messenger photo button/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(bridge.calls.send.length, 1);
});

test('a picture send outside Mike Slack DM keeps the yes step and shows the picture', async () => {
  const { messaging, bridge } = makeService();
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const asked = await messaging.handle(
    'send this picture to Jeff on Messenger',
    {
      conversationKey: 'C-1',
      source: 'slack',
      isDm: false,
      userId: 'U1',
      picture: { bytes: PNG_BYTES, filename: 'photo.png' },
    },
  );
  assert.match(asked.reply, /Send this picture to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await messaging.handle('yes', {
    conversationKey: 'C-1',
    source: 'slack',
    isDm: false,
    userId: 'U1',
  });
  assert.match(sent.reply, /Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
});

test('Drive picture lookup returns the newest real picture for a named person', async () => {
  const service = createDrivePictureService({
    google: {
      configured: true,
      async listDriveFolder({ folder }) {
        if (folder !== 'Hailey') {
          return null;
        }
        return {
          folder: { name: 'Hailey' },
          files: [
            {
              id: 'file-1',
              name: 'hailey.png',
              mimeType: 'image/png',
              modifiedTime: '2026-12-30T10:00:00Z',
              size: String(PNG_BYTES.length),
            },
          ],
        };
      },
      async downloadDriveFile() {
        return { bytes: PNG_BYTES };
      },
    },
    logger: silentLogger,
  });
  const found = await service.findPicture('Hailey');
  assert.equal(found.ok, true);
  assert.deepEqual(found.bytes, PNG_BYTES);
  assert.equal(found.filename, 'hailey.png');
  assert.equal(found.contentType, 'image/png');

  const missing = await service.findPicture('Nobody');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /could not find a Google Drive folder named "Nobody"/);
});

test('the media route serves a hosted picture until it expires', async (t) => {
  let current = 1000;
  const mediaStore = createMediaStore({
    ttlMs: 1000,
    now: () => current,
  });
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return ''; } },
    postMessage: async () => {},
    mediaStore,
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const put = mediaStore.put({
    bytes: PNG_BYTES,
    filename: 'photo.png',
    contentType: 'image/png',
  });
  const first = await fetch(`${baseUrl}${put.path}`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/png');
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), PNG_BYTES);

  current += 2000;
  const expired = await fetch(`${baseUrl}${put.path}`);
  assert.equal(expired.status, 404);
  assert.match(await expired.text(), /expired/);
});

test('the bridge update routes publish the bridge version, manifest, and files', async (t) => {
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return ''; } },
    postMessage: async () => {},
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const version = await (await fetch(`${baseUrl}/bridge/version`)).json();
  assert.equal(version.version, '1.10.0');

  const manifest = await (await fetch(`${baseUrl}/bridge/manifest`)).json();
  assert.equal(manifest.version, '1.10.0');
  assert.ok(manifest.files.some((file) => file.path === 'pc-actions.js'));
  const lib = manifest.files.find((file) => file.path === 'lib.js');
  assert.ok(lib);
  assert.match(lib.sha256, /^[0-9a-f]{64}$/);
  const file = await fetch(`${baseUrl}${lib.url}`);
  assert.equal(file.status, 200);
  assert.match(await file.text(), /BRIDGE_VERSION = '1\.10\.0'/);

  // Every file link in the manifest must work. The updater uses these links.
  for (const item of manifest.files) {
    const response = await fetch(`${baseUrl}${item.url}`);
    assert.equal(response.status, 200, item.path);
    const text = await response.text();
    const digest = createHash('sha256').update(text).digest('hex');
    assert.equal(digest, item.sha256, item.path);
  }
  const startBridge = manifest.files.find((item) => item.path === 'start-bridge.cmd');
  assert.ok(startBridge);
  assert.match(
    await (await fetch(`${baseUrl}${startBridge.url}`)).text(),
    /call npm start/,
  );

  const denied = await fetch(
    `${baseUrl}/bridge/file?path=${encodeURIComponent('../.env')}`,
  );
  assert.equal(denied.status, 404);

  const cmd = await fetch(`${baseUrl}/bridge/UPDATE-BRIDGE.cmd`);
  assert.equal(cmd.status, 200);
  const cmdText = await cmd.text();
  assert.match(cmdText, /\/bridge\/file\?path=update-bridge\.js/);
  assert.doesNotMatch(cmdText, /\/bridge\/files\//);
  const updaterLink = cmdText.match(/https:\/\/\S+?update-bridge\.js/)[0];
  const updaterResponse = await fetch(updaterLink.replace('https://slack-bot-luu5.onrender.com', baseUrl));
  assert.equal(updaterResponse.status, 200);
  assert.match(await updaterResponse.text(), /updateBridge/);
  assert.ok(cmdText.indexOf('node update-bridge.js') < cmdText.indexOf('call start-bridge.cmd'));

  // The old v1.19.0 cmd file used /bridge/files/update-bridge.js. That link
  // must keep working for copies already on the PC.
  const oldLink = await fetch(`${baseUrl}/bridge/files/update-bridge.js`);
  assert.equal(oldLink.status, 200);
  assert.match(await oldLink.text(), /updateBridge/);
  assert.equal((await fetch(`${baseUrl}/bridge/files/.env`)).status, 404);
});

test('Slack DM picture attachment is downloaded and sent to Jeff on Messenger', async (t) => {
  const bridge = fakeBridge();
  const mediaStore = createMediaStore();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore,
    publicBaseUrl: 'https://bot.example',
    logger: silentLogger,
  });
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const posted = [];
  const downloaded = [];
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Dialogflow answer.'; } },
    ai: { async generateReply() { throw new Error('AI must not answer a picture send.'); } },
    google: fakeGoogle(),
    messaging,
    mediaStore,
    downloadFile: async (file) => {
      downloaded.push(file);
      return PNG_BYTES;
    },
    postMessage: async (message) => posted.push(message),
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev-picture-1',
    event: {
      type: 'message',
      subtype: 'file_share',
      channel_type: 'im',
      channel: 'D-pic-slack',
      user: 'UCPJ17CKW',
      text: 'send this picture to Jeff on Messenger',
      ts: '1700000000.000300',
      files: [
        {
          mimetype: 'image/png',
          name: 'photo.png',
          title: 'photo.png',
          size: PNG_BYTES.length,
          url_private: 'https://files.slack.com/files-pri/T1-F1/photo.png',
        },
      ],
    },
  });
  const signature =
    'v0=' +
    createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest('hex');
  const response = await fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature,
    },
    body: rawBody,
  });
  assert.equal(response.status, 200);
  await app.locals.waitForIdle();

  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].mimetype, 'image/png');
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(bridge.calls.send[0].to.name, 'Jeff Andrews');
  assert.match(bridge.calls.send[0].attachment.url, /^https:\/\/bot\.example\/media\//);
  assert.equal(posted.at(-1).text, 'Sent the picture to Jeff Andrews on Messenger.');
});

test('the phone webhook routes picture sends through the same Messenger path', async (t) => {
  const bridge = fakeBridge();
  const askedPeople = [];
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore: createMediaStore(),
    publicBaseUrl: 'https://bot.example',
    pictureResolver: async (person) => {
      askedPeople.push(person);
      return {
        ok: true,
        bytes: PNG_BYTES,
        filename: 'hailey.png',
        contentType: 'image/png',
      };
    },
    logger: silentLogger,
  });
  await saveJeffLink(messaging);
  bridge.calls.send.length = 0;

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Dialogflow answer.'; } },
    ai: { async generateReply() { throw new Error('AI must not answer a picture send.'); } },
    google: fakeGoogle(),
    messaging,
    dialogflowWebhookToken: 'webhook-token',
    postMessage: async () => {},
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const session = 'projects/slack-bot-518722/agent/sessions/call-pic';
  const call = async (queryText) => {
    const response = await fetch(`${baseUrl}/dialogflow-webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': 'webhook-token',
      },
      body: JSON.stringify({
        session,
        originalDetectIntentRequest: { source: TELEPHONY_SOURCE },
        queryResult: { queryText },
      }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  const asked = await call('send the picture of Hailey to Jeff');
  assert.deepEqual(askedPeople, ['Hailey']);
  assert.match(asked.fulfillmentText, /Send this picture to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await call('yes');
  assert.match(sent.fulfillmentText, /Sent the picture to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 1);
  assert.match(bridge.calls.send[0].attachment.url, /\/media\/.+\/hailey\.png$/);
});

test('Slack chat picture lookup picks the newest matching file and ignores the stock whale photo', async () => {
  const files = [
    {
      id: 'F0D1GBS4EM7',
      name: 'Mike_Harcourt_Tillicum_and_Bee_Bop_Beluga_at_the_Vancouver_A.webp',
      title:
        'Mike Harcourt, Tillicum and Bee Bop Beluga at the Vancouver Aquarium',
      mimetype: 'image/webp',
      created: 1798766031,
      size: 33850,
      ims: ['D0B2JMUH43B'],
      url_private: 'https://files.slack.com/files-pri/T1-Fwhale/whale.webp',
    },
    {
      id: 'F0D18ESFTEH',
      name: 'beebop_picture.png',
      title: 'beebop_picture.png',
      mimetype: 'image/png',
      created: 1798754731,
      size: 1162159,
      ims: ['D0B2JMUH43B'],
      url_private: 'https://files.slack.com/files-pri/T1-Fpic/beebop_picture.png',
    },
    {
      id: 'F0D1E6M9MS6',
      name: 'beebop_manly.png',
      title: 'beebop_manly.png',
      mimetype: 'image/png',
      created: 1798764271,
      size: 1107887,
      ims: ['D0B2JMUH43B'],
      url_private: 'https://files.slack.com/files-pri/T1-F1/beebop_manly.png',
    },
    {
      id: 'F0D188S8VEX',
      name: 'Screenshot_20261230-131224_System UI.png',
      title: 'Screenshot_20261230-131224_System UI.png',
      mimetype: 'image/png',
      created: 1798766139,
      size: 2524953,
      ims: ['D0B2JMUH43B'],
      url_private: 'https://files.slack.com/files-pri/T1-Fshot/shot.png',
    },
  ];

  const best = findSlackPicture(files, 'Bee Bop', { channel: 'D0B2JMUH43B' });
  assert.equal(best.ok, true);
  assert.equal(best.file.id, 'F0D1E6M9MS6');
  assert.equal(best.file.name, 'beebop_manly.png');
  assert.doesNotMatch(best.file.name, /Mike_Harcourt_Bee_Bop/i);

  const downloaded = [];
  const service = createSlackPictureService({
    listFiles: async () => files,
    downloadFile: async (file) => {
      downloaded.push(file.id);
      return PNG_BYTES;
    },
    logger: silentLogger,
  });
  const found = await service.findPicture('Bee Bop', {
    channel: 'D0B2JMUH43B',
  });
  assert.equal(found.ok, true);
  assert.deepEqual(found.bytes, PNG_BYTES);
  assert.equal(found.filename, 'beebop_manly.png');
  assert.equal(found.contentType, 'image/png');
  assert.equal(found.file.id, 'F0D1E6M9MS6');
  assert.deepEqual(downloaded, ['F0D1E6M9MS6']);

  const missing = await service.findPicture('Unicorn', {
    channel: 'D0B2JMUH43B',
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /looked for a picture named "Unicorn"/);
  assert.match(missing.error, /found no match/);
  assert.match(missing.error, /Recent pictures I found:/);
  assert.match(missing.error, /beebop_manly\.png/);
  assert.deepEqual(downloaded, ['F0D1E6M9MS6']);
});

test('both bee bop send shapes go straight to Messenger with the chat picture and no yes step', async () => {
  const asked = [];
  const { messaging, bridge } = makeService({
    slackPictureResolver: async (name, options) => {
      asked.push({ name, channel: options.channel });
      return {
        ok: true,
        bytes: PNG_BYTES,
        filename: 'beebop_manly.png',
        contentType: 'image/png',
        file: { id: 'F0D1E6M9MS6', name: 'beebop_manly.png' },
      };
    },
  });
  await saveJeffLink(messaging, 'D-bee-seed');
  bridge.calls.send.length = 0;

  const first = await messaging.handle('Send the bee bop picture to jeff', {
    conversationKey: 'D-bee-1',
    ...MIKE,
  });
  assert.match(first.reply, /^Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(bridge.calls.send[0].to.name, 'Jeff Andrews');
  assert.equal(bridge.calls.send[0].attachment.filename, 'beebop_manly.png');
  assert.match(bridge.calls.send[0].attachment.url, /\/media\/.+\/beebop_manly\.png$/);
  assert.equal(messaging.isPending('D-bee-1'), false);

  const second = await messaging.handle(
    'I want you to send the bee bop picture to jeff',
    { conversationKey: 'D-bee-2', ...MIKE },
  );
  assert.match(second.reply, /^Sent the picture to Jeff Andrews on Messenger\./);
  assert.equal(bridge.calls.send.length, 2);
  assert.equal(messaging.isPending('D-bee-2'), false);
  assert.deepEqual(asked, [
    { name: 'bee bop', channel: 'D-bee-1' },
    { name: 'bee bop', channel: 'D-bee-2' },
  ]);
});

test('a missing named chat picture says what it looked for and what it found, and sends nothing', async () => {
  const { messaging, bridge } = makeService({
    slackPictureResolver: async () => ({
      ok: false,
      error:
        'I looked for a picture named "Unicorn" in your Slack chat, but I found no match. Recent pictures I found: beebop_manly.png, beebop_picture.png.',
    }),
  });
  await saveJeffLink(messaging, 'D-miss-seed');
  bridge.calls.send.length = 0;

  const result = await messaging.handle('Send the unicorn picture to jeff', {
    conversationKey: 'D-miss',
    ...MIKE,
  });
  assert.match(result.reply, /looked for a picture named "Unicorn"/);
  assert.match(result.reply, /Recent pictures I found: beebop_manly\.png/);
  assert.match(result.reply, /The picture was not sent\./);
  assert.equal(bridge.calls.send.length, 0);
});

test('Slack DM picture-send messages skip the web photo path and never send a stock photo', async (t) => {
  let webCalls = 0;
  let missing = false;
  const bridge = fakeBridge();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore: createMediaStore(),
    publicBaseUrl: 'https://bot.example',
    slackPictureResolver: async (name) => {
      if (missing) {
        return {
          ok: false,
          error: `I looked for a picture named "${name}" in your Slack chat, but I found no match. Recent pictures I found: beebop_manly.png.`,
        };
      }
      return {
        ok: true,
        bytes: PNG_BYTES,
        filename: 'beebop_manly.png',
        contentType: 'image/png',
      };
    },
    logger: silentLogger,
  });
  await saveJeffLink(messaging, 'D-stock-seed');
  bridge.calls.send.length = 0;
  const posted = [];
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Dialogflow answer.'; } },
    ai: { async generateReply() { throw new Error('AI must not answer a picture send.'); } },
    google: fakeGoogle(),
    messaging,
    mediaStore: createMediaStore(),
    pictureService: { async handle() { return { handled: false, reply: '' }; } },
    webPictureService: {
      async handle() {
        webCalls += 1;
        return {
          handled: true,
          reply: 'Mike Harcourt, Tillicum and Bee Bop Beluga, photo from Openverse.',
          image: {
            filename: 'whale.webp',
            bytes: PNG_BYTES,
            contentType: 'image/webp',
          },
        };
      },
    },
    downloadFile: async () => PNG_BYTES,
    postMessage: async (message) => posted.push(message),
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const sendDm = async (text, eventId) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: 'event_callback',
      team_id: 'T1',
      event_id: eventId,
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D0B2JMUH43B',
        user: 'UCPJ17CKW',
        text,
        ts: '1700000000.000500',
      },
    });
    const signature =
      'v0=' +
      createHmac('sha256', SIGNING_SECRET)
        .update(`v0:${timestamp}:${rawBody}`)
        .digest('hex');
    const response = await fetch(`${baseUrl}/slack/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signature,
      },
      body: rawBody,
    });
    assert.equal(response.status, 200);
    await app.locals.waitForIdle();
  };

  await sendDm('Send the bee bop picture to jeff', 'Ev-bee-routing-1');
  assert.equal(webCalls, 0);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].attachment.filename, 'beebop_manly.png');
  assert.equal(posted.at(-1).text, 'Sent the picture to Jeff Andrews on Messenger.');

  await sendDm(
    'I want you to send the bee bop picture to jeff',
    'Ev-bee-routing-2',
  );
  assert.equal(webCalls, 0);
  assert.equal(bridge.calls.send.length, 2);
  assert.equal(posted.at(-1).text, 'Sent the picture to Jeff Andrews on Messenger.');

  missing = true;
  await sendDm('Send the unicorn picture to jeff', 'Ev-bee-routing-3');
  assert.equal(webCalls, 0);
  assert.equal(bridge.calls.send.length, 2);
  assert.match(posted.at(-1).text, /looked for a picture named "unicorn"/);
  assert.match(posted.at(-1).text, /beebop_manly\.png/);
  assert.match(posted.at(-1).text, /The picture was not sent\./);
});

test('the phone webhook resolves a named chat picture and still asks yes first', async (t) => {
  const asked = [];
  const bridge = fakeBridge();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore: createMediaStore(),
    publicBaseUrl: 'https://bot.example',
    slackPictureResolver: async (name, options) => {
      asked.push({ name, channel: options.channel });
      return {
        ok: true,
        bytes: PNG_BYTES,
        filename: 'beebop_manly.png',
        contentType: 'image/png',
      };
    },
    logger: silentLogger,
  });
  await saveJeffLink(messaging, 'D-phone-seed');
  bridge.calls.send.length = 0;

  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Dialogflow answer.'; } },
    ai: { async generateReply() { throw new Error('AI must not answer a picture send.'); } },
    google: fakeGoogle(),
    messaging,
    dialogflowWebhookToken: 'webhook-token',
    postMessage: async () => {},
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const session = 'projects/slack-bot-518722/agent/sessions/call-bee';
  const call = async (queryText) => {
    const response = await fetch(`${baseUrl}/dialogflow-webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': 'webhook-token',
      },
      body: JSON.stringify({
        session,
        originalDetectIntentRequest: { source: TELEPHONY_SOURCE },
        queryResult: { queryText },
      }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  const askedReply = await call('send the bee bop picture to Jeff');
  assert.deepEqual(asked, [{ name: 'bee bop', channel: '' }]);
  assert.match(askedReply.fulfillmentText, /Send this picture to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 0);

  const sent = await call('yes');
  assert.match(sent.fulfillmentText, /Sent the picture to Jeff Andrews on Messenger/);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].attachment.filename, 'beebop_manly.png');
});

test('follow-up picture phrases use the BigQuery chat log and bot posted files', async (t) => {
  const bridge = fakeBridge();
  const messaging = createMessagingService({
    google: fakeGoogle(),
    contactAliases: async () => aliases,
    store: createStateStore(),
    bridge,
    ownerSlackUserId: 'UCPJ17CKW',
    mediaStore: createMediaStore(),
    publicBaseUrl: 'https://bot.example',
    pictureResolver: async () => ({
      ok: false,
      error: 'I could not find a Google Drive folder named "Bee Bop".',
    }),
    slackPictureResolver: async (name) => {
      if (/bee\s?bop/i.test(name)) {
        return {
          ok: true,
          bytes: PNG_BYTES,
          filename: 'beebop_manly.png',
          contentType: 'image/png',
          file: { id: 'F0D1E6M9MS6', name: 'beebop_manly.png' },
        };
      }
      return { ok: false, error: `I looked for a picture named "${name}" but found no match.` };
    },
    logger: silentLogger,
  });
  await saveJeffLink(messaging, 'D-memory-seed');
  bridge.calls.send.length = 0;
  let historyLoads = 0;
  const posted = [];
  let webCalls = 0;
  const app = createApp({
    signingSecret: SIGNING_SECRET,
    dialogflow: { async detectIntent() { return 'Dialogflow answer.'; } },
    ai: { async generateReply() { throw new Error('AI must not answer a picture follow-up.'); } },
    google: fakeGoogle(),
    messaging,
    mediaStore: createMediaStore(),
    pictureService: { async handle() { return { handled: false, reply: '' }; } },
    webPictureService: {
      async handle() {
        webCalls += 1;
        return {
          handled: true,
          reply: 'Mike Harcourt, Tillicum and Bee Bop Beluga, photo from Openverse.',
          image: { filename: 'whale.webp', bytes: PNG_BYTES, contentType: 'image/webp' },
        };
      },
    },
    slackHistory: {
      async load() {
        historyLoads += 1;
        return {
          ok: true,
          rows: [
            {
              kind: 'chat',
              question: 'Send the bee bop picture to jeff',
              answer: 'The picture was not sent.',
            },
          ],
          files: [
            { fileName: 'beebop_picture.png', fileId: 'F0D18ESFTEH' },
            { fileName: 'beebop_manly.png', fileId: 'F0D1E6M9MS6' },
          ],
          context: 'Recent conversation with this user, oldest first:',
        };
      },
    },
    downloadFile: async () => PNG_BYTES,
    postMessage: async (message) => posted.push(message),
    logger: silentLogger,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const sendDm = async (text, eventId) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: 'event_callback',
      team_id: 'T1',
      event_id: eventId,
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D0B2JMUH43B',
        user: 'UCPJ17CKW',
        text,
        ts: '1700000000.000500',
      },
    });
    const signature =
      'v0=' +
      createHmac('sha256', SIGNING_SECRET)
        .update(`v0:${timestamp}:${rawBody}`)
        .digest('hex');
    const response = await fetch(`${baseUrl}/slack/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signature,
      },
      body: rawBody,
    });
    assert.equal(response.status, 200);
    await app.locals.waitForIdle();
  };

  for (const [index, text] of [
    "No it's already been made",
    'Nope the one from before',
    'It is in chat',
    'Send the picture of Bee Bop to Jeff',
  ].entries()) {
    await sendDm(text, `Ev-memory-${index}`);
    assert.equal(webCalls, 0, text);
    assert.equal(bridge.calls.send.length, index + 1, text);
    assert.equal(bridge.calls.send[index].channel, 'messenger', text);
    assert.equal(bridge.calls.send[index].to.name, 'Jeff Andrews', text);
    assert.equal(bridge.calls.send[index].attachment.filename, 'beebop_manly.png', text);
    assert.match(posted.at(-1).text, /^Sent the picture to Jeff Andrews on Messenger\./, text);
  }
  assert.ok(historyLoads > 0);
});

test("Mike's DM picture send sends at once with no yes prompt", async () => {
  const { messaging, bridge } = makeService({
    slackPictureResolver: async () => ({
      ok: true,
      bytes: PNG_BYTES,
      filename: 'beebop_manly.png',
      contentType: 'image/png',
    }),
  });
  await saveJeffLink(messaging, 'D-no-yes-seed');
  bridge.calls.send.length = 0;

  const result = await messaging.handle('Send the bee bop picture to Jeff', {
    conversationKey: 'D-no-yes',
    ...MIKE,
  });
  assert.match(result.reply, /^Sent the picture to Jeff Andrews on Messenger\./);
  assert.doesNotMatch(result.reply, /Reply yes|Send this picture/i);
  assert.equal(bridge.calls.send.length, 1);
  assert.equal(bridge.calls.send[0].channel, 'messenger');
  assert.equal(bridge.calls.send[0].attachment.filename, 'beebop_manly.png');
  assert.equal(messaging.isPending('D-no-yes'), false);
});
