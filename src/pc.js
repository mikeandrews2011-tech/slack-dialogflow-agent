export const DEFAULT_PC_OWNER_SLACK_USER_ID = 'UCPJ17CKW';
export const DEFAULT_PC_OWNER_SLACK_CHANNEL_ID = 'D0B2JMUH43B';
export const PC_ACTION_TIMEOUT_MS = 45000;

export const PC_DENIED_REPLY =
  "PC actions only work in Mike's Slack direct message from his own account.";
export const PC_NOT_CONFIGURED_REPLY =
  'The PC bridge is not set up yet. Add BRIDGE_URL and BRIDGE_TOKEN on the server, and start the bridge on your PC.';
export const PC_OLD_BRIDGE_REPLY =
  'The PC bridge on your PC is an old version. Run UPDATE-BRIDGE.cmd, then restart the bridge and cloudflared windows.';
export const PC_UNREACHABLE_REPLY =
  'I could not reach the PC bridge. Check that the bridge and cloudflared are running on your PC.';

const FOLDER_ALIASES = new Map([
  ['downloads', 'downloads'],
  ['download', 'downloads'],
  ['documents', 'documents'],
  ['document', 'documents'],
  ['desktop', 'desktop'],
  ['pictures', 'pictures'],
  ['picture', 'pictures'],
  ['photos', 'pictures'],
  ['photo', 'pictures'],
  ['music', 'music'],
  ['videos', 'videos'],
  ['video', 'videos'],
  ['home', 'home'],
]);

const APP_ALIASES = new Map([
  ['notepad', 'notepad'],
  ['calculator', 'calculator'],
  ['calc', 'calculator'],
  ['paint', 'paint'],
  ['file explorer', 'explorer'],
  ['explorer', 'explorer'],
  ['google chrome', 'chrome'],
  ['chrome', 'chrome'],
  ['microsoft edge', 'edge'],
  ['edge', 'edge'],
  ['wordpad', 'wordpad'],
  ['settings', 'settings'],
]);

const COMMAND_ALIASES = new Map([
  ['ipconfig', 'ipconfig'],
  ['whoami', 'whoami'],
  ['hostname', 'hostname'],
  ['ver', 'ver'],
  ['date', 'date'],
  ['time', 'time'],
]);

const FOLDER_LABELS = {
  downloads: 'Downloads',
  documents: 'Documents',
  desktop: 'Desktop',
  pictures: 'Pictures',
  music: 'Music',
  videos: 'Videos',
  home: 'your home folder',
};

