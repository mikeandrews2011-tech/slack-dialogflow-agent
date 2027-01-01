import { closeContext, getPage } from '../browser.js';
import { defaultDataDir } from '../lib.js';

const MESSENGER_HOME = 'https://www.messenger.com/';

const COMPOSER_SELECTORS = [
  'div[contenteditable="true"][role="textbox"]',
  'div[aria-label*="Message" i][role="textbox"]',
  'div[aria-label*="Message" i][contenteditable="true"]',
  'div[aria-label="Message"]',
  'p[contenteditable="true"]',
  '[data-lexical-editor="true"]',
  'div[contenteditable="true"]',
  '[role="textbox"][contenteditable="true"]',
];

const LOGIN_SELECTORS = [
  'input[name="email"]',
  'input[name="pass"]',
  'input[type="password"]',
  'button:has-text("Log in")',
  'button:has-text("Log In")',
];

// One combined selector finds the hidden file input that Messenger creates
// after the photo or attachment button is clicked. It can be hidden, so wait
// for it to be attached, not visible.
const FILE_INPUT_SELECTOR =
  'input[type="file"][accept*="image" i], input[type="file"], input[accept*="image" i]';

const PHOTO_BUTTON_SELECTORS = [
  'button[aria-label*="Attach a photo" i]',
  'div[role="button"][aria-label*="Attach a photo" i]',
  '[aria-label*="Photo/Video" i]',
  'button[aria-label*="Attach" i]',
  'div[role="button"][aria-label*="Attach" i]',
  'button[aria-label*="Add photo" i]',
  'div[role="button"][aria-label*="Add photo" i]',
  'button[aria-label*="Photo" i]',
  'div[role="button"][aria-label*="Photo" i]',
  'button[aria-label*="paperclip" i]',
  'div[role="button"][aria-label*="paperclip" i]',
  'button:has-text("Photo")',
  'div[role="button"]:has-text("Photo")',
  '[data-testid*="photo" i]',
];

// Messenger sometimes opens a small menu after the attachment button. Click
// the Photo item to create the file input.
const PHOTO_MENU_SELECTORS = [
  '[role="menuitem"]:has-text("Photo")',
  '[role="menu"] [role="menuitem"]:has-text("Photo")',
  '[role="menu"] [role="button"]:has-text("Photo")',
  '[role="menu"] :text("Photo")',
  '[role="menuitem"]:has-text("image")',
  '[role="menu"] [role="button"]:has-text("image")',
];

const UPLOAD_INPUT_WAIT_MS = 10000;

function notSignedInError() {
  return new Error(
    'Not signed in to Messenger on this PC. Run login-bridge.cmd once, sign in, then try again.',
  );
}

async function firstVisible(page, selectors, timeout = 1200) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (await locator.isVisible({ timeout })) {
        return locator;
      }
    } catch {
      // try the next selector
    }
  }
  return null;
}

async function anyVisible(page, selectors, timeout = 600) {
  return Boolean(await firstVisible(page, selectors, timeout));
}

async function locatorAttached(locator, timeout) {
  if (!locator) {
    return false;
  }
  if (typeof locator.waitFor === 'function') {
    try {
      await locator.waitFor({ state: 'attached', timeout });
      return true;
    } catch {
      return false;
    }
  }
  if (typeof locator.count === 'function') {
    try {
      return (await locator.count()) > 0;
    } catch {
      return false;
    }
  }
  return true;
}

async function findFileInput(page, timeout) {
  let locator;
  try {
    locator = page.locator(FILE_INPUT_SELECTOR).first();
  } catch {
    return null;
  }
  return (await locatorAttached(locator, timeout)) ? locator : null;
}

