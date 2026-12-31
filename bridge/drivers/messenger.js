import { closeContext, getPage } from '../browser.js';
import { defaultDataDir } from '../lib.js';

const MESSENGER_HOME = 'https://www.messenger.com/';

const COMPOSER_SELECTORS = [
  'div[contenteditable="true"][role="textbox"]',
  'div[aria-label*="Message" i][contenteditable="true"]',
  'div[aria-label="Message"]',
  'p[contenteditable="true"]',
  '[data-lexical-editor="true"]',
  'div[contenteditable="true"]',
];

const LOGIN_SELECTORS = [
  'input[name="email"]',
  'input[name="pass"]',
  'input[type="password"]',
  'button:has-text("Log in")',
  'button:has-text("Log In")',
];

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

export function createMessengerDriver({ dataDir = defaultDataDir() } = {}) {
  return {
    async send({ to, body }) {
      const page = await getPage('messenger', { dataDir });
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

      await composer.click();
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.insertText(body);
      await page.waitForTimeout(500);

      // Messenger sends on Enter by default.
      await page.keyboard.press('Enter');

      try {
        await page.waitForTimeout(2500);
        const snippet = body.slice(0, 60);
        const seen = await page
          .getByText(snippet, { exact: false })
          .count()
          .catch(() => 0);
        if (seen > 0) {
          return { channel: 'messenger', verified: true };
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