const APP_LABELS = {
  notepad: 'Notepad',
  calculator: 'Calculator',
  paint: 'Paint',
  explorer: 'File Explorer',
  chrome: 'Chrome',
  edge: 'Edge',
  wordpad: 'WordPad',
  settings: 'Settings',
};

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripLead(value) {
  let text = clean(value).replace(/[\u2018\u2019]/g, "'");
  text = text.replace(/[.!?]+$/g, '').trim();
  text = text.replace(
    /^(?:(?:please|hey|ok(?:ay)?)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?/i,
    '',
  );
  text = text.replace(/\s+(?:please|now|right now|for me)$/i, '');
  return text.trim();
}

/**
 * Parse a clear PC request. The match is only a request shape; the service
 * still checks the Slack source, DM channel, and owner user id before any
 * bridge call.
 */
export function parsePcRequest(text) {
  const raw = clean(text);
  if (!raw) {
    return { matched: false };
  }
  const spaced = stripLead(raw);
  if (!spaced) {
    return { matched: false };
  }

  const screenshot = spaced.match(
    /^(?:(?:take|grab|get|capture)\s+(?:(?:a|me\s+a)\s+)?|(?:show\s+me\s+)?(?:a\s+)?)(?:screenshot|screen\s*shot|screen\s+capture)(?:\s+(?:of\s+)?(?:my|the)\s+(?:pc|computer|screen))?$/i,
  );
  if (screenshot) {
    return { matched: true, request: { action: 'screenshot' } };
  }

  const core = spaced
    .replace(/\s+(?:on|from)\s+(?:my|the)\s+(?:pc|computer)\s*$/i, '')
    .trim();

  const folder = core.match(
    /^(?:open|show(?:\s+me)?|go\s+to)\s+(?:(?:the|my)\s+)?(?:folder\s+)?(downloads?|documents?|desktop|pictures?|photos?|music|videos?|home)(?:\s+folder)?$/i,
  );
  if (folder) {
    const picked = FOLDER_ALIASES.get(folder[1].toLowerCase());
    if (picked) {
      return {
        matched: true,
        request: { action: 'open-folder', folder: picked },
      };
    }
  }

  const app = core.match(
    /^(?:open|launch|start|run)\s+(?:(?:the|my)\s+)?(notepad|calculator|calc|paint|file explorer|explorer|google chrome|chrome|microsoft edge|edge|wordpad|settings)(?:\s+(?:app|program))?$/i,
  );
  if (app) {
    const picked = APP_ALIASES.get(app[1].toLowerCase());
    if (picked) {
      return { matched: true, request: { action: 'open-app', app: picked } };
    }
  }

  const command = core.match(
    /^(?:run|execute)\s+(?:(?:the)\s+)?(?:command\s+)?(ipconfig|whoami|hostname|ver|date|time)(?:\s+command)?$/i,
  );
  if (command) {
    const picked = COMMAND_ALIASES.get(command[1].toLowerCase());
    if (picked) {
      return { matched: true, request: { action: 'run', command: picked } };
    }
  }

  return { matched: false };
}

export function isPcActionRequest(text) {
  return parsePcRequest(text).matched;
}

function safeError(value) {
  return (
    clean(value)
      .replace(/[.]+$/, '')
      .slice(0, 240) || 'the PC bridge failed'
  );
}

/**
 * PC actions for Mike's Slack DM. Only the owner's user id in the owner DM
 * channel can call the PC bridge. Every other user and the phone line get a
 * plain refusal, before any network call.
 */
export function createPcService({
  bridgeUrl = '',
  bridgeToken = '',
  ownerSlackUserId = DEFAULT_PC_OWNER_SLACK_USER_ID,
  ownerSlackChannelId = DEFAULT_PC_OWNER_SLACK_CHANNEL_ID,
  fetchImpl = fetch,
  timeoutMs = PC_ACTION_TIMEOUT_MS,
  logger = console,
} = {}) {
  const base = clean(bridgeUrl).replace(/\/+$/, '');
  const secret = clean(bridgeToken);
  const ownerId = clean(ownerSlackUserId);
  const ownerChannel = clean(ownerSlackChannelId);
  const configured = Boolean(base && secret && ownerId && ownerChannel);

  function isOwnerSlackDm({ source, isDm, userId, channel } = {}) {
    return (
      source === 'slack' &&
      isDm === true &&
      clean(userId) === ownerId &&
      clean(channel) === ownerChannel
    );
  }

  async function callBridge(request, userId) {
    let response;
    try {
      response = await fetchImpl(`${base}/pc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-bridge-token': secret,
        },
        body: JSON.stringify({ ...request, userId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      logger?.warn?.('PC bridge request failed: %s', error?.message ?? error);
      return { ok: false, reply: PC_UNREACHABLE_REPLY };
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.status === 404) {
      return { ok: false, reply: PC_OLD_BRIDGE_REPLY };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        reply: 'The PC bridge refused that request because the owner check failed.',
      };
    }
    if (!response.ok || !data || typeof data !== 'object') {
      const detail = safeError(data?.error || `HTTP ${response.status}`);
      return {
        ok: false,
        reply: `I could not do that on your PC: ${detail}.`,
      };
    }
    if (data.ok !== true) {
      return {
        ok: false,
        reply: `I could not do that on your PC: ${safeError(data.error)}.`,
      };
    }
    return { ok: true, data };
  }

  async function handle(text, options = {}) {
    const parsed = parsePcRequest(text);
    if (!parsed.matched) {
      return { handled: false, reply: '' };
    }
    if (
      !isOwnerSlackDm({
        source: options.source,
        isDm: options.isDm,
        userId: options.userId,
        channel: options.channel,
      })
    ) {
      return { handled: true, reply: PC_DENIED_REPLY };
    }
    if (!configured) {
      return { handled: true, reply: PC_NOT_CONFIGURED_REPLY };
    }

    const outcome = await callBridge(parsed.request, ownerId);
    if (!outcome.ok) {
      return { handled: true, reply: outcome.reply };
    }
    const result = outcome.data;
    if (parsed.request.action === 'screenshot') {
      const base64 = clean(result.image?.base64);
      const bytes = base64 ? Buffer.from(base64, 'base64') : Buffer.alloc(0);
      if (bytes.length === 0) {
        return {
          handled: true,
          reply: 'I could not get a screenshot from your PC: the picture was empty.',
        };
      }
      return {
        handled: true,
        reply: 'Here is a screenshot of your PC.',
        image: {
          bytes,
          filename: clean(result.image?.filename) || 'screenshot.png',
          contentType: clean(result.image?.contentType) || 'image/png',
          title: 'Screenshot of your PC',
        },
      };
    }
    if (parsed.request.action === 'open-folder') {
      const label = FOLDER_LABELS[parsed.request.folder] || 'that folder';
      return { handled: true, reply: `Opened ${label} on your PC.` };
    }
    if (parsed.request.action === 'open-app') {
      const label = APP_LABELS[parsed.request.app] || 'that app';
      return { handled: true, reply: `Opened ${label} on your PC.` };
    }
    if (parsed.request.action === 'run') {
      const output = clean(result.output);
      if (!output) {
        return {
          handled: true,
          reply: `Ran ${parsed.request.command} on your PC. It returned no output.`,
        };
      }
      return {
        handled: true,
        reply: `Output of ${parsed.request.command} on your PC:\n${output}`,
      };
    }
    return { handled: true, reply: 'Done on your PC.' };
  }

  return {
    configured,
    handle,
    isOwnerSlackDm,
  };
}
