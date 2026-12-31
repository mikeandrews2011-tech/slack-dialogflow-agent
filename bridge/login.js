#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { join } from 'node:path';

import { closeAllContexts, getContext } from './browser.js';
import { bridgeDir, defaultDataDir, loadEnvFile } from './lib.js';

async function main() {
  loadEnvFile(join(bridgeDir(), '.env'));
  const dataDir = defaultDataDir();
  const targets = [
    ['textnow', 'https://www.textnow.com/messaging', 'TextNow'],
    ['messenger', 'https://www.messenger.com/', 'Messenger'],
  ];

  for (const [channel, url, label] of targets) {
    console.log(`\nOpening ${label}...`);
    try {
      const context = await getContext(channel, { dataDir });
      const page =
        context.pages().find((item) => !item.isClosed()) ??
        (await context.newPage());
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      console.log(
        `Sign in to ${label} in the browser window that opened. If it asks for a code or a check on your phone, finish that there.`,
      );
      console.log(
        'Do not type your password or code in this chat. Type it only in the browser window on your PC.',
      );
      const rl = createInterface({ input, output });
      await rl.question(
        `Press Enter here after ${label} is signed in and you can see its messages page.`,
      );
      rl.close();
      await context.close().catch(() => {});
      console.log(`${label} sign-in saved.`);
    } catch (error) {
      console.error(
        `Could not open ${label}: ${error?.message ?? error}. You can try again with login-bridge.cmd.`,
      );
    }
  }
  await closeAllContexts();
  console.log('\nDone. The bridge will reuse these saved browser profiles.');
  process.exit(0);
}

main().catch(async (error) => {
  console.error(`Login failed: ${error?.message ?? error}`);
  await closeAllContexts().catch(() => {});
  process.exit(1);
});
