export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/youtube.readonly',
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
const MAX_GMAIL_SEARCH_RESULTS = 500;
const MAX_GMAIL_SEARCH_PAGES = 20;
const CALENDAR_API =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const TASKS_API = 'https://tasks.googleapis.com/tasks/v1/lists/@default/tasks';
const PEOPLE_API = 'https://people.googleapis.com/v1/people/me/connections';
const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
const YOUTUBE_FETCH_TIMEOUT_MS = 4000;
const DRIVE_FETCH_TIMEOUT_MS = 6000;

export const YOUTUBE_QUOTA_REPLY =
  'The YouTube API quota is used up right now, so I cannot look up YouTube videos. Please try again later.';
export const YOUTUBE_API_DISABLED_REPLY =
  'The YouTube Data API is not enabled for this Google sign-in, so I cannot look up YouTube videos right now.';
export const YOUTUBE_SCOPE_REPLY =
  `The Google sign-in is missing YouTube permission. Open ${GOOGLE_OAUTH_START_URL} once, then try again.`;
export const DRIVE_SCOPE_REPLY =
  `The Google sign-in is missing Drive permission. Open ${GOOGLE_OAUTH_START_URL} once, then try again.`;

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

function authError(status, info = {}) {
  const error = userError(
    `Google token refresh returned HTTP ${status}.`,
    `Google sign-in failed. Open ${GOOGLE_OAUTH_START_URL} once, then try again.`,
    status,
  );
  const detail = [info.error || info.status, info.message]
    .filter(Boolean)
    .join(': ');
  if (detail) {
    error.googleDetail = shortText(detail, 240);
  }
  return error;
}

function shortText(value, max = 400) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return '';
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Pick only safe Google error fields for logs and user replies. */
function parseGoogleError(raw) {
  if (!raw) {
    return {};
  }
  let body = raw;
  if (typeof raw === 'string') {
    try {
      body = JSON.parse(raw);
    } catch {
      return { message: shortText(raw, 400) };
    }
  }
  if (!body || typeof body !== 'object') {
    return {};
  }
  const rawError = body.error;
  if (rawError && typeof rawError === 'object') {
    return {
      code: rawError.code ?? null,
      message: shortText(rawError.message, 500),
      status: shortText(rawError.status, 100),
      ...(Array.isArray(rawError.errors)
        ? {
            errors: rawError.errors.slice(0, 5).map((item) => ({
              reason: shortText(item?.reason, 120),
              message: shortText(item?.message, 300),
              domain: shortText(item?.domain, 120),
            })),
          }
        : {}),
      ...(Array.isArray(rawError.details)
        ? { details: rawError.details.slice(0, 10) }
        : {}),
    };
  }
  if (typeof rawError === 'string') {
    return {
      error: shortText(rawError, 120),
      message: shortText(body.error_description ?? rawError, 400),
    };
  }
  return { message: shortText(JSON.stringify(body), 400) };
}

function safeEndpoint(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return 'unknown';
  }
}

