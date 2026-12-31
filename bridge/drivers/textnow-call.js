import { closeContext, getPage } from '../browser.js';
import { defaultDataDir } from '../lib.js';

const TEXTNOW_URL = 'https://www.textnow.com/messaging';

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

const CALL_BUTTON_SELECTORS = [
  'button[aria-label*="Call" i]',
  'button[aria-label*="call" i]',
  'button[data-testid*="call" i]',
  '[data-testid*="call-button" i]',
  'button:has-text("Call")',
];

const END_CALL_SELECTORS = [
  'button[aria-label*="End" i]',
  'button[aria-label*="Hang" i]',
  'button[data-testid*="hangup" i]',
  'button[data-testid*="end-call" i]',
  'button:has-text("End call")',
  'button:has-text("Hang up")',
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

export function createTextNowCallDriver({ dataDir = defaultDataDir() } = {}) {
  return {
    async send({ to }) {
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
      if (
        url.includes('/login') ||
        (!hasNewMessage && (await anyVisible(page, LOGIN_SELECTORS, 800)))
      ) {
        throw notSignedInError();
      }

      if (hasNewMessage) {
        await hasNewMessage.click();
        await page.waitForTimeout(1000);
      }

      let recipient = await firstVisible(page, RECIPIENT_SELECTORS, 4000);
      if (!recipient) {
        throw new Error(
          'Could not find the TextNow contact search. TextNow may have changed its page layout.',
        );
      }
      await recipient.click();
      await recipient.fill(to.phone);
      await page.waitForTimeout(1500);
      const result = await firstVisible(page, RESULT_SELECTORS, 1500);
      if (result) {
        await result.click().catch(() => {});
      } else {
        await page.keyboard.press('Enter').catch(() => {});
      }
      await page.waitForTimeout(1800);

      const callButton = await firstVisible(page, CALL_BUTTON_SELECTORS, 5000);
      if (!callButton) {
        throw new Error(
          'Could not find the TextNow call button. TextNow may have changed its page layout.',
        );
      }
      await callButton.click();

      // After the click a call may already be going out. Report uncertain on
      // any failure so a retry cannot place a second call.
      try {
        await page.waitForTimeout(3500);
        if (await anyVisible(page, END_CALL_SELECTORS, 1500)) {
          return { channel: 'call', verified: true };
        }
        const wrapped = new Error(
          'TextNow accepted the call click, but no active call screen was seen. Check TextNow on the PC.',
        );
        wrapped.uncertain = true;
        throw wrapped;
      } catch (error) {
        if (error?.uncertain) {
          throw error;
        }
        const wrapped = new Error(
          `TextNow may have placed the call, but it could not be verified: ${
            error?.message ?? error
          }`,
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
