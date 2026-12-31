import { closeContext, getPage } from '../browser.js';
import { defaultDataDir } from '../lib.js';

const TEXTNOW_URL = 'https://www.textnow.com/messaging';

// TextNow changes its web layout from time to time. These selectors cover the
// common names first, then fall back to visible text and standard fields.
const NEW_MESSAGE_SELECTORS = [
  'button[aria-label="New Message"]',
  'button[aria-label="New message"]',
  'button:has-text("New Message")',
  'button:has-text("New message")',
  '[data-testid="new-message"]',
  'button:has-text("New chat")',
];

const RECIPIENT_SELECTORS = [
  'input[placeholder*="name or number" i]',
  'input[placeholder*="phone" i]',
  'input[placeholder*="search" i]',
  'input[aria-label*="To" i]',
  'input[name="recipient"]',
  'input[type="tel"]',
  '[data-testid="new-message-recipient"]',
];

const RESULT_SELECTORS = [
  '[role="option"]',
  '[data-testid*="contact"]',
  '.contact-list-item',
  'li[role="option"]',
];

const COMPOSER_SELECTORS = [
  'textarea[placeholder*="message" i]',
  'textarea[aria-label*="message" i]',
  'textarea[data-testid*="message"]',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
  '[contenteditable="true"]',
];

const SEND_BUTTON_SELECTORS = [
  'button[aria-label*="Send" i]',
  'button:has-text("Send")',
  '[data-testid="send-message"]',
];

const LOGIN_SELECTORS = [
  'input[type="email"]',
  'input[name="username"]',
  'input[name="password"]',
  'button:has-text("Log in")',
  'button:has-text("Sign in")',
];

function notSignedInError() {
  return new Error(
    'Not signed in to TextNow on this PC. Run login-bridge.cmd once, sign in, then try again.',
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

export function createTextNowDriver({ dataDir = defaultDataDir() } = {}) {
  return {
    async send({ to, body }) {
      const page = await getPage('textnow', { dataDir });
      const timeout = 45000;
      page.setDefaultTimeout(timeout);

      try {
        await page.goto(TEXTNOW_URL, {
          waitUntil: 'domcontentloaded',
          timeout,
        });
      } catch (error) {
        throw new Error(`Could not open TextNow: ${error?.message ?? error}`);
      }
      await page.waitForTimeout(2500);

      const url = page.url().toLowerCase();
      const hasNewMessage = await anyVisible(page, NEW_MESSAGE_SELECTORS, 2500);
      const hasComposer = await anyVisible(page, COMPOSER_SELECTORS, 500);
      if (
        url.includes('/login') ||
        (!hasNewMessage &&
          !hasComposer &&
          (await anyVisible(page, LOGIN_SELECTORS, 800)))
      ) {
        throw notSignedInError();
      }

      if (hasNewMessage) {
        await hasNewMessage.click();
        await page.waitForTimeout(1000);
      }

      let recipient = await firstVisible(page, RECIPIENT_SELECTORS, 4000);
      if (!recipient) {
        // Some layouts open a blank conversation directly with a composer.
        if (!(await anyVisible(page, COMPOSER_SELECTORS, 800))) {
          throw new Error(
            'Could not find the TextNow new message box. TextNow may have changed its page layout.',
          );
        }
      } else {
        await recipient.click();
        await recipient.fill(to.phone);
        await page.waitForTimeout(1500);
        const result = await firstVisible(page, RESULT_SELECTORS, 1500);
        if (result) {
          await result.click().catch(() => {});
        } else {
          await page.keyboard.press('Enter').catch(() => {});
        }
        await page.waitForTimeout(1500);
        recipient = await firstVisible(page, RECIPIENT_SELECTORS, 800);
      }

      const composer = await firstVisible(page, COMPOSER_SELECTORS, 6000);
      if (!composer) {
        throw new Error(
          'Could not open the TextNow message box after choosing the number. Check that the number is valid.',
        );
      }

      await composer.click();
      const tagName = await composer.evaluate((element) =>
        element.tagName.toLowerCase(),
      );
      if (tagName === 'textarea' || tagName === 'input') {
        await composer.fill(body);
      } else {
        await page.keyboard.insertText(body);
      }
      await page.waitForTimeout(400);

      let clickedSend = false;
      const sendButton = await firstVisible(page, SEND_BUTTON_SELECTORS, 1000);
      if (sendButton) {
        await sendButton.click();
        clickedSend = true;
      } else {
        await page.keyboard.press('Enter');
        clickedSend = true;
      }
      if (!clickedSend) {
        throw new Error('TextNow send button was not found.');
      }

      // After the click, an error is uncertain: the message may already be
      // out. The bridge records the request id so it is never sent twice.
      try {
        await page.waitForTimeout(2500);
        const snippet = body.slice(0, 60);
        const seen = await page
          .getByText(snippet, { exact: false })
          .count()
          .catch(() => 0);
        if (seen > 0) {
          return { channel: 'textnow', verified: true };
        }
        await page.waitForTimeout(2000);
        const seenLater = await page
          .getByText(snippet, { exact: false })
          .count()
          .catch(() => 0);
        if (seenLater > 0) {
          return { channel: 'textnow', verified: true };
        }
        const error = new Error(
          'TextNow accepted the send click, but the message was not seen in the chat. Check TextNow on the PC.',
        );
        error.uncertain = true;
        throw error;
      } catch (error) {
        if (error?.uncertain) {
          throw error;
        }
        const wrapped = new Error(
          `TextNow may have sent the message, but it could not be verified: ${error?.message ?? error}`,
        );
        wrapped.uncertain = true;
        throw wrapped;
      }
    },
    close() {
      return closeContext('textnow');
    },
  };
}
