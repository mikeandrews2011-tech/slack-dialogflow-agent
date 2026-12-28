// Honest project status. The bot has no team, studio, voice-over people, or
// deadlines. It may only report the real project request text and sent time
// from the project record, or say plainly that nothing was sent or is running.

export const NO_PROJECT_RECORD_REPLY =
  'No project request was sent, and nothing is being built. I cannot do that work myself.';
export const PROJECT_RECORD_UNAVAILABLE_REPLY =
  'I cannot read the project record right now. I have no real project status. I cannot do that work myself.';
export const NO_RUNNING_PROJECT_REPLY =
  'Nothing is running right now, and I cannot do that work myself. I have no real project status to report.';

const PROJECT_STATUS_RE =
  /\b(?:what(?:'s| is| happened| happen|s)?\s+(?:with|to)\s+(?:our|the|my)\s+project|how(?:'s| is| did| goes)?\s+(?:our|the|my)\s+project(?:\s+(?:going|doing))?|(?:our|my)\s+project(?:\s+(?:status|progress|update))?|project\s+(?:status|progress|update)|status\s+of\s+(?:our|the|my)\s+project|what\s+(?:is|are)\s+(?:you|we)\s+(?:doing|building|making)\s+(?:on|for)\s+(?:our|the|my)\s+project)\b/i;

/** True when the user asks for the status of a project they started. */
export function isProjectStatusQuestion(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return Boolean(value) && PROJECT_STATUS_RE.test(value);
}

/** Return the request details from one project_request history row. */
export function projectDetailsFromRow(row) {
  const answer = String(row?.answer ?? '');
  const match = answer.match(/^\s*PROJECT REQUEST:\s*([^\n]+)/i);
  const details = match ? match[1].trim() : '';
  if (details && details !== '(no details yet)') {
    return details;
  }
  const question = String(row?.question ?? '').replace(/\s+/g, ' ').trim();
  return question || '(no details)';
}

/** Return the newest relayed project request row, or null when there is none. */
export function latestProjectRequest(rows) {
  const list = Array.isArray(rows) ? rows : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const row = list[index];
    if (row?.kind === 'project_request') {
      return row;
    }
  }
  return null;
}

/**
 * Turn a BigQuery TIMESTAMP value into a normal readable time. BigQuery REST
 * can send a timestamp as seconds in scientific notation (for example
 * 1.798493192132E9). A value that is not a real time is dropped.
 */
export function normalizeRecordTime(value) {
  const rawValue =
    value && typeof value === 'object' && 'value' in value ? value.value : value;
  const raw = String(rawValue ?? '').trim();
  if (!raw) {
    return '';
  }
  if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
    const number = Number(raw);
    if (!Number.isFinite(number)) {
      return '';
    }
    const ms = Math.abs(number) < 1e11 ? number * 1000 : number;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? '' : raw;
}

/** Reply that reports only the real project record text and sent time. */
export function formatProjectRecordReply(record) {
  const details = projectDetailsFromRow(record);
  const ts = normalizeRecordTime(record?.ts);
  const when = ts ? ` It was sent at ${ts}.` : '';
  return `I sent this project request: ${details}.${when} I have no other status.`;
}

const PROGRESS_PATTERNS = [
  /\b(?:project|cartoon|video|film|movie|animation|image|picture|song|app|website|script|storyboard)\b[^.!?\n]{0,60}\b(?:started|begun|began|in progress|under\s*way|being (?:built|made|created|animated|produced|written)|is finished|is complete|is ready)\b/i,
  /\b(?:team|studio|crew|staff|animators?|designers?|editors?|voice[\s-]?over(?:\s+talent)?|talent|storyboard|script|key[\s-]?frame(?:s|\s+models?)?|production team)\b[^.!?\n]{0,60}\b(?:has|have|had|is|are|was|were|been)?\s*(?:begun|began|started|finished|complete[ds]?|booked|hired|staffed|scheduled|recorded|sketched|working|under\s*way|in progress|drafted|written|rendered|ready|assigned)\b/i,
  /\b(?:voice[\s-]?over|talent|studio|team|animators?|editors?)\b[^.!?\n]{0,40}\b(?:booked|hired|staffed|scheduled|assigned)\b/i,
  /\b(?:rough cut|final cut|final video|voice[\s-]?over talent|key[\s-]?frame models?)\b/i,
  /\b(?:is|are|was|were|has been|have been|being)\s+(?:booked|staffed|hired|scheduled|recorded|sketched|animated|rendered|produced)\b/i,
  /\bwe expect\b[^.!?\n]{0,80}\b(?:rough cut|final|video|cartoon|film|animation|deliver|ready|done)\b/i,
  /\b(?:by early|within (?:a few|two|three|four|five|ten|\d+)\s+(?:days?|weeks?))\b[^.!?\n]{0,40}\b(?:ready|done|finished|complete|deliver)\b/i,
  /\b(?:has|have) (?:begun|started) (?:building|working on|making|creating|animating|recording)\b/i,
];

/** Find progress claims that have no real source. */
export function findProgressClaims(text) {
  const value = String(text ?? '');
  const claims = [];
  for (const pattern of PROGRESS_PATTERNS) {
    const match = value.match(pattern);
    if (match && !claims.includes(match[0])) {
      claims.push(match[0]);
    }
  }
  return claims;
}

/** Honest reply used when an AI reply claims project progress. */
export function honestProgressReply(projectRecord) {
  if (projectRecord) {
    return `${formatProjectRecordReply(projectRecord)} I cannot do the work myself.`;
  }
  return NO_RUNNING_PROJECT_REPLY;
}

/**
 * Block AI replies that claim project work is in progress, started, booked,
 * staffed, scheduled, or finished unless the same words came from a real tool
 * result or project record in this turn.
 */
export function checkProgressClaims(
  replyText,
  { projectRecord = null, sourceText = '' } = {},
) {
  const text = String(replyText ?? '');
  const source = String(sourceText ?? '').toLowerCase();
  const claims = findProgressClaims(text).filter(
    (claim) => !source || !source.includes(claim.toLowerCase()),
  );
  if (claims.length === 0) {
    return { ok: true, reply: text, claims: [] };
  }
  return {
    ok: false,
    reply: honestProgressReply(projectRecord),
    claims,
  };
}
