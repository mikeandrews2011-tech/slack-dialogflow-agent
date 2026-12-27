const ESPN_SITE_BASE = 'https://site.web.api.espn.com/apis/site/v2/sports';

export const ESPN_SCOREBOARD_URLS = {
  nfl: `${ESPN_SITE_BASE}/football/nfl/scoreboard`,
  nba: `${ESPN_SITE_BASE}/basketball/nba/scoreboard`,
  mlb: `${ESPN_SITE_BASE}/baseball/mlb/scoreboard`,
  nhl: `${ESPN_SITE_BASE}/hockey/nhl/scoreboard`,
  wnba: `${ESPN_SITE_BASE}/basketball/wnba/scoreboard`,
  mls: `${ESPN_SITE_BASE}/soccer/usa.1/scoreboard`,
};

// Full season schedule for each Minnesota team. Used for next-game questions
// that the scoreboard cannot answer.
export const ESPN_TEAM_SCHEDULE_URLS = {
  nfl: `${ESPN_SITE_BASE}/football/nfl/teams/min/schedule`,
  nba: `${ESPN_SITE_BASE}/basketball/nba/teams/min/schedule`,
  mlb: `${ESPN_SITE_BASE}/baseball/mlb/teams/min/schedule`,
  nhl: `${ESPN_SITE_BASE}/hockey/nhl/teams/min/schedule`,
  wnba: `${ESPN_SITE_BASE}/basketball/wnba/teams/min/schedule`,
  mls: `${ESPN_SITE_BASE}/soccer/usa.1/teams/min/schedule`,
};

export const SPORTS_TEAMS = [
  { key: 'vikings', name: 'Vikings', league: 'nfl', abbreviation: 'min' },
  { key: 'timberwolves', name: 'Timberwolves', league: 'nba', abbreviation: 'min' },
  { key: 'twins', name: 'Twins', league: 'mlb', abbreviation: 'min' },
  { key: 'wild', name: 'Wild', league: 'nhl', abbreviation: 'min' },
  { key: 'lynx', name: 'Lynx', league: 'wnba', abbreviation: 'min' },
  { key: 'minnesota-united', name: 'Minnesota United', league: 'mls', abbreviation: 'min' },
];

export const SPORTS_STALE_REPLY =
  'I do not have a fresh score right now. Please try again in a few minutes.';

export const SPORTS_SERVICE_FAILED_REPLY =
  'The score service did not answer. Please try again in a moment.';

const DEFAULT_TIMEOUT_MS = 8000;
const NEXT_GAME_TIMEOUT_MS = 4000;

export function findSportsTeam(key) {
  const want = String(key ?? '').trim().toLowerCase();
  return SPORTS_TEAMS.find((team) => team.key === want) ?? null;
}

async function getJson(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new Error(`ESPN API returned HTTP ${response.status}.`);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object') {
    throw new Error('ESPN API returned no data.');
  }
  return data;
}

function teamName(competitor, fallback = 'their opponent') {
  const team = competitor?.team ?? {};
  return (
    String(
      team.displayName ?? team.shortDisplayName ?? team.name ?? '',
    ).trim() || fallback
  );
}

function scoreOf(competitor) {
  const value = Number(competitor?.score);
  return Number.isFinite(value) ? value : null;
}

function formatGameTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const datePart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(date);
  const timePart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `${datePart} at ${timePart}`;
}

function teamLabel(team) {
  return team.name === 'Minnesota United' ? team.name : `The ${team.name}`;
}

function matchesForTeam(abbreviation, events) {
  const want = String(abbreviation ?? '').toLowerCase();
  const matches = [];
  for (const event of Array.isArray(events) ? events : []) {
    const competition =
      event?.competitions?.[0] ?? event?.competition ?? null;
    const competitors = Array.isArray(competition?.competitors)
      ? competition.competitors
      : [];
    const ours = competitors.find(
      (item) =>
        String(item?.team?.abbreviation ?? '').toLowerCase() === want,
    );
    if (!ours) {
      continue;
    }
    const theirs = competitors.find((item) => item !== ours) ?? null;
    const status = competition?.status?.type ?? event?.status?.type ?? {};
    const state = String(status.state ?? '').toLowerCase();
    matches.push({
      state,
      completed: Boolean(status.completed) || state === 'post',
      date: event?.date ?? '',
      ours,
      theirs,
    });
  }
  return matches;
}

function scoreLine(ours, theirs) {
  const ourScore = scoreOf(ours);
  const theirScore = scoreOf(theirs);
  if (ourScore === null || theirScore === null) {
    return '';
  }
  return `${ourScore} to ${theirScore}`;
}

/**
 * Short plain summary for one team: live game, latest final score, or the
 * next game time when there is no live or final game.
 */
