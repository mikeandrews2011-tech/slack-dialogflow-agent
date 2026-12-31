import { closeContext, getPage } from '../browser.js';
import { defaultDataDir } from '../lib.js';

const TEXTNOW_URL = 'https://www.textnow.com/messaging';

// TextNow changes its web layout from time to time. These selectors cover the
// current "New Text" button first, then older names and standard fields.
export const NEW_MESSAGE_SELECTORS = [
  'button:has-text("New Text")',
  'button[aria-label="New Text"]',
  'button[aria-label="New Message"]',
  'button[aria-label="New message"]',
  'button:has-text("New Message")',
  'button:has-text("New message")',
  '[data-testid="new-message"]',
  'button:has-text("New chat")',
];

export const RECIPIENT_SELECTORS = [
  'input[placeholder*="name or number" i]',
  'input[placeholder*="name, number" i]',
  'input[placeholder*="name or phone" i]',
  'input[placeholder*="enter a name" i]',
  'input[placeholder*="type a name" i]',
  'input[placeholder*="phone" i]',
  'input[placeholder*="search" i]',
  'input[aria-label*="To" i]',
  'input[aria-label*="recipient" i]',
  'input[name="recipient"]',
  'input[type="tel"]',
  '[data-testid="new-message-recipient"]',
  '[data-testid*="recipient" i]',
];

const RESULT_SELECTORS = [
  '[role="option"]',
  '[data-testid*="contact"]',
  '.contact-list-item',
  'li[role="option"]',
];

export const COMPOSER_SELECTORS = [
  'textarea[placeholder*="message" i]',
  'textarea[aria-label*="message" i]',
  'textarea[data-testid*="message"]',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
  '[contenteditable="true"]',
];

export const SEND_BUTTON_SELECTORS = [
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

// Open the page within 25 seconds and check the selectors with short total
// waits, so a changed page throws a clear error well before the server's
// 90 second bridge wait ends.
export const TEXTNOW_NAVIGATION_TIMEOUT_MS = 25000;
export const TEXTNOW_SELECTOR_TIMEOUT_MS = 8000;

function notSignedInError() {
  return new Error(
    'Not signed in to TextNow on this PC. Run login-bridge.cmd once, sign in, then try again.',
  );
}

async function firstVisible(page, selectors, timeout = 1200) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (await locator.isVisible()) {
        return locator;
      }
    } catch {
      // try the next selector
    }
  }
  if (!(timeout > 0)) {
    return null;
  }
  // One wait for any selector, so the whole check stays inside the timeout
  // instead of waiting the full time for every selector in the list.
  try {
    const locator = page.locator(selectors.join(', ')).first();
    await locator.waitFor({ state: 'visible', timeout });
    return locator;
  } catch {
    return null;
  }
}

async function anyVisible(page, selectors, timeout = 600) {
  return Boolean(await firstVisible(page, selectors, timeout));
}

export function createTextNowDriver({
  dataDir = defaultDataDir(),
  getPageImpl = getPage,
} = {}) {
  return {
    async send({ to, body }) {
      const page = await getPageImpl('textnow', { dataDir });
      page.setDefaultTimeout(TEXTNOW_SELECTOR_TIMEOUT_MS);

      try {
        await page.goto(TEXTNOW_URL, {
          waitUntil: 'domcontentloaded',
          timeout: TEXTNOW_NAVIGATION_TIMEOUT_MS,
        });
      } catch (error) {
        throw new Error(`Could not open TextNow: ${error?.message ?? error}`);
      }

      const url = page.url().toLowerCase();
      const newMessageButton = await firstVisible(
        page,
        NEW_MESSAGE_SELECTORS,
        4000,
      );
      const hasNewMessage = Boolean(newMessageButton);
      const hasComposer =
        !hasNewMessage && (await anyVisible(page, COMPOSER_SELECTORS, 500));
      if (
        url.includes('/login') ||
        (!hasNewMessage &&
          !hasComposer &&
          (await anyVisible(page, LOGIN_SELECTORS, 800)))
      ) {
        throw notSignedInError();
      }
      if (!hasNewMessage && !hasComposer) {
        throw new Error(
          'Could not find the TextNow New Text or new message button. TextNow may have changed its page layout. Check the top of bridge/drivers/textnow.js.',
        );
      }

      if (newMessageButton) {
        await newMessageButton.click();
        await page.waitForTimeout(700);
      }

      let recipient = await firstVisible(page, RECIPIENT_SELECTORS, 3000);
      if (!recipient) {
        // Some layouts open a blank conversation directly with a composer.
        if (!(await anyVisible(page, COMPOSER_SELECTORS, 800))) {
          throw new Error(
            'Could not find the TextNow recipient box or message box. TextNow may have changed its page layout. Check the top of bridge/drivers/textnow.js.',
          );
        }
      } else {
        await recipient.click();
        await recipient.fill(to.phone);
        await page.waitForTimeout(800);
        const result = await firstVisible(page, RESULT_SELECTORS, 1200);
        if (result) {
          await result.click().catch(() => {});
        } else {
          await page.keyboard.press('Enter').catch(() => {});
        }
        await page.waitForTimeout(1000);
        recipient = await firstVisible(page, RECIPIENT_SELECTORS, 800);
      }

      const composer = await firstVisible(page, COMPOSER_SELECTORS, 5000);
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
      await page.waitForTimeout(300);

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
