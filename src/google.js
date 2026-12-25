export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/spreadsheets',
];

export const DEFAULT_GOOGLE_REDIRECT_URI =
  'https://slack-bot-luu5.onrender.com/oauth2/callback';
export const GOOGLE_OAUTH_START_URL =
  'https://slack-bot-luu5.onrender.com/oauth2/start';
export const GOOGLE_NOT_CONNECTED_REPLY =
  `Google is not connected yet. Open ${GOOGLE_OAUTH_START_URL} once, then try again.`;

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR_API =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

function userError(message, userMessage, status) {
  const error = new Error(message);
  error.userMessage = userMessage;
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

function notConnectedError() {
  return userError('Google is not connected.', GOOGLE_NOT_CONNECTED_REPLY);
}

function authError(status) {
  return userError(
    `Google token refresh returned HTTP ${status}.`,
    `Google sign-in failed. Open ${GOOGLE_OAUTH_START_URL} once, then try again.`,
    status,
  );
}

function apiError(status) {
  return userError(
    `Google API returned HTTP ${status}.`,
    `Google returned an error (HTTP ${status}). I could not do that right now.`,
    status,
  );
}

function networkError() {
  return userError(
    'Google could not be reached.',
    'Google could not be reached right now. Please try again.',
  );
}

function buildQuery(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, String(item));
      }
    } else {
      params.append(key, String(value));
    }
  }
  return params.toString();
}

/**
 * Build the Google OAuth consent URL. It asks for offline access so Google
 * returns a refresh token, and forces the consent screen every time.
 */
export function buildGoogleAuthUrl({
  clientId,
  redirectUri = DEFAULT_GOOGLE_REDIRECT_URI,
}) {
  if (!clientId) {
    throw new Error('A Google client ID is required.');
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_OAUTH_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });

  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

/**
 * Exchange an OAuth code for tokens. The caller must not log the response.
 */