export function createMessengerDriver({
  dataDir = defaultDataDir(),
  getPageImpl = getPage,
  uploadInputWaitMs = UPLOAD_INPUT_WAIT_MS,
} = {}) {
  return {
    async send({ to, body = '', attachment = null }) {
      const page = await getPageImpl('messenger', { dataDir });
      const timeout = 45000;
      page.setDefaultTimeout(timeout);

      try {
        await page.goto(to.chatUrl || MESSENGER_HOME, {
          waitUntil: 'domcontentloaded',
          timeout,
        });
      } catch (error) {
        throw new Error(
          `Could not open Messenger chat: ${error?.message ?? error}`,
        );
      }
      await page.waitForTimeout(3000);

      let composer = await firstVisible(page, COMPOSER_SELECTORS, 5000);
      const url = page.url().toLowerCase();
      if (
        !composer &&
        (url.includes('/login') ||
          (await anyVisible(page, LOGIN_SELECTORS, 1000)))
      ) {
        throw notSignedInError();
      }
      if (!composer) {
        throw new Error(
          'Could not find the Messenger message box. Check that the chat link opens the right conversation on this PC.',
        );
      }

      if (attachment?.path) {
        // Messenger often creates its hidden upload input only after the
        // photo or attachment button is clicked. Try to use an input that is
        // already in the page first, then open the button and wait for it.
        let input = await findFileInput(page, 1200);
        if (!input) {
          const photoButton = await firstVisible(
            page,
            PHOTO_BUTTON_SELECTORS,
            1200,
          );
          if (!photoButton) {
            throw new Error(
              'Could not find the Messenger photo button. The picture was not sent.',
            );
          }
          try {
            await photoButton.click();
          } catch (error) {
            throw new Error(
              `Could not click the Messenger photo button: ${error?.message ?? error}. The picture was not sent.`,
            );
          }
          input = await findFileInput(page, 1500);
          if (!input) {
            const menuItem = await firstVisible(
              page,
              PHOTO_MENU_SELECTORS,
              1200,
            );
            if (menuItem) {
              try {
                await menuItem.click();
              } catch (error) {
                throw new Error(
                  `Could not open the Messenger photo menu: ${error?.message ?? error}. The picture was not sent.`,
                );
              }
            }
            input = await findFileInput(page, uploadInputWaitMs);
          }
          if (!input) {
            throw new Error(
              'Could not find the Messenger picture upload input after opening the Messenger photo button. The picture was not sent.',
            );
          }
        }
        try {
          await input.setInputFiles(attachment.path);
        } catch (error) {
          throw new Error(
            `Could not attach the picture in Messenger: ${error?.message ?? error}. The picture was not sent.`,
          );
        }
        await page.waitForTimeout(2000);
      }

      const textBody = String(body ?? '').trim();
      if (textBody || !attachment?.path) {
        await composer.click();
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.insertText(textBody);
        await page.waitForTimeout(500);
      } else {
        await composer.click().catch(() => {});
      }

      // Messenger sends on Enter by default.
      await page.keyboard.press('Enter');

      try {
        await page.waitForTimeout(2500);
        const snippet = textBody.slice(0, 60);
        const seen = snippet
          ? await page
              .getByText(snippet, { exact: false })
              .count()
              .catch(() => 0)
          : 0;
        if (seen > 0) {
          return {
            channel: 'messenger',
            verified: true,
            ...(attachment?.path ? { picture: true } : {}),
          };
        }
        if (attachment?.path) {
          // With a picture and no caption there is no text to find. Check that
          // the composer accepted the send by looking for an empty message box
          // or a waiting picture preview that is gone.
          const draftText = await composer
            .innerText?.()
            .catch?.(() => '');
          const pendingInput = await page
            .locator('input[type="file"]')
            .first()
            .evaluate?.((node) => {
              const form = node.closest('form') ?? node.parentElement;
              return Boolean(form?.querySelector('img[src^="blob:"], img[src^="data:"]'));
            })
            .catch?.(() => false);
          if (!String(draftText ?? '').trim() && !pendingInput) {
            return { channel: 'messenger', verified: true, picture: true };
          }
          await page.waitForTimeout(2000);
          const draftLater = await composer
            .innerText?.()
            .catch?.(() => '');
          if (!String(draftLater ?? '').trim()) {
            return { channel: 'messenger', verified: true, picture: true };
          }
          const error = new Error(
            'Messenger accepted the Enter key, but the picture was not seen in the chat. Check Messenger on the PC.',
          );
          error.uncertain = true;
          throw error;
        }
        await page.waitForTimeout(2000);
        const seenLater = await page
          .getByText(snippet, { exact: false })
          .count()
          .catch(() => 0);
        if (seenLater > 0) {
          return { channel: 'messenger', verified: true };
        }
        const error = new Error(
          'Messenger accepted the Enter key, but the message was not seen in the chat. Check Messenger on the PC.',
        );
        error.uncertain = true;
        throw error;
      } catch (error) {
        if (error?.uncertain) {
          throw error;
        }
        const wrapped = new Error(
          `Messenger may have sent the message, but it could not be verified: ${error?.message ?? error}`,
        );
        wrapped.uncertain = true;
        throw wrapped;
      }
    },
    close() {
      return closeContext('messenger');
    },
  };
}
