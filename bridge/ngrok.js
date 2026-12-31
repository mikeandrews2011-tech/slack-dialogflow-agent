import { spawn } from 'node:child_process';

/**
 * Start ngrok when NGROK_AUTHTOKEN or BRIDGE_NGROK=1 is set. The free ngrok
 * tunnel gives the cloud bot a public HTTPS address to reach this PC bridge.
 */
export async function startNgrokIfConfigured({
  port,
  logger = console,
  env = process.env,
  spawnImpl = spawn,
  fetchImpl = fetch,
  waitMs = 20000,
} = {}) {
  if (env.BRIDGE_NGROK === '0') {
    return null;
  }
  const token = env.NGROK_AUTHTOKEN?.trim() || '';
  if (!token && env.BRIDGE_NGROK !== '1') {
    return null;
  }

  const child = spawnImpl(
    env.BRIDGE_NGROK_BIN?.trim() || 'ngrok',
    ['http', String(port), '--log', 'stdout'],
    {
      env: {
        ...env,
        ...(token ? { NGROK_AUTHTOKEN: token } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let spawnError = null;
  child.on?.('error', (error) => {
    spawnError = error;
  });
  child.stdout?.on?.('data', (chunk) => {
    const line = String(chunk ?? '').trim();
    if (line) {
      logger.log?.(`ngrok: ${line}`);
    }
  });
  child.stderr?.on?.('data', (chunk) => {
    const line = String(chunk ?? '').trim();
    if (line) {
      logger.warn?.(`ngrok: ${line}`);
    }
  });

  const apiUrl =
    env.NGROK_API_URL?.trim() || 'http://127.0.0.1:4040/api/tunnels';
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      if (spawnError.code === 'ENOENT') {
        logger.warn?.(
          'ngrok was not found on this PC. Install ngrok, or run "ngrok http ' +
            `${port}" in a second window and put its https address in BRIDGE_URL on Render.`,
        );
        return null;
      }
      logger.warn?.(`ngrok did not start: ${spawnError.message}`);
      return null;
    }
    try {
      const response = await fetchImpl(apiUrl, {
        signal: AbortSignal.timeout(1200),
      });
      if (response.ok) {
        const data = await response.json();
        const tunnels = Array.isArray(data?.tunnels) ? data.tunnels : [];
        const publicUrl =
          tunnels.find((tunnel) => String(tunnel?.public_url ?? '').startsWith('https://'))
            ?.public_url ??
          tunnels[0]?.public_url ??
          '';
        if (publicUrl) {
          logger.log?.(`ngrok public URL: ${publicUrl}`);
          logger.log?.(
            'Put that exact address in Render as BRIDGE_URL, with https:// and no slash at the end.',
          );
          return child;
        }
      }
    } catch {
      // ngrok is still starting; try again.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  logger.warn?.(
    `ngrok did not report a public URL within ${Math.round(waitMs / 1000)} seconds. Check the ngrok window or your ngrok sign-in token.`,
  );
  return child;
}