export async function exchangeCodeForTokens({
  code,
  clientId,
  clientSecret,
  redirectUri = DEFAULT_GOOGLE_REDIRECT_URI,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Google token exchange returned HTTP ${response.status}.`);
  }

  const data = await response.json().catch(() => null);
  return data ?? {};
}

/**
 * Google REST client. It refreshes an access token from the refresh token,
 * caches it in memory until near expiry, and uses plain fetch for the Google
 * APIs. Errors carry a short `userMessage` that is safe to show in Slack.
 */
export function createGoogleClient({
  clientId,
  clientSecret,
  refreshToken,
  redirectUri = DEFAULT_GOOGLE_REDIRECT_URI,
  fetchImpl = fetch,
  timeoutMs = 20000,
  now = () => Date.now(),
}) {
  const id = typeof clientId === 'string' ? clientId.trim() : '';
  const secret = typeof clientSecret === 'string' ? clientSecret.trim() : '';
  const refresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  const redirect = redirectUri || DEFAULT_GOOGLE_REDIRECT_URI;
  const configured = Boolean(id && secret && refresh);

  let cachedToken = null;
  let pendingRefresh = null;

  async function refreshAccessToken() {
    if (!configured) {
      throw notConnectedError();
    }

    if (cachedToken && now() < cachedToken.expiresAt - 60000) {
      return cachedToken.token;
    }

    if (!pendingRefresh) {
      pendingRefresh = (async () => {
        let response;
        try {
          response = await fetchImpl(GOOGLE_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: id,
              client_secret: secret,
              refresh_token: refresh,
              grant_type: 'refresh_token',
            }).toString(),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          throw userError(
            `Google token refresh network error: ${error?.message ?? error}`,
            'Google could not be reached right now. Please try again.',
          );
        }

        if (!response.ok) {
          throw authError(response.status);
        }

        const data = await response.json().catch(() => null);
        const token =
          typeof data?.access_token === 'string' ? data.access_token.trim() : '';
        if (!token) {
          throw authError(response.status);
        }

        const expiresIn = Number(data?.expires_in);
        const ttlSeconds =
          Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
        cachedToken = { token, expiresAt: now() + ttlSeconds * 1000 };
        return token;
      })().finally(() => {
        pendingRefresh = null;
      });
    }

    return pendingRefresh;
  }

  async function apiFetch(url, { method = 'GET', query, body } = {}) {
    const token = await refreshAccessToken();
    const queryString = buildQuery(query);
    const finalUrl = queryString ? `${url}?${queryString}` : url;

    let response;
    try {
      response = await fetchImpl(finalUrl, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw userError(
        `Google request failed: ${error?.message ?? error}`,
        'Google could not be reached right now. Please try again.',
      );
    }

    if (!response.ok) {
      throw apiError(response.status);
    }

    return response.json().catch(() => null);
  }

  return {
    configured,
    redirectUri: redirect,
    refreshAccessToken,

    async getProfile() {
      return apiFetch(`${GMAIL_API}/profile`);
    },

    async listMessages({ query, maxResults = 5 }) {
      return apiFetch(`${GMAIL_API}/messages`, {
        query: {
          q: query,
          maxResults: String(maxResults),
          fields: 'resultSizeEstimate,messages(id)',
        },
      });
    },

    async getMessageMetadata(id) {
      return apiFetch(`${GMAIL_API}/messages/${encodeURIComponent(id)}`, {
        query: {
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'Date'],
        },
      });
    },

    async getMessage(id) {
      return apiFetch(`${GMAIL_API}/messages/${encodeURIComponent(id)}`, {
        query: { format: 'full' },
      });
    },

    async sendMessage({ to, subject, body }) {
      const clean = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
      const raw = [
        `To: ${clean(to)}`,
        `Subject: ${clean(subject)}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="UTF-8"',
        'Content-Transfer-Encoding: 8bit',
        '',
        String(body ?? ''),
      ].join('\r\n');

      return apiFetch(`${GMAIL_API}/messages/send`, {
        method: 'POST',
        body: { raw: Buffer.from(raw, 'utf8').toString('base64url') },
      });
    },

    // Move a message to Trash. It stays recoverable until Trash is emptied.
    async trashMessage(id) {
      return apiFetch(`${GMAIL_API}/messages/${encodeURIComponent(id)}/trash`, {
        method: 'POST',
      });
    },

    async listCalendarEvents({ timeMin, timeMax }) {
      return apiFetch(CALENDAR_API, {
        query: {
          timeMin: new Date(timeMin).toISOString(),
          timeMax: new Date(timeMax).toISOString(),
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: '25',
        },
      });
    },

    async createCalendarEvent({ title, start, end, description }) {
      return apiFetch(CALENDAR_API, {
        method: 'POST',
        body: {
          summary: title,
          ...(description ? { description } : {}),
          start: {
            dateTime: new Date(start).toISOString(),
            timeZone: 'America/Chicago',
          },
          end: {
            dateTime: new Date(end).toISOString(),
            timeZone: 'America/Chicago',
          },
        },
      });
    },

    async searchDrive({ query, maxResults = 5 }) {
      const escaped = String(query ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'");
      const q =
        `trashed = false and (name contains '${escaped}' ` +
        `or fullText contains '${escaped}')`;

      return apiFetch(DRIVE_API, {
        query: {
          q,
          pageSize: String(maxResults),
          fields: 'files(id,name,mimeType,modifiedTime)',
          orderBy: 'modifiedTime desc',
        },
      });
    },

    async findSpreadsheet({ name }) {
      const raw = String(name ?? '').trim();
      if (!raw) {
        return null;
      }

      // A Google Sheets ID is a long token with no spaces.
      if (/^[a-zA-Z0-9_-]{25,}$/.test(raw)) {
        return { id: raw, name: raw };
      }

      const escaped = raw.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const q =
        `trashed = false and mimeType = 'application/vnd.google-apps.spreadsheet' ` +
        `and (name contains '${escaped}' or name = '${escaped}')`;

      const data = await apiFetch(DRIVE_API, {
        query: {
          q,
          pageSize: '5',
          fields: 'files(id,name,mimeType,modifiedTime)',
          orderBy: 'modifiedTime desc',
        },
      });

      const files = data?.files ?? [];
      if (files.length === 0) {
        return null;
      }

      const exact = files.find(
        (file) => String(file?.name ?? '').toLowerCase() === raw.toLowerCase(),
      );
      const file = exact ?? files[0];
      if (!file?.id) {
        return null;
      }

      return { id: file.id, name: file.name ?? raw };
    },

    async readSheet({ spreadsheetId, sheet }) {
      const range = sheet ? `${sheet}!A1:Z20` : 'A1:Z20';
      return apiFetch(
        `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
        { query: { majorDimension: 'ROWS' } },
      );
    },

    async appendSheetRow({ spreadsheetId, sheet, values }) {
      const range = sheet ? `${sheet}!A1` : 'A1';
      return apiFetch(
        `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append`,
        {
          method: 'POST',
          query: {
            valueInputOption: 'USER_ENTERED',
            insertDataOption: 'INSERT_ROWS',
          },
          body: { values: [values] },
        },
      );
    },
  };
}