export function summarizeTeam(team, events) {
  const label = teamLabel(team);
  const matches = matchesForTeam(team.abbreviation, events);
  if (matches.length === 0) {
    return `${label} have no recent games.`;
  }

  const live = matches.find((match) => match.state === 'in');
  if (live) {
    const opponent = teamName(live.theirs);
    const score = scoreLine(live.ours, live.theirs);
    if (!score) {
      return `${label} are playing the ${opponent}.`;
    }
    const ourScore = scoreOf(live.ours);
    const theirScore = scoreOf(live.theirs);
    const verb =
      ourScore > theirScore
        ? 'lead'
        : ourScore < theirScore
          ? 'trail'
          : 'are tied with the';
    if (verb === 'are tied with the') {
      return `${label} and the ${opponent} are tied ${score}.`;
    }
    return `${label} are playing the ${opponent} and ${verb} ${score}.`;
  }

  const finals = matches
    .filter((match) => match.completed)
    .sort((a, b) => new Date(b.date) - new Date(a.date));
  if (finals.length > 0) {
    const last = finals[0];
    const opponent = teamName(last.theirs);
    const ourScore = scoreOf(last.ours);
    const theirScore = scoreOf(last.theirs);
    if (ourScore === null || theirScore === null) {
      return `${label} last played the ${opponent}.`;
    }
    const outcome =
      ourScore > theirScore
        ? 'won'
        : ourScore < theirScore
          ? 'lost'
          : 'tied';
    return `${label} last played the ${opponent} and ${outcome} ${ourScore} to ${theirScore}.`;
  }

  const upcoming = matches
    .filter((match) => match.state === 'pre')
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  if (upcoming.length > 0) {
    const next = upcoming[0];
    const opponent = teamName(next.theirs);
    const when = formatGameTime(next.date);
    return when
      ? `${label} next play the ${opponent} on ${when}.`
      : `${label} next play the ${opponent}.`;
  }

  return `${label} have no recent games.`;
}

/** Build the next-game line for one team from schedule events. */
export function formatNextGame(team, events, now = () => Date.now()) {
  const label = teamLabel(team);
  const current = Number(now());
  const matches = matchesForTeam(team.abbreviation, events);
  const upcoming = matches
    .filter((match) => {
      const time = new Date(match.date).getTime();
      if (!Number.isFinite(time)) {
        return false;
      }
      return match.state === 'pre' && time > current;
    })
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  if (upcoming.length === 0) {
    return `${label} have no next game on the schedule right now.`;
  }
  const next = upcoming[0];
  const opponent = teamName(next.theirs);
  const when = formatGameTime(next.date);
  return when
    ? `${label} next play the ${opponent} on ${when}.`
    : `${label} next play the ${opponent}.`;
}

/** Build the last-game line for one team from schedule events. */
export function formatLastGame(team, events, now = () => Date.now()) {
  const label = teamLabel(team);
  const current = Number(now());
  const matches = matchesForTeam(team.abbreviation, events)
    .filter((match) => {
      const time = new Date(match.date).getTime();
      return Number.isFinite(time) && match.completed && time <= current;
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));
  if (matches.length === 0) {
    return `${label} have no last game on the schedule right now.`;
  }
  const last = matches[0];
  const opponent = teamName(last.theirs);
  const when = formatGameTime(last.date);
  const ourScore = scoreOf(last.ours);
  const theirScore = scoreOf(last.theirs);
  let result = '';
  if (ourScore !== null && theirScore !== null) {
    const outcome =
      ourScore > theirScore ? 'won' : ourScore < theirScore ? 'lost' : 'tied';
    result =
      outcome === 'tied'
        ? ` and tied ${ourScore} to ${theirScore}`
        : ` and ${outcome} ${ourScore} to ${theirScore}`;
  }
  return `${label} last played the ${opponent}${when ? ` on ${when}` : ''}${result}.`;
}

async function fetchTeamEvents(teamKey, fetchImpl, timeoutMs) {
  const team = findSportsTeam(teamKey);
  if (!team) {
    throw new Error('Unknown team.');
  }
  const url = ESPN_TEAM_SCHEDULE_URLS[team.league];
  const data = await getJson(url, fetchImpl, timeoutMs);
  return { team, events: Array.isArray(data?.events) ? data.events : [] };
}

/**
 * Fetch one team's next game from its ESPN season schedule. Throws when ESPN
 * does not answer so the caller can say the score service did not answer.
 */
export async function lookupNextGame(
  teamKey,
  { fetchImpl = fetch, timeoutMs = NEXT_GAME_TIMEOUT_MS, now = () => Date.now() } = {},
) {
  const { team, events } = await fetchTeamEvents(teamKey, fetchImpl, timeoutMs);
  return formatNextGame(team, events, now);
}

/** Fetch one team's last completed game from its ESPN season schedule. */
export async function lookupLastGame(
  teamKey,
  { fetchImpl = fetch, timeoutMs = NEXT_GAME_TIMEOUT_MS, now = () => Date.now() } = {},
) {
  const { team, events } = await fetchTeamEvents(teamKey, fetchImpl, timeoutMs);
  return formatLastGame(team, events, now);
}

/**
 * Fetch free ESPN scoreboards for the Minnesota teams and build plain spoken
 * summaries. Throws on any league failure so the cache keeps its last copy.
 */
export async function fetchSportsSummaries({
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const leagues = Object.keys(ESPN_SCOREBOARD_URLS);
  const entries = await Promise.all(
    leagues.map(async (league) => {
      const data = await getJson(
        ESPN_SCOREBOARD_URLS[league],
        fetchImpl,
        timeoutMs,
      );
      return [league, Array.isArray(data?.events) ? data.events : []];
    }),
  );
  const byLeague = Object.fromEntries(entries);
  return SPORTS_TEAMS.map((team) => ({
    key: team.key,
    team: team.name,
    summary: summarizeTeam(team, byLeague[team.league] ?? []),
  }));
}