function apiError(status, info = {}) {
  const code = String(
    info.status || info.errors?.[0]?.reason || info.error || '',
  ).toUpperCase();
  const message = String(info.message || '');
  const haystack = `${code} ${message}`;
  let reason = '';
  if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(haystack)) {
    reason = 'the API is not enabled for the Google project used by this sign-in';
  } else if (
    /SCOPE_INSUFFICIENT|insufficient authentication scopes|insufficientPermissions|insufficient permission/i.test(
      haystack,
    )
  ) {
    reason = 'the Google sign-in token is missing the needed scope';
  } else if (message) {
    reason = shortText(message, 180).replace(/[.\s]+$/, '');
  }
  const userMessage = reason
    ? `Google returned an error (HTTP ${status}): ${reason}. I could not do that right now.`
    : `Google returned an error (HTTP ${status}). I could not do that right now.`;
  const error = userError(`Google API returned HTTP ${status}.`, userMessage, status);
  const detail = shortText([info.status || info.code, info.message].filter(Boolean).join(': '), 240);
  if (detail) {
    error.googleDetail = detail;
  }
  return error;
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
  logger = console,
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
          const raw = await response.text().catch(() => '');
          const info = parseGoogleError(raw);
          logger.error?.(
            'Google token refresh failed: %s',
            JSON.stringify({ httpStatus: response.status, ...info }),
          );
          throw authError(response.status, info);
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

  async function apiFetch(url, { method = 'GET', query, body, timeoutMs: callTimeout } = {}) {
    const token = await refreshAccessToken();
    const queryString = buildQuery(query);
    const finalUrl = queryString ? `${url}?${queryString}` : url;
    const callTimeoutMs =
      Number.isFinite(callTimeout) && callTimeout > 0
        ? callTimeout
        : timeoutMs;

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
        signal: AbortSignal.timeout(callTimeoutMs),
      });
    } catch (error) {
      throw userError(
        `Google request failed: ${error?.message ?? error}`,
        'Google could not be reached right now. Please try again.',
      );
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      const info = parseGoogleError(raw);
      logger.error?.(
        'Google API call failed: %s',
        JSON.stringify({
          endpoint: safeEndpoint(finalUrl),
          httpStatus: response.status,
          ...info,
        }),
      );
      throw apiError(response.status, info);
    }

    return response.json().catch(() => null);
  }

  function youtubeUserError(error) {
    const detail = [
      error?.googleDetail,
      error?.userMessage,
      error?.message,
    ]
      .filter(Boolean)
      .join(' ');
    let userMessage = '';
    if (/quota|dailyLimit|rateLimit|exceeded/i.test(detail)) {
      userMessage = YOUTUBE_QUOTA_REPLY;
    } else if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(detail)) {
      userMessage = YOUTUBE_API_DISABLED_REPLY;
    } else if (
      /SCOPE_INSUFFICIENT|insufficient authentication scopes|insufficientPermissions|insufficient permission|missing the needed scope/i.test(
        detail,
      )
    ) {
      userMessage = YOUTUBE_SCOPE_REPLY;
    }
    if (!userMessage) {
      return error;
    }
    const wrapped = userError(
      error?.message ?? 'YouTube lookup failed.',
      userMessage,
      error?.status,
    );
    if (error?.googleDetail) {
      wrapped.googleDetail = error.googleDetail;
    }
    return wrapped;
  }

  async function youtubeFetch(url, options) {
    try {
      return await apiFetch(url, {
        ...options,
        timeoutMs: YOUTUBE_FETCH_TIMEOUT_MS,
      });
    } catch (error) {
      throw youtubeUserError(error);
    }
  }

  function driveUserError(error) {
    const detail = [
      error?.googleDetail,
      error?.userMessage,
      error?.message,
    ]
      .filter(Boolean)
      .join(' ');
    let userMessage = '';
    if (
      /SCOPE_INSUFFICIENT|insufficient authentication scopes|insufficientPermissions|insufficient permission|missing the needed scope/i.test(
        detail,
      )
    ) {
      userMessage = DRIVE_SCOPE_REPLY;
    } else if (
      /SERVICE_DISABLED|has not been used in project|is disabled/i.test(detail)
    ) {
      userMessage =
        'The Google Drive API is not enabled for this Google sign-in, so I cannot read Drive right now.';
    }
    if (!userMessage) {
      return error;
    }
    const wrapped = userError(
      error?.message ?? 'Google Drive lookup failed.',
      userMessage,
      error?.status,
    );
    if (error?.googleDetail) {
      wrapped.googleDetail = error.googleDetail;
    }
    return wrapped;
  }

  async function driveFetch(url, options) {
    try {
      return await apiFetch(url, {
        ...options,
        timeoutMs: DRIVE_FETCH_TIMEOUT_MS,
      });
    } catch (error) {
      throw driveUserError(error);
    }
  }

  async function listDriveFolderFiles(
    folderId,
    { maxResults = 100, orderBy = 'modifiedTime desc' } = {},
  ) {
    const id = String(folderId ?? '').trim();
    if (!id) {
      return { files: [], nextPageToken: null };
    }
    const escapedId = id.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const limit = Math.min(Math.max(Number(maxResults) || 100, 1), 500);
    const files = [];
    let pageToken = '';
    for (let page = 0; page < 10 && files.length < limit; page += 1) {
      const data = await driveFetch(DRIVE_API, {
        query: {
          q: `'${escapedId}' in parents and trashed = false`,
          pageSize: String(Math.min(100, limit - files.length)),
          fields:
            'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,thumbnailLink)',
          orderBy: orderBy || 'modifiedTime desc',
          ...(pageToken ? { pageToken } : {}),
        },
      });
      const list = Array.isArray(data?.files) ? data.files : [];
      files.push(...list);
      pageToken =
        typeof data?.nextPageToken === 'string' ? data.nextPageToken : '';
      if (!pageToken) {
        break;
      }
    }
    return {
      files: files.slice(0, limit),
      nextPageToken: pageToken || null,
    };
  }

  function normalizeYouTubeVideo(item) {
    const videoId =
      item?.contentDetails?.videoId ?? item?.snippet?.resourceId?.videoId ?? item?.id?.videoId ?? '';
    return {
      videoId,
      title: String(item?.snippet?.title ?? '').trim(),
      publishedAt:
        item?.contentDetails?.videoPublishedAt ??
        item?.snippet?.publishedAt ??
        '',
      channelTitle: String(item?.snippet?.channelTitle ?? '').trim(),
      url: videoId ? `https://www.youtube.com/watch?v=${videoId}` : '',
    };
  }

  async function getMyYouTubeChannel() {
    const data = await youtubeFetch(`${YOUTUBE_API}/channels`, {
      query: { part: 'contentDetails,snippet', mine: 'true' },
    });
    return Array.isArray(data?.items) ? data.items[0] ?? null : null;
  }

  async function listPlaylistVideos(playlistId, maxResults = 10) {
    if (!playlistId) {
      return [];
    }
    const data = await youtubeFetch(`${YOUTUBE_API}/playlistItems`, {
      query: {
        part: 'snippet,contentDetails',
        playlistId,
        maxResults: String(Math.min(Math.max(Number(maxResults) || 10, 1), 25)),
      },
    });
    return (data?.items ?? [])
      .map(normalizeYouTubeVideo)
      .filter((item) => item.videoId);
  }

  async function listMyYouTubeVideos({ maxResults = 10 } = {}) {
    const channel = await getMyYouTubeChannel();
    const playlistId = channel?.contentDetails?.relatedPlaylists?.uploads;
    return listPlaylistVideos(playlistId, maxResults);
  }

  async function searchYouTubeChannel(channelName) {
    const name = String(channelName ?? '').trim();
    if (!name) {
      return null;
    }
    const search = await youtubeFetch(`${YOUTUBE_API}/search`, {
      query: {
        part: 'snippet',
        type: 'channel',
        q: name,
        maxResults: '1',
      },
    });
    const match = search?.items?.[0] ?? null;
    const channelId =
      match?.id?.channelId ?? match?.snippet?.channelId ?? '';
    if (!channelId) {
      return null;
    }
    const data = await youtubeFetch(`${YOUTUBE_API}/channels`, {
      query: { part: 'contentDetails,snippet', id: channelId },
    });
    const channel = data?.items?.[0] ?? null;
    if (!channel) {
      return null;
    }
    return {
      channelId,
      title: String(channel?.snippet?.title ?? match?.snippet?.title ?? name).trim(),
      uploadsPlaylistId:
        channel?.contentDetails?.relatedPlaylists?.uploads ?? '',
    };
  }

  async function getLatestVideoForChannel(channelName) {
    const channel = await searchYouTubeChannel(channelName);
    if (!channel) {
      return null;
    }
    const videos = await listPlaylistVideos(channel.uploadsPlaylistId, 1);
    return {
      channelTitle: channel.title,
      video: videos[0] ?? null,
    };
  }

  async function trashMessageById(id) {
    const data = await apiFetch(
      `${GMAIL_API}/messages/${encodeURIComponent(id)}/trash`,
      { method: 'POST' },
    );
    const confirmed =
      Array.isArray(data?.labelIds) && data.labelIds.includes('TRASH');
    if (!confirmed) {
      throw new Error('Gmail did not confirm the move to Trash.');
    }
    return data;
  }

  return {
    configured,
    redirectUri: redirect,
    refreshAccessToken,

    async getProfile() {
      return apiFetch(`${GMAIL_API}/profile`);
    },

    async listMessages({ query, maxResults = 5, pageToken }) {
      return apiFetch(`${GMAIL_API}/messages`, {
        query: {
          ...(query ? { q: query } : {}),
          maxResults: String(maxResults),
          ...(pageToken ? { pageToken } : {}),
          fields: 'nextPageToken,resultSizeEstimate,messages(id)',
        },
      });
    },

    // List every matching message id, page by page. It skips Trash by default
    // so emails already moved to Trash do not come back in a search or draft.
    async searchAllMessages({
      query = '',
      pageSize = 100,
      maxResults = MAX_GMAIL_SEARCH_RESULTS,
    } = {}) {
      const base = String(query ?? '').trim();
      const q = /\bin:(?:anywhere|trash)\b/i.test(base)
        ? base
        : `${base ? `${base} ` : ''}-in:trash`;
      const ids = [];
      const seen = new Set();
      let pageToken;
      let resultSizeEstimate = 0;
      let pages = 0;
      do {
        const data = await apiFetch(`${GMAIL_API}/messages`, {
          query: {
            q,
            maxResults: String(Math.min(Math.max(Number(pageSize) || 100, 1), 100)),
            ...(pageToken ? { pageToken } : {}),
            fields: 'nextPageToken,resultSizeEstimate,messages(id)',
          },
        });
        const estimate = Number(data?.resultSizeEstimate);
        if (Number.isFinite(estimate) && estimate > resultSizeEstimate) {
          resultSizeEstimate = estimate;
        }
        for (const item of data?.messages ?? []) {
          const id = item?.id;
          if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
            if (ids.length >= maxResults) {
              break;
            }
          }
        }
        pages += 1;
        pageToken = data?.nextPageToken;
      } while (pageToken && ids.length < maxResults && pages < MAX_GMAIL_SEARCH_PAGES);
      return {
        messages: ids.map((id) => ({ id })),
        resultSizeEstimate,
        truncated: Boolean(pageToken),
      };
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
    // A move counts as done only when Gmail returns the TRASH label.
    async trashMessage(id) {
      return trashMessageById(id);
    },

    // Move messages to Trash in small batches. Each API response is checked on
    // its own, so the caller can report exact done and failed counts.
    async trashMessages(ids, { batchSize = 25 } = {}) {
      const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
      const size = Math.min(Math.max(Number(batchSize) || 25, 1), 50);
      const trashed = [];
      const failed = [];
      for (let start = 0; start < list.length; start += size) {
        const batch = list.slice(start, start + size);
        const results = await Promise.allSettled(
          batch.map(async (id) => {
            await trashMessageById(id);
            return id;
          }),
        );
        results.forEach((result, index) => {
          const id = batch[index];
          if (result.status === 'fulfilled') {
            trashed.push(id);
          } else {
            failed.push({ id, error: result.reason });
          }
        });
      }
      return { trashed, failed };
    },

    async listCalendarEvents({ timeMin, timeMax, maxResults = 25 }) {
      return apiFetch(CALENDAR_API, {
        query: {
          timeMin: new Date(timeMin).toISOString(),
          timeMax: new Date(timeMax).toISOString(),
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: String(maxResults),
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

      return driveFetch(DRIVE_API, {
        query: {
          q,
          pageSize: String(maxResults),
          fields: 'files(id,name,mimeType,modifiedTime,webViewLink)',
          orderBy: 'modifiedTime desc',
        },
      });
    },

    /** Find a Drive folder by name and list the files inside it. Read only. */
    async listDriveFolder({ folder, folderId, maxResults = 100 } = {}) {
      const name = String(folder ?? '').replace(/\s+/g, ' ').trim();
      const knownId = String(folderId ?? '').trim();
      let selected = null;
      if (knownId) {
        selected = { id: knownId, name: name || 'folder', webViewLink: '' };
      } else {
        if (!name) {
          return null;
        }
        const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q =
          "trashed = false and mimeType = 'application/vnd.google-apps.folder' " +
          `and (name = '${escaped}' or name contains '${escaped}')`;
        const found = await driveFetch(DRIVE_API, {
          query: {
            q,
            pageSize: '20',
            fields: 'files(id,name,mimeType,modifiedTime,webViewLink)',
            orderBy: 'modifiedTime desc',
          },
        });
        const folders = Array.isArray(found?.files) ? found.files : [];
        const exact = folders.find(
          (item) =>
            String(item?.name ?? '').trim().toLowerCase() === name.toLowerCase(),
        );
        selected = exact ?? folders.find((item) => item?.id) ?? null;
        if (!selected?.id) {
          return null;
        }
      }
      const data = await listDriveFolderFiles(selected.id, { maxResults });
      return {
        folder: {
          id: selected.id,
          name: selected.name ?? name,
          webViewLink: selected.webViewLink ?? '',
        },
        files: Array.isArray(data?.files) ? data.files : [],
        hasMore: Boolean(data?.nextPageToken),
      };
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

      const data = await driveFetch(DRIVE_API, {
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

    async readSheet({ spreadsheetId, sheet, range: customRange }) {
      const range = customRange || (sheet ? `${sheet}!A1:Z20` : 'A1:Z20');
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

    async createSpreadsheet({ title }) {
      return apiFetch(SHEETS_API, {
        method: 'POST',
        body: { properties: { title: String(title ?? 'Spending').slice(0, 200) } },
      });
    },

    async createDocument({ title, text }) {
      const token = await refreshAccessToken();
      const boundary = `case11-${Date.now().toString(36)}`;
      const name = String(title ?? 'Note').trim().slice(0, 200) || 'Note';
      const metadata = JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.document',
      });
      const body = [
        `--${boundary}`,
        'Content-Type: application/json; charset=UTF-8',
        '',
        metadata,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        '',
        String(text ?? ''),
        '',
        `--${boundary}--`,
        '',
      ].join('\r\n');
      let response;
      try {
        response = await fetchImpl(
          `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
      } catch (error) {
        throw userError(
          `Google Drive upload failed: ${error?.message ?? error}`,
          'Google could not be reached right now. Please try again.',
        );
      }
      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        const info = parseGoogleError(raw);
        logger.error?.(
          'Google Drive upload failed: %s',
          JSON.stringify({ httpStatus: response.status, ...info }),
        );
        throw apiError(response.status, info);
      }
      return response.json().catch(() => null);
    },

    async listTasks({ maxResults = 50, showCompleted = false } = {}) {
      return apiFetch(TASKS_API, {
        query: {
          maxResults: String(Math.min(Math.max(Number(maxResults) || 50, 1), 100)),
          showCompleted: String(Boolean(showCompleted)),
          showHidden: 'false',
        },
      });
    },

    async addTask({ title, notes, due }) {
      const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!cleanTitle) {
        throw userError('A task title is required.', 'Tell me what task to add.');
      }
      return apiFetch(TASKS_API, {
        method: 'POST',
        body: {
          title: cleanTitle,
          ...(notes ? { notes: String(notes).slice(0, 1000) } : {}),
          ...(due ? { due: due } : {}),
        },
      });
    },

    async completeTask({ taskId }) {
      return apiFetch(`${TASKS_API}/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: { status: 'completed' },
      });
    },

    async listContacts({ pageSize = 1, personFields = 'names,photos' } = {}) {
      return apiFetch(PEOPLE_API, {
        query: {
          personFields,
          pageSize: String(pageSize),
        },
      });
    },

    /** Download one Drive file for photo comparison. Read only. */
    async downloadDriveFile({
      fileId,
      maxBytes = 4 * 1024 * 1024,
      timeoutMs: callTimeout,
    } = {}) {
      const id = String(fileId ?? '').trim();
      if (!id) {
        throw new Error('A Drive file id is required.');
      }
      const token = await refreshAccessToken();
      const url =
        `${DRIVE_API}/${encodeURIComponent(id)}?alt=media`;
      let response;
      try {
        response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(
            Number.isFinite(callTimeout) && callTimeout > 0
              ? callTimeout
              : DRIVE_FETCH_TIMEOUT_MS,
          ),
        });
      } catch (error) {
        throw driveUserError(
          userError(
            `Google Drive download failed: ${error?.message ?? error}`,
            'Google could not be reached right now. Please try again.',
          ),
        );
      }
      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        const info = parseGoogleError(raw);
        logger.error?.(
          'Google Drive download failed: %s',
          JSON.stringify({ httpStatus: response.status, ...info }),
        );
        throw driveUserError(apiError(response.status, info));
      }
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error('Drive image is too large.');
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > maxBytes) {
        throw new Error(
          bytes.length === 0 ? 'Drive image is empty.' : 'Drive image is too large.',
        );
      }
      return {
        bytes,
        mimeType:
          String(response.headers?.get?.('content-type') ?? 'image/jpeg')
            .split(';')[0]
            .trim() || 'image/jpeg',
      };
    },

    /** Fetch a Google-hosted image URL, such as a People photo or Drive thumbnail. */
    async fetchImage(url, { maxBytes = 4 * 1024 * 1024 } = {}) {
      let parsed;
      try {
        parsed = new URL(String(url ?? '').trim());
      } catch {
        throw new Error('Image URL is not valid.');
      }
      const host = parsed.hostname.toLowerCase();
      const allowed =
        parsed.protocol === 'https:' &&
        (host === 'googleusercontent.com' ||
          host.endsWith('.googleusercontent.com') ||
          host === 'google.com' ||
          host.endsWith('.google.com'));
      if (!allowed) {
        throw new Error('Image URL is not a Google image host.');
      }
      let token = '';
      if (configured) {
        try {
          token = await refreshAccessToken();
        } catch {
          token = '';
        }
      }
      const attempts = token
        ? [{ Authorization: `Bearer ${token}` }, {}]
        : [{}];
      let response = null;
      for (const headers of attempts) {
        try {
          response = await fetchImpl(parsed.toString(), {
            headers,
            signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
          });
        } catch (error) {
          throw new Error(`Image download failed: ${error?.message ?? error}`);
        }
        if (response.ok || response.status === 429 || response.status >= 500) {
          break;
        }
      }
      if (!response?.ok) {
        throw new Error(`Image download returned HTTP ${response?.status ?? 0}.`);
      }
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error('Image is too large.');
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > maxBytes) {
        throw new Error(bytes.length === 0 ? 'Image is empty.' : 'Image is too large.');
      }
      return {
        bytes,
        mimeType:
          String(response.headers?.get?.('content-type') ?? 'image/jpeg')
            .split(';')[0]
            .trim() || 'image/jpeg',
      };
    },

    /** Read saved Google Contacts, following every page token. */
    async listContactDirectory({
      maxContacts = 1000,
      maxPages = 10,
      timeoutMs: callTimeout,
    } = {}) {
      const people = [];
      let pageToken = '';
      for (let page = 0; page < maxPages; page += 1) {
        const data = await apiFetch(PEOPLE_API, {
          query: {
            personFields:
              'names,nicknames,emailAddresses,phoneNumbers,relations,photos',
            pageSize: '100',
            sortOrder: 'FIRST_NAME_ASCENDING',
            ...(pageToken ? { pageToken } : {}),
          },
          ...(Number.isFinite(callTimeout) && callTimeout > 0
            ? { timeoutMs: callTimeout }
            : {}),
        });
        const list = Array.isArray(data?.connections) ? data.connections : [];
        people.push(...list);
        pageToken =
          typeof data?.nextPageToken === 'string' ? data.nextPageToken : '';
        if (!pageToken || people.length >= maxContacts) {
          break;
        }
      }
      return people.slice(0, maxContacts);
    },

    async searchContacts({ query }) {
      const wanted = String(query ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!wanted) {
        return [];
      }
      const data = await apiFetch(PEOPLE_API, {
        query: {
          personFields:
            'names,nicknames,emailAddresses,phoneNumbers,relations,photos',
          pageSize: '100',
          sortOrder: 'FIRST_NAME_ASCENDING',
        },
      });
      const relationAliases = {
        mom: ['mother'],
        mother: ['mother'],
        dad: ['father'],
        father: ['father'],
        boss: ['manager'],
        manager: ['manager'],
        wife: ['spouse', 'wife'],
        husband: ['spouse', 'husband'],
        spouse: ['spouse'],
        son: ['son', 'child'],
        daughter: ['daughter', 'child'],
        friend: ['friend'],
        brother: ['brother'],
        sister: ['sister'],
        coworker: ['colleague'],
        colleague: ['colleague'],
      };
      const wantedRelations = relationAliases[wanted] ?? [wanted];
      const results = [];
      for (const person of data?.connections ?? []) {
        const names = Array.isArray(person?.names) ? person.names : [];
        const displayName =
          String(names[0]?.displayName ?? names[0]?.unstructuredName ?? '').trim();
        const given = String(names[0]?.givenName ?? '').trim();
        const family = String(names[0]?.familyName ?? '').trim();
        const nicknames = (Array.isArray(person?.nicknames) ? person.nicknames : [])
          .map((item) => String(item?.value ?? '').trim())
          .filter(Boolean);
        const relations = (Array.isArray(person?.relations) ? person.relations : [])
          .map((item) => ({
            type: String(item?.type ?? '').toLowerCase(),
            label: String(item?.formattedType ?? item?.type ?? '').trim(),
            name: String(item?.person?.displayName ?? '').trim(),
          }))
          .filter((item) => item.type || item.label || item.name);
        const nameParts = [displayName, given, family, ...nicknames]
          .join(' ')
          .toLowerCase()
          .replace(/[^a-z0-9\s'-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        let score = 0;
        if (given && given.toLowerCase() === wanted) score = 4;
        else if (displayName.toLowerCase() === wanted) score = 4;
        else if (nameParts.split(' ').includes(wanted)) score = 3;
        else if (nameParts.startsWith(wanted)) score = 2;
        else if (nameParts.includes(wanted)) score = 1;
        else if (nicknames.some((n) => n.toLowerCase() === wanted)) score = 4;
        else if (
          relations.some(
            (relation) =>
              wantedRelations.includes(relation.type) ||
              wantedRelations.some((value) => relation.label.toLowerCase().includes(value)),
          )
        ) {
          score = 3;
        }
        if (!score) {
          continue;
        }
        const photoEntry = (Array.isArray(person?.photos) ? person.photos : [])
          .find((item) => item?.url && item?.default !== true);
        results.push({
          score,
          name: displayName || [given, family].filter(Boolean).join(' ') || nicknames[0] || 'Contact',
          resourceName: String(person?.resourceName ?? '').trim(),
          givenName: given,
          emails: (person?.emailAddresses ?? []).map((item) => String(item?.value ?? '').trim()).filter(Boolean),
          phones: (person?.phoneNumbers ?? []).map((item) => String(item?.value ?? '').trim()).filter(Boolean),
          relations: relations.map((item) => item.label).filter(Boolean),
          photoUrl: photoEntry ? String(photoEntry.url).trim() : '',
        });
      }
      return results
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, 5)
        .map(({ score, ...rest }) => rest);
    },

    getMyYouTubeChannel,
    listMyYouTubeVideos,
    searchYouTubeChannel,
    getLatestVideoForChannel,
    async getMyLatestVideo() {
      const videos = await listMyYouTubeVideos({ maxResults: 1 });
      return videos[0] ?? null;
    },
    async getYouTubeVideo(videoId) {
      const data = await youtubeFetch(`${YOUTUBE_API}/videos`, {
        query: { part: 'snippet,contentDetails', id: String(videoId) },
      });
      return Array.isArray(data?.items) ? data.items[0] ?? null : null;
    },
  };
}
