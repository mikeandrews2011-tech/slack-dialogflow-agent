import {
  DEFAULT_STATION_QUERY,
  filterLocalStations,
  formatSelectedStation,
  formatStationResults,
  isDefaultStationQuery,
  lookupIheartStations,
  normalizeStationQuery,
  parseStationSelection,
  STATION_EMPTY_QUERY_REPLY,
  STATION_NOT_FOUND_REPLY,
  STATION_PICK_NO_LIST_REPLY,
  STATION_SEARCH_FAILED_REPLY,
  stationPickOutOfRangeReply,
} from './radio.js';
import {
  formatSongFallback,
  formatSongResults,
  isSongRequest,
  searchSongs,
} from './songs.js';
import { searchNewsItems } from './search.js';
import {
  lookupLastGame,
  SPORTS_SERVICE_FAILED_REPLY,
  SPORTS_STALE_REPLY,
} from './sports.js';
import { parseArithmeticQuestion } from './arithmetic.js';
import { parseCalendarQuickQuestion } from './calendar-quick.js';
import { hasPendingContactChoice, parseContactQuestion } from './contacts.js';
import { CHICAGO_TIME_ZONE, isYouTubeLatestQuestion } from './tools.js';
import { buildVersionReply, isVersionQuestion } from './version.js';
import {
  DEFAULT_WEATHER_CITY,
  formatWeatherReply,
  lookupPhoneWeather,
  PHONE_WEATHER_FAILED_REPLY,
  PHONE_WEATHER_TIMEOUT_MS,
} from './weather.js';

// Phone webhooks must answer before Dialogflow's short timeout.
export const PHONE_RADIO_TIMEOUT_MS = 1200;
export const PHONE_NEWS_TIMEOUT_MS = 1500;
export const PHONE_GEMINI_TIMEOUT_MS = 4000;
export const PHONE_WEATHER_GUARD_MS = 500;
export const PHONE_GEMINI_TOOL_ROUNDS = 2;

