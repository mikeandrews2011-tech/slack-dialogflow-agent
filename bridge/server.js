#!/usr/bin/env node
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveAttachment } from './attachment.js';
import {
  DEFAULT_BRIDGE_OWNER_SLACK_USER_ID,
  validatePcRequest,
} from './pc-actions.js';
import {
  BRIDGE_VERSION,
  bridgeDir,
  defaultDataDir,
  loadEnvFile,
  readJsonFile,
  tokenMatches,
  validateSendRequest,
  writeJsonFile,
} from './lib.js';

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error('Request body must be valid JSON.');
    error.status = 400;
    throw error;
  }
}

/**
 * Create the PC bridge HTTP server. Drivers are injected so tests do not need
 * Playwright or a running browser. One request id can send at most once.
 */
export function createBridgeServer({
  token,
  drivers = {},
  dataDir = defaultDataDir(),
  logger = console,
  now = () => new Date(),
  fetchImpl = fetch,
  attachmentHosts = [],
  attachmentEnv = process.env,
  pcActions = null,
  ownerSlackUserId = DEFAULT_BRIDGE_OWNER_SLACK_USER_ID,
} = {}) {
  if (!token) {
    throw new Error('BRIDGE_TOKEN is required.');
  }
  const sentFile = join(dataDir, 'sent.json');
  const sent = readJsonFile(sentFile, {});
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) {
    throw new Error('sent.json is not a JSON object.');
  }
  const inFlight = new Map();

  function remember(requestId, record) {
    sent[requestId] = record;
    writeJsonFile(sentFile, sent);
  }

  async function handleSend(payload) {
    const checked = validateSendRequest(payload);
    if (!checked.ok) {
      return { status: 400, body: { ok: false, error: checked.error, sent: false } };
    }
    const request = checked.value;
    const { requestId } = request;
    const fingerprint = JSON.stringify({
      channel: request.channel,
      to: request.to,
      body: request.body,
      ...(request.attachment ? { attachment: request.attachment } : {}),
    });
    const existing = sent[requestId];
    if (existing) {
      if (existing.fingerprint && existing.fingerprint !== fingerprint) {
        return {
          status: 409,
          body: {
            ok: false,
            sent: false,
            error: 'That request id was already used for a different message.',
          },
        };
      }
      if (existing.status === 'sent') {
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: true,
            sent: true,
            sentAt: existing.sentAt,
          },
        };
      }
    }
    if (inFlight.has(requestId)) {
      const result = await inFlight.get(requestId);
      return {
        ...result,
        body: {
          ...result.body,
          ...(result.body?.ok ? { duplicate: true } : {}),
        },
      };
    }
    if (existing?.status === 'sending' || existing?.status === 'unknown') {
      return {
        status: 200,
        body: {
          ok: false,
          sent: false,
          uncertain: true,
          error:
            'The last send with this request id did not finish. It will not be sent again automatically.',
        },
      };
    }

    const driver = drivers[request.channel];
    if (!driver || typeof driver.send !== 'function') {
      return {
        status: 503,
        body: {
          ok: false,
          sent: false,
          error: `The ${request.channel} driver is not ready on this PC.`,
        },
      };
    }

    let attachment = null;
    if (request.attachment) {
      try {
        attachment = await resolveAttachment(request.attachment, {
          requestId,
          dataDir,
          fetchImpl,
          env: attachmentEnv,
          hosts: attachmentHosts,
        });
      } catch (error) {
        const message = String(
          error?.message ?? error ?? 'Could not prepare the picture.',
        );
        remember(requestId, {
          status: 'failed',
          fingerprint,
          channel: request.channel,
          to: request.to,
          error: message,
          updatedAt: now().toISOString(),
        });
        logger?.warn?.(
          `Bridge could not prepare the picture for request ${requestId}: ${message}`,
        );
        return {
          status: 200,
          body: { ok: false, sent: false, error: message },
        };
      }
    }

    remember(requestId, {
      status: 'sending',
      fingerprint,
      channel: request.channel,
      to: request.to,
      startedAt: now().toISOString(),
    });

    const task = (async () => {
      try {
        const result = await driver.send({
          ...request,
          ...(attachment
            ? {
                attachment: {
                  path: attachment.path,
                  filename: attachment.filename,
                  contentType: attachment.contentType,
                },
              }
            : {}),
        });
        const sentAt = now().toISOString();
        remember(requestId, {
          status: 'sent',
          fingerprint,
          channel: request.channel,
          to: request.to,
          sentAt,
        });
        logger?.log?.(
          `Bridge sent ${request.channel} request ${requestId} to ${
            request.to.name || request.to.phone || 'contact'
          }.`,
        );
        return {
          status: 200,
          body: {
            ok: true,
            sent: true,
            duplicate: false,
            sentAt,
            ...(result && typeof result === 'object' ? result : {}),
          },
        };
      } catch (error) {
        const message = String(error?.message ?? error ?? 'Send failed.');
        if (error?.uncertain === true) {
          remember(requestId, {
            status: 'unknown',
            fingerprint,
            channel: request.channel,
            to: request.to,
            error: message,
            updatedAt: now().toISOString(),
          });
          return {
            status: 200,
            body: { ok: false, sent: false, uncertain: true, error: message },
          };
        }
        remember(requestId, {
          status: 'failed',
          fingerprint,
          channel: request.channel,
          to: request.to,
          error: message,
          updatedAt: now().toISOString(),
        });
        logger?.warn?.(
          `Bridge could not send ${request.channel} request ${requestId}: ${message}`,
        );
        return {
          status: 200,
          body: { ok: false, sent: false, error: message },
        };
      } finally {
        attachment?.cleanup?.();
        inFlight.delete(requestId);
      }
    })();

    inFlight.set(requestId, task);
    return task;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'case11-pc-bridge',
          version: BRIDGE_VERSION,
          pcActions: Boolean(pcActions),
        });
        return;
      }

      if (!tokenMatches(token, req.headers['x-bridge-token'])) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized.' });
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/status/')) {
        const requestId = decodeURIComponent(
          url.pathname.slice('/status/'.length),
        );
        const record = sent[requestId];
        sendJson(res, 200, {
          found: Boolean(record),
          requestId,
          status: record?.status ?? 'missing',
          sent: record?.status === 'sent',
          ...(record?.sentAt ? { sentAt: record.sentAt } : {}),
          ...(record?.error ? { error: record.error } : {}),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/send') {
        const payload = await readJsonBody(req);
        const result = await handleSend(payload);
        sendJson(res, result.status, result.body);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/pc') {
        const payload = await readJsonBody(req);
        const checked = validatePcRequest(payload, { ownerSlackUserId });
        if (!checked.ok) {
          sendJson(res, checked.status, { ok: false, error: checked.error });
          return;
        }
        if (!pcActions || typeof pcActions.run !== 'function') {
          sendJson(res, 503, {
            ok: false,
            error: 'PC actions are not ready on this PC.',
          });
          return;
        }
        try {
          const result = await pcActions.run(checked.value);
          sendJson(res, 200, { ok: true, ...(result ?? {}) });
        } catch (error) {
          sendJson(res, 200, {
            ok: false,
            error: String(error?.message ?? error ?? 'PC action failed.'),
          });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (error) {
      const status = Number(error?.status) || 500;
      if (status >= 500) {
        logger?.error?.('Bridge request failed: %s', error?.message ?? error);
      }
      sendJson(res, status, {
        ok: false,
        sent: false,
        error: String(error?.message ?? error ?? 'Bridge request failed.'),
      });
    }
  });

  return {
    server,
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function main() {
  loadEnvFile(join(bridgeDir(), '.env'));
  const token = process.env.BRIDGE_TOKEN?.trim() || '';
  if (!token) {
    console.error(
      'BRIDGE_TOKEN is missing. Copy .env.example to .env and set a long random token.',
    );
    process.exit(1);
  }
  const port = Number(process.env.BRIDGE_PORT?.trim() || '4317');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('BRIDGE_PORT must be an integer from 1 to 65535.');
    process.exit(1);
  }

  const { createTextNowDriver } = await import('./drivers/textnow.js');
  const { createTextNowCallDriver } = await import('./drivers/textnow-call.js');
  const { createMessengerDriver } = await import('./drivers/messenger.js');
  const { createPcActions } = await import('./pc-actions.js');
  const dataDir = defaultDataDir();
  const drivers = {
    textnow: createTextNowDriver({ dataDir }),
    call: createTextNowCallDriver({ dataDir }),
    messenger: createMessengerDriver({ dataDir }),
  };
  const { server } = createBridgeServer({
    token,
    drivers,
    dataDir,
    logger: console,
    pcActions: createPcActions(),
    ownerSlackUserId:
      process.env.BRIDGE_OWNER_SLACK_USER_ID?.trim() ||
      DEFAULT_BRIDGE_OWNER_SLACK_USER_ID,
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`CASE11 PC bridge ${BRIDGE_VERSION} listening on http://127.0.0.1:${port}`);
    console.log(
      'Keep this window open while you send texts, Messenger messages, or PC actions.',
    );
  });

  let ngrokProcess = null;
  try {
    const ngrokModule = await import('./ngrok.js');
    ngrokProcess = await ngrokModule.startNgrokIfConfigured({
      port,
      logger: console,
    });
  } catch (error) {
    console.warn(`ngrok was not started: ${error?.message ?? error}`);
  }

  const shutdown = async () => {
    try {
      ngrokProcess?.kill?.();
    } catch {
      // ignore
    }
    try {
      await drivers.textnow?.close?.();
      await drivers.call?.close?.();
      await drivers.messenger?.close?.();
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main().catch((error) => {
    console.error(`Bridge failed: ${error?.message ?? error}`);
    process.exit(1);
  });
}
