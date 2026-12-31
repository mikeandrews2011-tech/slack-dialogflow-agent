import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const contexts = new Map();

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch (error) {
    throw new Error(
      `Playwright is not installed. In the bridge folder run "npm install" first. (${error?.message ?? error})`,
    );
  }
}

function channelCandidates() {
  const configured = process.env.BRIDGE_BROWSER_CHANNEL?.trim();
  if (configured) {
    return [configured];
  }
  return ['chrome', 'msedge', undefined];
}

export async function getContext(channel, { dataDir } = {}) {
  if (contexts.has(channel)) {
    const existing = contexts.get(channel);
    if (existing) {
      return existing;
    }
  }
  const playwright = await loadPlaywright();
  const profileDir = join(
    dataDir || process.env.BRIDGE_DATA_DIR?.trim() || './data',
    'profiles',
    channel,
  );
  mkdirSync(profileDir, { recursive: true });
  const headless = process.env.BRIDGE_HEADLESS === '1';
  let lastError = null;
  for (const browserChannel of channelCandidates()) {
    try {
      const context = await playwright.chromium.launchPersistentContext(
        profileDir,
        {
          headless,
          ...(browserChannel ? { channel: browserChannel } : {}),
          viewport: { width: 1280, height: 900 },
          args: ['--start-maximized'],
        },
      );
      contexts.set(channel, context);
      context.on('close', () => {
        if (contexts.get(channel) === context) {
          contexts.delete(channel);
        }
      });
      return context;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Could not start a browser for ${channel}. Install Google Chrome or Microsoft Edge, or run "npx playwright install chromium". (${lastError?.message ?? lastError})`,
  );
}

export async function getPage(channel, options = {}) {
  const context = await getContext(channel, options);
  const pages = context.pages().filter((page) => !page.isClosed());
  if (pages.length > 0) {
    return pages[0];
  }
  return context.newPage();
}

export async function closeContext(channel) {
  const context = contexts.get(channel);
  if (!context) {
    return;
  }
  contexts.delete(channel);
  try {
    await context.close();
  } catch {
    // ignore
  }
}

export async function closeAllContexts() {
  for (const channel of [...contexts.keys()]) {
    await closeContext(channel);
  }
}