/** Run a task with a hard timeout so the caller always gets a reply. */
async function withTimeout(task, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Task timed out after ${ms} ms.`)),
      ms,
    );
  });
  try {
    return await Promise.race([Promise.resolve().then(task), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const PHONE_NEWS_FAILED_REPLY =
  'Sorry, I could not get the news right now. Please try again in a moment.';

// Slack on-demand sports lookups stay short so a reply is not delayed.
export const SPORTS_LOOKUP_TIMEOUT_MS = 2500;
// Slack cache-first reads refresh an empty cache once for only this long.
export const SLACK_CACHE_REFRESH_TIMEOUT_MS = 1200;
export const NEWS_STALE_REPLY =
  'I do not have fresh news right now. Please try again in a few minutes.';

export const WHICH_TEAM_REPLY =
  'Which Minnesota team do you mean? I can check the Vikings, Timberwolves, Twins, Wild, Lynx, or Minnesota United.';

export const SONG_NOT_FOUND_SPEECH =
  'I could not find that song. Try a song title or artist.';
const SLACK_SONG_TIMEOUT_MS = 2500;

const NEWS_PHRASES = new Set([
  'news',
  'current news',
  'latest news',
  "today's news",
  'todays news',
  'headlines',
  'latest headlines',
  'current headlines',
  "today's headlines",
  'top headlines',
  'breaking news',
  'top news',
  'world news',
  'us news',
  'national news',
]);

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTimeQuestion(text) {
  return (
    /^(?:what(?:'s| is| was)? )?(?:the )?(?:current )?time(?: is it| now)?$/.test(
      text,
    ) ||
    /^what time is it(?: right now| now)?$/.test(text) ||
    /^(?:tell|give) me (?:the )?(?:current )?time$/.test(text) ||
    /^time check$/.test(text)
  );
}

const MORNING_PHRASES = new Set(['is it morning', 'is it morning now']);

function isMorningQuestion(text) {
  return MORNING_PHRASES.has(text);
}

function formatMorningReply(now, timeZone = CHICAGO_TIME_ZONE) {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(now),
  );
  return hour < 12
    ? 'Yes, it is morning in Minneapolis.'
    : 'No, it is not morning in Minneapolis.';
}

const WEATHER_QUESTION_PATTERNS = [
  /^(?:how is|how's|what is|what's|can you tell me) (?:the )?weather(?: like)?(?: today| right now)?(?: in (.+))?$/,
  /^weather(?: today)?(?: in (.+))?$/,
  /^is it (?:snowing|raining)(?: in (.+))?$/,
];
// Any ask about the current temperature or how hot or cold it is counts,
// even with extra words such as "yes i need to know the curretn temp".
const WEATHER_TOPIC_RE =
  /\b(?:weather|forecast|temp|temps|temperature|temperatures)\b|\bhow\s+(?:hot|cold)\b|\bis\s+it\s+(?:snowing|raining)\b/;

function stripWeatherCity(raw) {
  const city = String(raw ?? '')
    .replace(
      /\b(?:right now|now|today|currently|please|outside|tomorrow)\b/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!city || /^(?:here|my area|my city|this area|town|home)$/.test(city)) {
    return DEFAULT_WEATHER_CITY;
  }
  return city;
}

/**
 * Find a phone weather question and the city after "in", if any. A question
 * with no city answers for Minneapolis; only a named other place changes it.
 */
export function parseWeatherQuestion(text) {
  const value = normalizeText(text);
  if (!value) {
    return { matched: false, city: '' };
  }
  for (const pattern of WEATHER_QUESTION_PATTERNS) {
    const match = pattern.exec(value);
    if (match) {
      return { matched: true, city: stripWeatherCity(match[1]) };
    }
  }
  if (WEATHER_TOPIC_RE.test(value)) {
    const place = /\b(?:in|for|at|near)\s+([a-z][a-z .'-]*)$/.exec(value);
    return {
      matched: true,
      city: place ? stripWeatherCity(place[1]) : DEFAULT_WEATHER_CITY,
    };
  }
  return { matched: false, city: '' };
}

const SPORTS_TEAM_PATTERNS = [
  ['vikings', /\bvikings?\b/],
  ['timberwolves', /\b(?:timberwolves|wolves)\b/],
  ['twins', /\btwins\b/],
  ['wild', /\bwild\b/],
  ['lynx', /\blynx\b/],
  ['minnesota-united', /\bminnesota united\b/],
];

const SPORTS_HINT =
  /\b(?:scores?|doing|plays?|playing|played|games?|won|win|lose|lost|results?|how's|how are|how did|how is|update|latest)\b/;

function isNextGameQuestion(value) {
  return (
    /\bnext (?:game|match|one|time)\b/.test(value) ||
    /\bwhen\b.*\b(?:play|plays|playing|game|match)\b/.test(value) ||
    /\bwho\b.*\b(?:play|plays|playing)\b/.test(value) ||
    /\bnext (?:play|plays|playing|opponent)\b/.test(value)
  );
}

function isLastGameQuestion(value) {
  return (
    /\b(?:last|previous|latest)\s+(?:game|match|one)\b/.test(value) ||
    /\b(?:last|previous|latest)\s+play(?:ed)?\b/.test(value) ||
    /\bplay(?:ed)?\s+last\b/.test(value) ||
    /\bhow did\b.*\bdo\b.*\blast\b/.test(value)
  );
}

// Short follow-ups with no team name: the team comes from recent messages.
const SPORTS_FOLLOW_UP_RE =
  /^(?:so |and |ok(?:ay)? |hey |please )*(?:when(?:'s| is) (?:there |the |their )?next (?:game|match|one)|when (?:is|are) (?:there|the|their) next (?:game|match)|when do they play(?: next)?|when do (?:they|we) play next|who do they play(?: next)?|what about (?:them|their next game|next game|that)|next game|and next game|when did they (?:last )?play(?: last)?|how did they do(?: last game)?|who did they play last|last game|previous game)\b/;

/** Find a Minnesota team key in any text, or '' when none is named. */
/** True for a message a model-free Slack fast path can answer. */
export function isSlackQuickQuestion(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return false;
  }
  const normalized = normalizeText(raw);
  return (
    isTimeQuestion(normalized) ||
    isDateQuestion(normalized) ||
    isMorningQuestion(normalized) ||
    parseWeatherQuestion(normalized).matched ||
    isNewsQuestion(normalized) ||
    parseSportsQuestion(normalized).matched ||
    isYouTubeLatestQuestion(raw) ||
    parseCalendarQuickQuestion(raw).matched ||
    parseContactQuestion(raw).matched ||
    parseArithmeticQuestion(raw).matched
  );
}

export function teamFromText(text) {
  const value = normalizeText(text);
  if (!value) {
    return '';
  }
  for (const [team, pattern] of SPORTS_TEAM_PATTERNS) {
    if (pattern.test(value)) {
      return team;
    }
  }
  return '';
}

/**
 * Find a sports question. A team name gives that team; a short follow-up such
 * as "when is there next game" returns matched with no team and followUp true
 * so the caller can resolve the team from recent history. Otherwise the
 * question asks about Minnesota sports in general.
 */
export function parseSportsQuestion(text) {
  const value = normalizeText(text);
  const none = {
    matched: false,
    team: '',
    nextGame: false,
    lastGame: false,
    followUp: false,
  };
  if (!value) {
    return none;
  }
  const lastGame = isLastGameQuestion(value);
  for (const [team, pattern] of SPORTS_TEAM_PATTERNS) {
    if (!pattern.test(value)) {
      continue;
    }
    if (SPORTS_HINT.test(value) || isNextGameQuestion(value) || lastGame) {
      return {
        matched: true,
        team,
        nextGame: !lastGame && isNextGameQuestion(value),
        lastGame,
        followUp: false,
      };
    }
    if (/^(?:what about|how about|and)\b/.test(value)) {
      return {
        matched: true,
        team,
        nextGame: /\bnext\b/.test(value),
        lastGame: /\b(?:last|previous)\b/.test(value),
        followUp: true,
      };
    }
  }
  if (
    /^(?:minnesota )?sports(?: today| scores)?$/.test(value) ||
    /^(?:minnesota )?scores(?: today)?$/.test(value) ||
    /^how are (?:the )?(?:minnesota )?teams(?: doing)?$/.test(value)
  ) {
    return {
      matched: true,
      team: '',
      nextGame: isNextGameQuestion(value),
      lastGame,
      followUp: false,
    };
  }
  if (SPORTS_FOLLOW_UP_RE.test(value)) {
    return { matched: true, team: '', nextGame: !lastGame, lastGame, followUp: true };
  }
  return none;
}

/**
 * Build a short spoken sports reply from cached summaries only. Never makes
 * a live call. Returns the stale line when no fresh copy is available.
 */
export function formatSportsReply(items, team = '') {
  const list = Array.isArray(items) ? items : [];
  const summaries = list
    .map((item) => String(item?.summary ?? '').trim())
    .filter(Boolean);
  if (summaries.length === 0) {
    return SPORTS_STALE_REPLY;
  }
  if (team) {
    const item = list.find((entry) => entry?.key === team);
    return String(item?.summary ?? '').trim() || SPORTS_STALE_REPLY;
  }
  return summaries.join(' ');
}

function isDateQuestion(text) {
  return (
    /^(?:what(?:'s| is| was)? )?(?:the )?(?:today'?s )?date(?: today| is it)?$/.test(
      text,
    ) ||
    /^what (?:day|date)(?: of the week)? is it(?: today)?$/.test(text) ||
    /^today'?s date$/.test(text)
  );
}

function isMusicRequest(rawText) {
  return /^(?:please\s+)?(?:play|put\s+on|iheart(?:radio)?|stream)\b/i.test(
    String(rawText ?? '').trim(),
  );
}

function isNewsQuestion(text) {
  if (NEWS_PHRASES.has(text)) {
    return true;
  }
  const withoutPrefix = text
    .replace(
      /^(?:what(?:'s| is| are)|tell me|give me|show me|read me|get me|do you have any|any)\s+/,
      '',
    )
    .replace(/^(?:the|some|me)\s+/, '')
    .replace(/\s+(?:right now|now|today|please|for me)$/, '')
    .trim();
  return NEWS_PHRASES.has(withoutPrefix);
}

function formatTimeReply(now, timeZone = CHICAGO_TIME_ZONE) {
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(now);
  return `It is ${time} in Minneapolis.`;
}

function formatDateReply(now, timeZone = CHICAGO_TIME_ZONE) {
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(now);
  return `Today is ${date} in Minneapolis.`;
}

/**
 * Short spoken song list: up to 3 titles with artist, never raw links.
 */
export function formatSongSpeech(songs) {
  const items = (Array.isArray(songs) ? songs : [])
    .slice(0, 3)
    .map((song) => {
      const title = String(song?.title ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      const artist = String(song?.artist ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) {
        return '';
      }
      return artist ? `${title} by ${artist}` : title;
    })
    .filter(Boolean);
  if (items.length === 0) {
    return '';
  }
  const label =
    items.length === 1
      ? 'I found this song: '
      : `I found ${items.length} songs: `;
  return `${label}${items.join('. ')}.`;
}

/**
 * Short spoken station list: up to 3 station names with city and frequency,
 * never raw links.
 */
export function formatStationSpeech(stations) {
  const list = (Array.isArray(stations) ? stations : []).slice(0, 3);
  if (list.length === 0) {
    return STATION_NOT_FOUND_REPLY;
  }
  const items = list.map((station) => {
    const name =
      String(station?.name ?? '')
        .replace(/\s+/g, ' ')
        .trim() || 'iHeartRadio station';
    const detail = String(station?.detail ?? '')
      .replace(/\s*·\s*/g, ', ')
      .replace(/\s+,/g, ',')
      .replace(/,\s*,/g, ',')
      .replace(/\s+/g, ' ')
      .trim();
    return detail ? `${name}, ${detail}` : name;
  });
  const label =
    list.length === 1
      ? 'I found this station: '
      : `I found ${list.length} stations: `;
  return `${label}${items.join('. ')}.`;
}

/**
 * Short spoken headlines: up to 3 plain titles, no links.
 */
export function formatNewsSpeech(items) {
  const titles = (Array.isArray(items) ? items : [])
    .map((item) =>
      String(item?.title ?? '')
        .replace(/\s+/g, ' ')
        .replace(/[.!?]+$/, '')
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 3);
  if (titles.length === 0) {
    return PHONE_NEWS_FAILED_REPLY;
  }
  return `Headlines: ${titles.join('. ')}.`;
}

/**
 * Phone-only fast paths. They run before Dialogflow and Gemini so a call gets
 * a quick spoken answer. Returns { handled: true, reply } when it answers, or
 * { handled: false } to let the shared brain handle the question.
 */
export async function runPhoneFastPath({
  text,
  now = () => new Date(),
  radioLookup = lookupIheartStations,
  songLookup = searchSongs,
  slackLinks = false,
  slackPriority = false,
  newsSearch = searchNewsItems,
  weatherLookup = lookupPhoneWeather,
  readWeather,
  readNews,
  youtubeLatestLookup,
  calendarLookup,
  pcLookup,
  messageLookup,
  notify,
  picture,
  pictureError,
  pictureLookup,
  versionLookup,
  contactLookup,
  history = [],
  userId = '',
  readSports = () => ({ fresh: false, hasData: false, ageMs: null, items: [] }),
  sportsFetch,
  nextGameLookup,
  lastGameLookup = lookupLastGame,
  sportsTeam = '',
  conversationKey = '',
  channel = '',
  source = '',
  isDm = false,
  stationListStore = null,
  logger = console,
} = {}) {
  const raw = String(text ?? '').trim();
  const normalized = normalizeText(raw);
  if (!normalized) {
    return { handled: false, reply: '' };
  }

  // "play one", "play 2", "the first one", "open link 1": pick from the
  // last station list shown in this chat instead of searching again.
  const selection = parseStationSelection(raw);
  if (selection) {
    const list = stationListStore?.get?.(conversationKey) ?? [];
    if (list.length > 0) {
      const station = list[selection.index - 1];
      if (!station) {
        return { handled: true, reply: stationPickOutOfRangeReply(list.length) };
      }
      return {
        handled: true,
        reply: formatSelectedStation(station, { slackLinks }),
      };
    }
    // "play one" with no list must not turn into a random station search.
    // "open link 1" with no list may still be a web page link.
    if (!selection.open) {
      return { handled: true, reply: STATION_PICK_NO_LIST_REPLY };
    }
  }

  // Version and latest-update questions answer from the running build, never
  // from Dialogflow or the AI.
  if (isVersionQuestion(raw)) {
    const reply =
      typeof versionLookup === 'function' ? versionLookup() : buildVersionReply();
    return { handled: true, reply: String(reply) };
  }

  if (isTimeQuestion(normalized)) {
    return { handled: true, reply: formatTimeReply(now()) };
  }
  if (isDateQuestion(normalized)) {
    return { handled: true, reply: formatDateReply(now()) };
  }
  if (isMorningQuestion(normalized)) {
    return { handled: true, reply: formatMorningReply(now()) };
  }

  // PC actions for Mike's own Slack DM. Other users, other channels, and the
  // phone line get a plain refusal from the PC service before any bridge call.
  if (typeof pcLookup === 'function') {
    try {
      const pcOutcome = await pcLookup(raw, {
        conversationKey,
        history,
        userId,
        channel,
        ...(source ? { source } : {}),
        ...(isDm === true ? { isDm: true } : {}),
      });
      if (pcOutcome?.handled && pcOutcome.reply) {
        return {
          handled: true,
          reply: String(pcOutcome.reply),
          ...(source !== 'phone' && pcOutcome.image
            ? { image: pcOutcome.image }
            : {}),
        };
      }
    } catch (error) {
      logger?.error?.('PC action path failed: %s', error?.message ?? error);
    }
  }

  // Drive picture lookup and its numbered choice follow-ups. It lists every
  // image in the named folder by mime type and never guesses a face.
  if (typeof pictureLookup === 'function') {
    try {
      const picture = await pictureLookup(raw, {
        conversationKey,
        history,
        userId,
      });
      if (picture?.handled && picture.reply) {
        return {
          handled: true,
          reply: String(picture.reply),
          ...(source !== 'phone' && Array.isArray(picture.blocks)
            ? { blocks: picture.blocks }
            : {}),
          ...(source !== 'phone' && picture.image
            ? { image: picture.image }
            : {}),
          ...(source !== 'phone' &&
          Array.isArray(picture.images) &&
          picture.images.length > 0
            ? { images: picture.images }
            : {}),
        };
      }
    } catch (error) {
      logger?.error?.('Drive picture path failed: %s', error?.message ?? error);
    }
  }

  // Text, Messenger, and call requests and their yes/no/link follow-ups go
  // through the direct PC bridge path, never the AI.
  if (typeof messageLookup === 'function') {
    try {
      const outgoing = await messageLookup(raw, {
        conversationKey,
        history,
        userId,
        ...(source ? { source } : {}),
        ...(isDm === true ? { isDm: true } : {}),
        ...(typeof notify === 'function' ? { notify } : {}),
        ...(picture ? { picture } : {}),
        ...(pictureError ? { pictureError } : {}),
      });
      if (outgoing?.handled && outgoing.reply) {
        return {
          handled: true,
          reply: String(outgoing.reply),
          ...(source !== 'phone' && Array.isArray(outgoing.blocks)
            ? { blocks: outgoing.blocks }
            : {}),
        };
      }
    } catch (error) {
      logger?.error?.('Message send path failed: %s', error?.message ?? error);
    }
  }

  // Saved Google Contacts: phone, email, and name questions answer without
  // Dialogflow or Gemini, so they cannot time out or refuse the lookup.
  if (
    typeof contactLookup === 'function' &&
    (parseContactQuestion(raw).matched || hasPendingContactChoice(conversationKey))
  ) {
    try {
      const contact = await contactLookup(raw, {
        conversationKey,
        history,
        userId,
      });
      if (contact?.matched && contact.reply) {
        return { handled: true, reply: String(contact.reply) };
      }
    } catch (error) {
      logger?.error?.('Contact lookup failed: %s', error?.message ?? error);
    }
  }

  const weather = parseWeatherQuestion(normalized);
  if (weather.matched) {
    if (slackPriority) {
      const cached = typeof readWeather === 'function' ? readWeather(weather.city) : null;
      if (cached?.fresh && cached.data) {
        return { handled: true, reply: formatWeatherReply(cached.data) };
      }
      if (cached?.hasData && cached.data) {
        return {
          handled: true,
          reply: formatWeatherReply({ ...cached.data, stale: true }),
        };
      }
      // Empty cache: refresh once with a short limit, then answer.
      try {
        const current = await withTimeout(
          () =>
            weatherLookup(weather.city, {
              timeoutMs: SLACK_CACHE_REFRESH_TIMEOUT_MS,
            }),
          SLACK_CACHE_REFRESH_TIMEOUT_MS + 300,
        );
        if (!current || !Number.isFinite(Number(current.temperature))) {
          throw new Error('Weather lookup returned no temperature.');
        }
        return { handled: true, reply: formatWeatherReply(current) };
      } catch (error) {
        logger?.error?.(
          'Slack weather lookup failed: %s',
          error?.message ?? error,
        );
        return { handled: true, reply: PHONE_WEATHER_FAILED_REPLY };
      }
    }
    try {
      const current = await withTimeout(
        () =>
          weatherLookup(weather.city, {
            timeoutMs: PHONE_WEATHER_TIMEOUT_MS,
          }),
        PHONE_WEATHER_TIMEOUT_MS + PHONE_WEATHER_GUARD_MS,
      );
      if (!current || !Number.isFinite(Number(current.temperature))) {
        throw new Error('Weather lookup returned no temperature.');
      }
      return { handled: true, reply: formatWeatherReply(current) };
    } catch (error) {
      logger?.error?.(
        'Phone weather lookup failed: %s',
        error?.message ?? error,
      );
      return { handled: true, reply: PHONE_WEATHER_FAILED_REPLY };
    }
  }

  // Slack answers news from cache before sports. A stale copy gets a plain
  // stale line with no slow lookup. An empty cache refreshes once, briefly.
  if (slackPriority && isNewsQuestion(normalized)) {
    const cached = typeof readNews === 'function' ? readNews() : null;
    if (cached?.fresh && Array.isArray(cached.items) && cached.items.length > 0) {
      return { handled: true, reply: formatNewsSpeech(cached.items) };
    }
    if (cached?.hasData) {
      return { handled: true, reply: NEWS_STALE_REPLY };
    }
    try {
      const items = await withTimeout(
        () =>
          newsSearch('current news', {
            timeoutMs: SLACK_CACHE_REFRESH_TIMEOUT_MS,
          }),
        SLACK_CACHE_REFRESH_TIMEOUT_MS + 300,
      );
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('News lookup returned no items.');
      }
      return { handled: true, reply: formatNewsSpeech(items) };
    } catch (error) {
      logger?.error?.('Slack news lookup failed: %s', error?.message ?? error);
      return { handled: true, reply: NEWS_STALE_REPLY };
    }
  }

  const sports = parseSportsQuestion(normalized);
  if (sports.matched) {
    const team = sports.team || sportsTeam || '';
    const gameTimeoutMs = slackPriority
      ? SLACK_CACHE_REFRESH_TIMEOUT_MS
      : SPORTS_LOOKUP_TIMEOUT_MS;
    // A follow-up with no team and no known recent team goes to the AI.
    if (!team && sports.followUp) {
      return { handled: false, reply: '' };
    }
    // Next-game and last-game questions use the ESPN team schedule. A failed
    // call says the score service did not answer, never the stale line.
    const gameLookup = sports.nextGame
      ? nextGameLookup
      : sports.lastGame
        ? lastGameLookup
        : null;
    if (team && gameLookup && typeof gameLookup === 'function') {
      try {
        const summary = await gameLookup(team, {
          timeoutMs: gameTimeoutMs,
        });
        if (summary) {
          return { handled: true, reply: summary };
        }
      } catch (error) {
        logger?.error?.(
          'Sports game lookup failed: %s',
          error?.message ?? error,
        );
        return { handled: true, reply: SPORTS_SERVICE_FAILED_REPLY };
      }
    }
    let cache = { fresh: false, hasData: false, items: [] };
    try {
      cache = await readSports();
    } catch (error) {
      logger?.error?.(
        'Sports cache read failed: %s',
        error?.message ?? error,
      );
    }
    let items =
      cache?.fresh && Array.isArray(cache.items) ? cache.items : [];
    if (slackPriority) {
      // Slack: a stale copy gets a plain stale line at once. An empty cache
      // refreshes once with a short limit, then answers.
      if (items.length > 0) {
        return { handled: true, reply: formatSportsReply(items, team) };
      }
      if (cache?.hasData) {
        return { handled: true, reply: SPORTS_STALE_REPLY };
      }
      if (typeof sportsFetch === 'function') {
        try {
          const fetched = await withTimeout(
            () =>
              sportsFetch({ timeoutMs: SLACK_CACHE_REFRESH_TIMEOUT_MS }),
            SLACK_CACHE_REFRESH_TIMEOUT_MS + 300,
          );
          if (Array.isArray(fetched) && fetched.length > 0) {
            items = fetched;
          }
        } catch (error) {
          logger?.error?.(
            'Slack sports on-demand lookup failed: %s',
            error?.message ?? error,
          );
          return { handled: true, reply: SPORTS_SERVICE_FAILED_REPLY };
        }
      }
      if (items.length === 0) {
        return { handled: true, reply: SPORTS_STALE_REPLY };
      }
      return { handled: true, reply: formatSportsReply(items, team) };
    }
    // Phone: empty or stale cache asks ESPN once for fresh summaries.
    if (items.length === 0 && typeof sportsFetch === 'function') {
      try {
        const fetched = await sportsFetch({
          timeoutMs: SPORTS_LOOKUP_TIMEOUT_MS,
        });
        if (Array.isArray(fetched) && fetched.length > 0) {
          items = fetched;
        }
      } catch (error) {
        logger?.error?.(
          'Sports on-demand lookup failed: %s',
          error?.message ?? error,
        );
        return { handled: true, reply: SPORTS_SERVICE_FAILED_REPLY };
      }
    }
    if (items.length === 0) {
      return { handled: true, reply: SPORTS_STALE_REPLY };
    }
    return {
      handled: true,
      reply: formatSportsReply(items, team),
    };
  }

  // Slack quick answers that need no model: YouTube latest lookup, calendar
  // today or next, and plain arithmetic. None of these fall through to the AI
  // when the tool answers or plainly fails.
  if (slackPriority) {
    if (
      isYouTubeLatestQuestion(raw) &&
      typeof youtubeLatestLookup === 'function'
    ) {
      try {
        const youtubeReply = await youtubeLatestLookup({
          text: raw,
          history,
          userId,
          conversationKey,
        });
        if (typeof youtubeReply === 'string' && youtubeReply.trim()) {
          return { handled: true, reply: youtubeReply.trim() };
        }
      } catch (error) {
        logger?.error?.('Slack YouTube lookup failed: %s', error?.message ?? error);
      }
    }
    if (typeof calendarLookup === 'function') {
      try {
        const calendar = await calendarLookup(raw);
        if (calendar?.matched && calendar.reply) {
          return { handled: true, reply: String(calendar.reply) };
        }
      } catch (error) {
        logger?.error?.('Slack calendar lookup failed: %s', error?.message ?? error);
      }
    }
    const arithmetic = parseArithmeticQuestion(raw);
    if (arithmetic.matched) {
      return { handled: true, reply: arithmetic.reply };
    }
  }

  const songRequest = isSongRequest(raw);
  if (songRequest) {
    let songs = [];
    try {
      songs = await songLookup(raw, {
        timeoutMs: slackLinks ? SLACK_SONG_TIMEOUT_MS : PHONE_RADIO_TIMEOUT_MS,
        maxMatches: slackLinks ? 5 : 3,
      });
    } catch (error) {
      logger?.error?.(
        'Song lookup failed: %s',
        error?.message ?? error,
      );
    }
    if (slackLinks) {
      let stations = [];
      try {
        stations = await radioLookup(raw, {
          timeoutMs: PHONE_RADIO_TIMEOUT_MS,
          maxMatches: 5,
        });
      } catch (error) {
        logger?.error?.(
          'Slack radio lookup failed: %s',
          error?.message ?? error,
        );
      }
      const parts = [formatSongResults(songs) || formatSongFallback(raw)];
      if (Array.isArray(stations) && stations.length > 0) {
        stationListStore?.save?.(conversationKey, stations.slice(0, 5));
        parts.push(formatStationResults(stations));
      }
      return { handled: true, reply: parts.join('\n\n') };
    }
    const songSpeech = formatSongSpeech(songs);
    if (songSpeech) {
      return { handled: true, reply: songSpeech };
    }
    // No song found: fall through to station matches below.
  }

  if (isMusicRequest(raw) || songRequest) {
    let query = normalizeStationQuery(raw);
    const defaultRequest = isDefaultStationQuery(query);
    if (defaultRequest) {
      query = DEFAULT_STATION_QUERY;
    }
    if (!query) {
      return {
        handled: true,
        reply: songRequest ? SONG_NOT_FOUND_SPEECH : STATION_EMPTY_QUERY_REPLY,
      };
    }
    try {
      const found = await radioLookup(query, {
        timeoutMs: PHONE_RADIO_TIMEOUT_MS,
        maxMatches: slackLinks ? 5 : 3,
      });
      // "play music" and "play" with no station name use local Minneapolis
      // stations only, never random stations from other states.
      const stations =
        defaultRequest && Array.isArray(found)
          ? filterLocalStations(found)
          : found;
      if (Array.isArray(stations) && stations.length > 0) {
        stationListStore?.save?.(
          conversationKey,
          slackLinks ? stations.slice(0, 5) : stations.slice(0, 3),
        );
      }
      if (songRequest && (!Array.isArray(stations) || stations.length === 0)) {
        return { handled: true, reply: SONG_NOT_FOUND_SPEECH };
      }
      return {
        handled: true,
        reply: slackLinks
          ? formatStationResults(stations)
          : formatStationSpeech(stations),
      };
    } catch (error) {
      logger?.error?.(
        'Phone radio lookup failed: %s',
        error?.message ?? error,
      );
      return {
        handled: true,
        reply: songRequest ? SONG_NOT_FOUND_SPEECH : STATION_SEARCH_FAILED_REPLY,
      };
    }
  }

  if (isNewsQuestion(normalized)) {
    try {
      const items = await newsSearch('current news', {
        timeoutMs: PHONE_NEWS_TIMEOUT_MS,
      });
      return { handled: true, reply: formatNewsSpeech(items) };
    } catch (error) {
      logger?.error?.('Phone news lookup failed: %s', error?.message ?? error);
      return { handled: true, reply: PHONE_NEWS_FAILED_REPLY };
    }
  }

  return { handled: false, reply: '' };
}
