import { createHash } from 'node:crypto';

import {
  answerMessage,
  DIALOGFLOW_ERROR_REPLY,
  needsSmartAnswer,
  SMART_FALLBACK_REPLY,
} from './brain.js';
import { MAX_MEMORY_MESSAGES } from './conversation-flow.js';
import { HELP_REPLY } from './help.js';
import {
  formatProjectRecordReply,
  isProjectStatusQuestion,
  latestProjectRequest,
  NO_PROJECT_RECORD_REPLY,
  PROJECT_RECORD_UNAVAILABLE_REPLY,
} from './project-record.js';
import { verifyReplyLinks } from './reply-links.js';
import { parseCalendarQuickQuestion } from './calendar-quick.js';
import {
  hasPendingContactChoice,
  parseContactQuestion,
} from './contacts.js';
import { talkLiveBlocks } from './talk-live.js';
import { isDrivePictureRequest } from './drive-pictures.js';
import {
  MAX_PICTURE_BYTES,
  buildPictureFilename,
  isPictureSendRequest,
  parsePictureSendRequest,
  sniffImageMime,
} from './picture-send.js';
import {
  isPictureFollowUpText,
  resolvePictureFollowUp,
} from './picture-memory.js';
import { isVersionQuestion } from './version.js';
import { hasMessengerChatLink, isMessageSendRequest } from './messaging.js';
import { isPcActionRequest } from './pc.js';
import { isYouTubeLatestQuestion } from './tools.js';
import {
  isSlackQuickQuestion,
  parseSportsQuestion,
  teamFromText,
  WHICH_TEAM_REPLY,
} from './phone.js';
import {
  AUDIO_FAILURE_REPLY,
  audioFilename,
  audioMimeType,
  isAudioLikeFile,
  isSupportedAudioFile,
  MAX_AUDIO_BYTES,
} from './transcribe.js';
import {
  isSystemCheckRequest,
  SYSTEM_CHECK_FAILED_REPLY,
} from './system-check.js';
import {
  parseVoiceRequest,
  sendVoiceClip,
  stripVoiceSuffix,
  VOICE_NO_REPLY_TO_READ,
} from './voice.js';

export { DIALOGFLOW_ERROR_REPLY };

export const PROJECT_REQUEST_SENT_LINE =
  "Got it. I sent this to Freebuff. I'll tell you when it is under way.";
// What the user sees when the bot accepts a project request.
export const PROJECT_REQUEST_REPLY = "I'll get that started";
export const VOICE_PROJECT_REQUEST_SENT_REPLY = PROJECT_REQUEST_REPLY;
export const VOICE_PROJECT_REQUEST_FAILED_REPLY =
  'Sorry, I could not start that right now. Please try again.';
export const HEARD_ECHO_PREFIX = 'You said:';
export const HEARD_ECHO_MAX_CHARS = 500;

/**
 * Put the words the bot heard on their own line before the answer, as text
 * only. Empty speech returns the answer unchanged.
 */
export function formatHeardEcho(heardText, replyText) {
  const heard = String(heardText ?? '').replace(/\s+/g, ' ').trim();
  const reply = String(replyText ?? '').trim();
  if (!heard || !reply) {
    return reply;
  }
  const shortHeard =
    heard.length > HEARD_ECHO_MAX_CHARS
      ? `${heard.slice(0, HEARD_ECHO_MAX_CHARS - 1)}…`
      : heard;
  return `${HEARD_ECHO_PREFIX} ${shortHeard}\n${reply}`;
}

const MAX_SEEN_EVENTS = 1000;
const DEFAULT_MEMORY_TTL_MS = 30 * 60 * 1000;
// Hard cap for one Slack message so a slow model or tool cannot take longer
// than 15 seconds before the user sees a reply.
export const SLACK_REPLY_DEADLINE_MS = 14500;
// A real text, Messenger message, or call can take up to about 90 seconds on
// the PC bridge. The bot posts a short working note right away, then waits for
// the bridge result and posts that as a second message.
export const SLACK_MESSAGE_SEND_DEADLINE_MS = 100000;

async function withSlackDeadline(task, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  const guarded = Promise.resolve(task).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

// Project requests are relay commands for the Freebuff agent. They go to the
// relay, not the AI or Dialogflow. Any clear ask to make or create something
// counts, in any wording. Questions about a thing ("what is a document?") and
// chat lines stay with the AI.
const START_PROJECT_RE =
  /^(?:(?:please|(?:can|could|would|will)\s+you|i(?:['\u2019]d|\s+would)\s+like\s+to|i\s+want\s+to|let['\u2019]s)\s+)*(?:start(?:ing)?|begin(?:ning)?)\s+(?:(?:a|an|the|my|some|new)\s+)?projects?(?=\s|[?!.,]|$)/i;
const PROJECT_QUESTION_RE =
  /^(?:what|why|how|who|when|where|which|is|are|was|were|do|does|did|should)\b/i;
const PROJECT_ASK_VERB_RE =
  /^(?:(?:please|(?:can|could|would|will)\s+you|i\s+(?:want|need)\s+(?:you\s+)?to|i(?:['\u2019]d|\s+would)\s+like\s+(?:you\s+)?to|help\s+me(?:\s+to)?)\s+)*(make|create|build|draw|design|generate|animate|write|draft|compose|record|sketch|produce|prepare|put\s+together|whip\s+(?:(?:me|us)\s+)?up|come\s+up\s+with|cook\s+up|assemble|develop|craft|set\s+up)\b/i;
const PROJECT_NEED_RE =
  /^(?:(?:please|ok(?:ay)?|so|and|hey)\s+)*(?:i\s+(?:need|want|would\s+like)|i(?:['\u2019]d|'d)\s+like|i\s+(?:need|want)\s+you\s+to)\s+/i;
const MAKE_NOT_PROJECT_RE =
  /\b(?:list|sentence|summary|note|decision|choice|guess|joke|laugh|suggestion|recommend\w*|comparison|calculation|point|difference|correction|excuse|prediction|estimate|mistake|sense|sure|it|this|that)\b|^the\b/i;
// A media ask ("make me a picture of ...", "make a GIF of ...", "make an
// animation of ...") is always a project request, even when the words after
// the verb also match MAKE_NOT_PROJECT_RE (for example "... i want it to be
// a still ...").
const PROJECT_MEDIA_RE =
  /^(?:me\s+)?(?:(?:a|an|the|some)\s+)?(?:(?:\d+|one|two|three|four|five|ten)[\s-]*(?:second|minute|hour)s?[\s-]+)?(?:(?:short|quick|little|simple|small|new)\s+)?(?:(?:animated|moving)\s+)?(?:pictures?|images?|gifs?|animations?|animating|videos?|photos?|drawings?|paintings?|illustrations?|clips?|cartoons?|comics?|films?|movies?)\b/i;
// Things the bot can make or create. Matched by meaning (the head noun of an
// ask), not by fixed whole phrases.
const CREATABLE_THINGS = [
  'slideshow',
  'slide show',
  'presentation',
  'picture',
  'image',
  'drawing',
  'painting',
  'illustration',
  'photo',
  'animated gif',
  'animated cartoon',
  'cartoon',
  'comic strip',
  'comic',
  'meme',
  'thumbnail',
  'avatar',
  'gif',
  'animation',
  'video',
  'film',
  'movie',
  'clip',
  'song',
  'music',
  'jingle',
  'tune',
  'melody',
  'track',
  'document',
  'doc',
  'report',
  'letter',
  'story',
  'stories',
  'poem',
  'poster',
  'logo',
  'chart',
  'graph',
  'table',
  'spreadsheet',
  'checklist',
  'check list',
  'plan',
  'schedule',
  'flyer',
  'banner',
  'invitation',
  'card',
  'essay',
  'article',
  'script',
  'book',
  'guide',
  'itinerary',
  'resume',
  'game',
  'app',
  'apk',
  'program',
  'software',
  'application',
  'website',
  'web page',
  'web app',
];
const CREATABLE_RX = CREATABLE_THINGS.slice()
  .sort((a, b) => b.length - a.length)
  .map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
  .join('|');
const CREATABLE_ADJ =
  '(?:(?:short|quick|little|simple|small|new|nice|cool|full|long|detailed|brief|formal|professional|fun|funny|original|custom|personal|fancy|big|great|basic|easy|clear|good|another|single|animated)\\s+)*';
const CREATABLE_DURATION =
  '(?:(?:\\d+|one|two|three|four|five|ten)[\\s-]*(?:second|minute|hour)s?[\\s-]+)?';
const CREATABLE_TARGET_RE = new RegExp(
  `^(?:(?:a|an|the|some|my|our|his|her|their|its)\\s+)?${CREATABLE_DURATION}${CREATABLE_ADJ}(?:${CREATABLE_RX})(?:s|es)?\\b`,
  'i',
);
const NOUN_NOT_PROJECT_RE =
  /\b(?:lyrics|meaning|release|date|cast|trailer|price|review|reviews|store|recap|summary|ending|plot|contents)\b/i;
const TARGET_NOT_PROJECT_RE =
  /\b(?:lyrics|meaning|release|date|cast|trailer|price|review|reviews|recap|summary|ending|plot)\b/i;

// Tool jobs belong to the bot's own tools. These patterns catch clear asks to
// change or read a calendar, email, task list, or contacts, and clear lookups.
// A real build ask at the start ("build an app that sends email") stays a
// project request.
const CALENDAR_TOOL_RE =
  /\b(?:add|create|make|set(?:\s+up)?|schedule|put|move|reschedule|change|update|edit|cancel|delete|remove|check|list|show|find|search|look\s+up)\b(?:\s+(?:me|us))?(?:\s+(?:a|an|the|my|some|new|another|this|that|all|any))*\s+(?:cal(?:e|a)nd(?:e|a)r(?!\s+(?:app|application|website|web\s+page|program|script|bot|tool)\b)|appointments?|meetings?|events?)\b|\b(?:add|put|schedule|save|move)\b[^.!?\n]{0,50}\b(?:to|on|in)\s+(?:my\s+|the\s+)?cal(?:e|a)nd(?:e|a)r\b|\b(?:move|reschedule|change|update|edit|cancel|delete|remove|check|list|show|find|search)\b[^.!?\n]{0,40}\b(?:cal(?:e|a)nd(?:e|a)r|appointments?|meetings?|events?)\b/i;
const EMAIL_TOOL_RE =
  /\b(?:send|write|draft|compose|reply|reply\s+to|forward|check|read|open|show|list|search|find|look\s+up|look\s+through|delete|trash|move|archive|mark|clear)\b[^.!?\n]{0,45}\b(?:e-?mails?|gmail|inbox|mailbox|mail)\b|\b(?:write|draft|compose|create|make)\s+(?:me\s+)?(?:a|an|the|my)\s+(?:e-?mail|mail)\b|^\s*(?:please\s+)?(?:e-?mail|gmail)\b/i;
const TASK_TOOL_RE =
  /\b(?:add|create|make|new|save|list|show|check|complete|finish|remove|delete|update|edit|mark|clear|find|search|look\s+up)\b(?:\s+(?:me|us|off))?(?:\s+(?:a|an|the|my|some|new|another|all|any))*\s+(?:tasks?|to-?dos?)\b(?!\s+(?:list|app|manager|tracker|website|web\s+page|program|script|bot|tool)\b)/i;
const CONTACT_TOOL_RE =
  /\b(?:add|create|make|new|save|list|show|check|find|search|look\s+up|update|edit|delete|remove|clear)\b(?:\s+(?:me|us))?(?:\s+(?:a|an|the|my|some|new|another|all|any))*\s+contacts?\b(?!\s+(?:list|app|manager|book|website|web\s+page|program|script|bot|tool)\b)|\b(?:add|save|put)\b[^.!?\n]{0,40}\bto\s+(?:my\s+|the\s+)?contacts\b/i;
const LOOKUP_TOOL_RE =
  /^\s*(?:(?:please|hey|ok(?:ay)?|so)\s+)*(?:(?:can|could|would|will)\s+you\s+)?(?:look\s+(?:it\s+|something\s+|this\s+|that\s+)?up\b|look\s+for\b|search\b|find\b|google\b)/i;

function startsWithBuildAsk(value) {
  const verb = value.match(PROJECT_ASK_VERB_RE);
  if (!verb) {
    return false;
  }
  const rest = value
    .slice(verb[0].length)
    .trim()
    .replace(/^(?:me|us)\s+/i, '');
  if (!rest) {
    return false;
  }
  if (
    verb[1].toLowerCase() === 'make' &&
    MAKE_NOT_PROJECT_RE.test(rest) &&
    !PROJECT_MEDIA_RE.test(rest)
  ) {
    return false;
  }
  return CREATABLE_TARGET_RE.test(rest);
}

/** True when a Slack text asks the bot's own tools to do a job. */
export function isToolJobRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value || startsWithBuildAsk(value)) {
    return false;
  }
  return (
    CALENDAR_TOOL_RE.test(value) ||
    EMAIL_TOOL_RE.test(value) ||
    TASK_TOOL_RE.test(value) ||
    CONTACT_TOOL_RE.test(value) ||
    LOOKUP_TOOL_RE.test(value)
  );
}

const MEDIA_NOUN_RX =
  'videos?|songs?|clips?|tracks?|music|movies?|films?|trailers?|albums?|lyrics?';
const MEDIA_LOOKUP_RE = new RegExp(
  `\\b(?:find|search|show|play|watch|listen\\s+to|put\\s+on|look\\s+up|look\\s+for|get|give\\s+me|send\\s+me)\\b[^.!?\\n]{0,50}\\b(?:${MEDIA_NOUN_RX})\\b|\\b(?:want|need|looking\\s+for|would\\s+like)\\b[^.!?\\n]{0,40}\\b(?:${MEDIA_NOUN_RX})\\b[^.!?\\n]{0,20}\\b(?:from|by|feat\\.?|featuring)\\b`,
  'i',
);

/** True when a request asks to find, search, show, or play a video, song, or clip. */
export function isMediaLookupRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value || startsWithBuildAsk(value)) {
    return false;
  }
  return MEDIA_LOOKUP_RE.test(value);
}

const CREATIVE_EXTRA_RE =
  /\b(?:songs?|music|jingle|tunes?|melody|soundtrack)\b/i;
const MIXED_CLAUSE_SPLIT_RE = /\s*(?:[,;]|\b(?:and|plus)\b)\s*/i;

/**
 * Split a mixed message such as a calendar job plus a song ask. The tool job
 * text goes to the AI tools first; the song extra stays a short note. Returns
 * null when the message is not a mixed tool job.
 */
export function splitMixedToolJob(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!isToolJobRequest(value)) {
    return null;
  }
  const clauses = value
    .split(MIXED_CLAUSE_SPLIT_RE)
    .map((item) => item.trim())
    .filter(Boolean);
  if (clauses.length < 2) {
    return null;
  }
  const toolClauses = clauses.filter((item) => isToolJobRequest(item));
  const creativeClauses = clauses.filter(
    (item) => !isToolJobRequest(item) && CREATIVE_EXTRA_RE.test(item),
  );
  if (toolClauses.length === 0 || creativeClauses.length === 0) {
    return null;
  }
  return {
    toolText: toolClauses.join(' '),
    creativeText: creativeClauses.join(' '),
  };
}

/**
 * Return the project request details for a Slack DM text, or null when the
 * text is not a clear project request. The text is collapsed to one line so
 * the first reply line can start with "PROJECT REQUEST:".
 */
export function parseProjectRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) {
    return null;
  }

  // Calendar, email, task, contact, Drive picture, lookup, and media
  // play/search jobs stay with the bot's own tools. This also keeps a mixed
  // tool job plus a song out of the relay.
  if (
    isToolJobRequest(value) ||
    isMediaLookupRequest(value) ||
    isDrivePictureRequest(value) ||
    isVersionQuestion(value)
  ) {
    return null;
  }

  const start = value.match(START_PROJECT_RE);
  if (start) {
    const details = value
      .slice(start[0].length)
      .replace(/^[\s,;:?!.-]+/, '')
      .trim();
    return { details, explicit: true };
  }

  if (PROJECT_QUESTION_RE.test(value)) {
    return null;
  }

  // A clear make/create verb: "could you draw a dragon", "put together a
  // letter to my landlord", "whip me up a song about my cat".
  const verb = value.match(PROJECT_ASK_VERB_RE);
  if (verb) {
    const rest = value.slice(verb[0].length).trim();
    if (!rest) {
      return null;
    }
    if (
      verb[1].toLowerCase() === 'make' &&
      MAKE_NOT_PROJECT_RE.test(rest) &&
      !PROJECT_MEDIA_RE.test(rest)
    ) {
      return null;
    }
    return { details: value, explicit: false };
  }

  // "i need a document made about cats", "I want a short video of a train".
  const need = value.match(PROJECT_NEED_RE);
  if (need) {
    const target = value.slice(need[0].length).trim();
    const targetMatch = target.match(CREATABLE_TARGET_RE);
    if (targetMatch) {
      const after = target.slice(targetMatch[0].length).trim();
      if (after && !TARGET_NOT_PROJECT_RE.test(after)) {
        return { details: value, explicit: false };
      }
    }
  }

  if (value.endsWith('?')) {
    return null;
  }

  // A thing first: "song in edm style", "poster for a yard sale".
  const noun = value.match(CREATABLE_TARGET_RE);
  if (noun) {
    const rest = value.slice(noun[0].length).trim();
    if (!rest) {
      return null;
    }
    const head = noun[0].toLowerCase();
    const titleLike =
      /^of\b/i.test(rest) &&
      /\b(?:game|app|website|web\s+page|web\s+app)\b/.test(head);
    if (titleLike || NOUN_NOT_PROJECT_RE.test(rest)) {
      return null;
    }
    return { details: value, explicit: false };
  }

  return null;
}

export const PROJECT_CLASSIFIER_TIMEOUT_MS = 1200;
const PROJECT_CLASSIFY_SKIP_RE =
  /^(?:what|why|how|who|when|where|which|is|are|was|were|do|does|did|should|tell\s+me|explain|define|describe)\b/i;
const PROJECT_CLASSIFY_CUE_RE =
  /\b(?:need|want|would\s+like|i(?:['\u2019]d|\s+would)\s+like|help\s+me|make|made|create|created|build|draw|design|generate|write|written|draft|compose|record|sketch|produce|prepare|put\s+together|whip|assemble|something|anything|thing|picture|image|drawing|gif|animation|animated|video|film|movie|cartoon|comic|meme|thumbnail|avatar|app|website|song|music|jingle|document|report|letter|story|poem|poster|logo|slideshow|chart|table|checklist|plan)\b/i;

/** True when the words are unclear enough to ask the short classifier. */
export function shouldClassifyProjectRequest(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value || isToolJobRequest(value) || isMediaLookupRequest(value)) {
    return false;
  }
  return !PROJECT_CLASSIFY_SKIP_RE.test(value) && PROJECT_CLASSIFY_CUE_RE.test(value);
}

/**
 * Decide a project request by meaning. Clear asks match at once with no AI
 * call. Unclear wording gets one short classifier call, then falls back to
 * the normal chat path when the classifier says no or fails.
 */
export async function resolveProjectRequest(text, { classifier } = {}) {
  const direct = parseProjectRequest(text);
  if (direct) {
    return direct;
  }
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (
    !value ||
    isToolJobRequest(value) ||
    isMediaLookupRequest(value) ||
    typeof classifier !== 'function' ||
    !shouldClassifyProjectRequest(value)
  ) {
    return null;
  }
  try {
    const answer = await classifier(value);
    if (answer === true) {
      return { details: value, explicit: false, classified: true };
    }
    if (answer && typeof answer === 'object' && answer.project === true) {
      return {
        details: typeof answer.details === 'string' && answer.details ? answer.details : value,
        explicit: false,
        classified: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Short AI classifier for unclear project wording. It asks for YES or NO and
 * caps the wait so a slow model never delays the reply for long.
 */
export function createProjectRequestClassifier({
  ai,
  backupAi,
  timeoutMs = PROJECT_CLASSIFIER_TIMEOUT_MS,
} = {}) {
  const services = [backupAi, ai].filter(
    (service) => service && typeof service.generateReply === 'function',
  );
  if (services.length === 0) {
    return null;
  }
  const promptText = (value) =>
    [
      'Sort one Slack message for a bot.',
      'Answer only YES or NO.',
      'YES if the message asks the bot to make or create a thing, for example a picture, image, drawing, GIF, cartoon, animation, video, film, movie, app, APK, website, game, program, script, song, music, jingle, document, report, letter, story, poem, poster, logo, slideshow, chart, table, checklist, or plan.',
      'NO if it asks to add, move, check, or list calendar events, send or search email, add or list tasks or contacts, or look something up. Say NO for these tool jobs even when the message also asks for a song or another small extra.',
      'NO if it is a question about something, a chat line, a lookup, or a command for another tool.',
      `Message: ${value}`,
    ].join(' ');
  return async function classifyProjectRequest(text) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!value) {
      return false;
    }
    for (const service of services) {
      let timer;
      try {
        const reply = await Promise.race([
          Promise.resolve().then(() =>
            service.generateReply({
              text: promptText(value),
              history: [],
              userId: 'project-classifier',
            }),
          ),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Project classifier timed out.')),
              timeoutMs,
            );
          }),
        ]);
        const answer = String(reply ?? '').trim().toLowerCase();
        if (/^(?:yes|yep|yeah|sure)\b/.test(answer)) {
          return true;
        }
        if (/^(?:no|nope|nah)\b/.test(answer)) {
          return false;
        }
      } catch {
        // Try the next model or say no.
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  };
}

/**
 * Build the two-line Slack DM message that the project relay reads. The first
 * line must start with "PROJECT REQUEST:".
 */
export function buildProjectRequestReply(details) {
  return `PROJECT REQUEST: ${details || '(no details yet)'}\n${PROJECT_REQUEST_SENT_LINE}`;
}

/**
 * The one Slack relay for project requests. Slack DMs and the voice answer
 * path both use this function so they post the same message. Returns the
 * posted text.
 */
export async function postProjectRequest({
  postMessage,
  channel,
  details,
  threadTs,
  blocks,
}) {
  // The Slack reply must include "PROJECT REQUEST:" so the assistant watcher
  // picks it up right away.
  const text = buildProjectRequestReply(details);
  await postMessage({
    channel,
    text,
    threadTs,
    ...(blocks ? { blocks } : {}),
  });
  return text;
}

function createSessionId(parts) {
  return createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 32);
}

function isImageAttachment(file) {
  if (!file || typeof file !== 'object') {
    return false;
  }
  const mime = String(file.mimetype ?? file.mime_type ?? '').toLowerCase();
  if (mime.startsWith('image/')) {
    return true;
  }
  const type = String(file.filetype ?? '').toLowerCase();
  return ['bmp', 'gif', 'heic', 'jpeg', 'jpg', 'png', 'tiff', 'webp'].includes(
    type,
  );
}

// One short line for each image attachment so the relay knows what came with
// the request. Slack's permalink opens the file; url_private is the backup.
function imageAttachmentNote(files) {
  const lines = [];
  for (const file of Array.isArray(files) ? files : []) {
    if (!isImageAttachment(file)) {
      continue;
    }
    const rawName = String(file.name ?? file.title ?? 'image')
      .replace(/\s+/g, ' ')
      .trim();
    const name = rawName.slice(0, 100) || 'image';
    const link = String(file.permalink ?? file.url_private ?? '').trim();
    lines.push(link ? `Attached image: ${name} (${link})` : `Attached image: ${name}`);
  }
  return lines.join('\n');
}

function stripBotMentions(text) {
  return String(text ?? '')
    .replace(/<@[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Turn a Slack event callback into a message for Dialogflow, or null if the
 * event is not a user DM or a channel mention that the bot should answer.
 */
export function extractSlackMessage(payload) {
  if (payload?.type !== 'event_callback') {
    return null;
  }

  const event = payload.event;
  // Ignore bot messages (including the bot's own messages) and subtypes other
  // than file_share, which is how Slack sends uploaded files and voice clips.
  if (
    !event ||
    event.bot_id ||
    (event.subtype && event.subtype !== 'file_share')
  ) {
    return null;
  }

  const teamId = payload.team_id ?? '';
  const user = event.user ?? '';

  if (event.type === 'app_mention') {
    if (!event.channel || !event.ts) {
      return null;
    }

    const text = stripBotMentions(event.text);
    if (!text) {
      return null;
    }

    // Reply in the same thread. A top-level mention starts a new thread.
    const threadTs = event.thread_ts ?? event.ts;

    return {
      channel: event.channel,
      text,
      threadTs,
      userId: user,
      conversationKey: `${event.channel}:${threadTs}`,
      sessionId: createSessionId([
        teamId,
        'app_mention',
        event.channel,
        user,
        threadTs,
      ]),
    };
  }

  if (event.type === 'message' && event.channel_type === 'im') {
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    const files = Array.isArray(event.files) ? event.files : [];
    const audioFile = files.find(isSupportedAudioFile) ?? null;
    const unsupportedAudio = !audioFile && files.some(isAudioLikeFile);
    const imageNote = imageAttachmentNote(files);
    const imageFiles = files
      .filter(isImageAttachment)
      .map((file) => ({ ...file }))
      .filter((file) => String(file.url_private ?? '').trim());

    if (!event.channel || (!text && !audioFile && !unsupportedAudio)) {
      return null;
    }

    const message = {
      channel: event.channel,
      text,
      threadTs: event.thread_ts,
      userId: user,
      isDm: true,
      conversationKey: event.thread_ts
        ? `${event.channel}:${event.thread_ts}`
        : event.channel,
      sessionId: createSessionId([teamId, 'im', event.channel, user]),
      ...(imageNote ? { imageNote } : {}),
      ...(imageFiles.length > 0 ? { imageFiles } : {}),
    };

    // A voice clip or audio file with no text goes to speech-to-text.
    if (!text && audioFile) {
      return { ...message, audioFile };
    }
    if (!text && unsupportedAudio) {
      return { ...message, audioUnsupported: true };
    }
    return message;
  }

  return null;
}

/**
 * Send one Slack message to the shared brain and post the reply back to Slack.
 * Voice commands stay Slack-only; all other replies use answerMessage.
 */
export async function processSlackEvent(
  payload,
  {
    dialogflow,
    ai,
    backupAi,
    memory,
    postMessage,
    speech,
    uploadFile,
    transcribe,
    downloadFile,
    fastPath,
    history,
    systemCheck,
    linkSummaries,
    isMessagePending,
    isPicturePending,
    eventLogger,
    talkLiveUrl,
    talkLiveUserId,
    projectClassifier,
    urlFetch = fetch,
    urlLookup,
    linkCheckTimeoutMs,
    slackReplyDeadlineMs,
    logger = console,
  },
) {
  const message = extractSlackMessage(payload);
  if (!message) {
    return false;
  }

  // The Talk live button goes only on top-level DMs from Mike. Channels,
  // threads, other users, help replies, and errors stay without it.
  const canTalkLive = Boolean(
    message.isDm &&
      !message.threadTs &&
      talkLiveUrl &&
      talkLiveUserId &&
      message.userId === talkLiveUserId,
  );

  function isErrorOrHelpText(text) {
    const value = String(text ?? '').trim();
    if (!value || value === HELP_REPLY) {
      return true;
    }
    return /^(?:Sorry, I could not|I do not have a fresh score|The score service did not|The system check could not)/i.test(
      value,
    );
  }

  function talkLiveTextBlocks(text) {
    if (!canTalkLive || isErrorOrHelpText(text)) {
      return undefined;
    }
    return talkLiveBlocks(talkLiveUrl, { text });
  }

  function talkLiveReplyBlocks(text) {
    if (!canTalkLive || replyError) {
      return undefined;
    }
    if (
      outcome?.path === 'help' ||
      outcome?.path === 'error' ||
      outcome?.path === 'fallback' ||
      outcome?.dialogflowFailed
    ) {
      return undefined;
    }
    return talkLiveTextBlocks(text);
  }

  const startedAt = Date.now();
  const logEvent = (event) => {
    try {
      eventLogger?.logEvent?.(event);
    } catch {
      // Logging must never delay or break a reply.
    }
  };

  // Every file the bot posts in Slack is logged with its file name and Slack
  // file id. The picture memory lookup reads these bot_posted_file rows so a
  // later message like "the one from before" can find the same picture.
  const uploadBotFile =
    typeof uploadFile === 'function'
      ? async (file) => {
          const result = await uploadFile(file);
          const files = Array.isArray(result?.files) ? result.files : [];
          const first = files[0] ?? result?.file ?? result?.upload ?? null;
          const fileName =
            String(file?.filename || file?.title || first?.name || 'file').trim() ||
            'file';
          const fileId = String(
            first?.id ?? result?.file_id ?? result?.fileId ?? '',
          ).trim();
          logEvent({
            kind: 'bot_posted_file',
            source: 'slack',
            sessionId: message.sessionId,
            userId: message.userId,
            question: fileName,
            answer: fileId || `posted ${fileName}`,
            intent: 'bot_posted_file',
            ok: true,
            meta: {
              channel: message.channel,
              ...(message.threadTs ? { threadTs: message.threadTs } : {}),
              fileName,
              fileId,
              title: String(file?.title || fileName).trim(),
              contentType: String(file?.contentType || '').trim(),
            },
          });
          return result;
        }
      : uploadFile;

  async function replyWithAudioFailure(error) {
    logEvent({
      kind: 'voice_clip',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      ok: false,
      error: String(error?.message ?? error ?? 'Audio could not be used.'),
      durationMs: Date.now() - startedAt,
      meta: { channel: message.channel, threadTs: message.threadTs, step: 'transcribe' },
    });
    try {
      await postMessage({
        channel: message.channel,
        text: AUDIO_FAILURE_REPLY,
        threadTs: message.threadTs,
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
  }

  let messageText = message.text;

  // Voice clips and audio files are turned into text, then answered like a
  // typed message. A failure posts a short plain line and asks for text.
  if (message.audioUnsupported) {
    await replyWithAudioFailure('Unsupported audio type.');
    return true;
  }
  if (message.audioFile) {
    const file = message.audioFile;
    try {
      if (
        !transcribe ||
        typeof transcribe.transcribe !== 'function' ||
        typeof downloadFile !== 'function'
      ) {
        throw new Error('Voice transcription is not configured.');
      }
      if (Number(file.size) > MAX_AUDIO_BYTES) {
        throw new Error('Audio file is too large.');
      }
      const audio = await downloadFile(file);
      const transcript = await transcribe.transcribe({
        audio,
        mimeType: audioMimeType(file),
        filename: audioFilename(file),
      });
      messageText = String(transcript ?? '').trim();
      if (!messageText) {
        throw new Error('Transcription was empty.');
      }
      logEvent({
        kind: 'voice_clip',
        source: 'slack',
        sessionId: message.sessionId,
        userId: message.userId,
        question: messageText,
        ok: true,
        durationMs: Date.now() - startedAt,
        meta: { channel: message.channel, threadTs: message.threadTs, step: 'transcribe' },
      });
    } catch (error) {
      logger.error(
        'Voice clip transcription failed: %s',
        error?.message ?? error,
      );
      await replyWithAudioFailure(error);
      return true;
    }
  }

  // The Dialogflow agent voice is tried first for every voice clip.
  const synthesizeVoice =
    typeof dialogflow?.synthesizeVoice === 'function'
      ? (text) => dialogflow.synthesizeVoice(text)
      : undefined;

  // Voice clip commands are handled here, before Dialogflow.
  const voiceRequest = parseVoiceRequest(messageText);
  if (voiceRequest) {
    if (voiceRequest.mode === 'last') {
      const history = memory?.get(message.conversationKey) ?? [];
      const lastReply =
        [...history]
          .reverse()
          .find((entry) => entry.role === 'model')?.text ?? '';
      if (!lastReply) {
        try {
          await postMessage({
            channel: message.channel,
            text: VOICE_NO_REPLY_TO_READ,
            threadTs: message.threadTs,
          });
        } catch (error) {
          logger.error('Slack reply failed: %s', error?.message ?? error);
        }
        return true;
      }
      const clipBlocks = isErrorOrHelpText(lastReply)
        ? undefined
        : talkLiveTextBlocks('Voice clip of my last reply.');
      await sendVoiceClip({
        speech,
        synthesizeVoice,
        uploadFile: uploadBotFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: lastReply,
        comment: 'Voice clip of my last reply.',
        ...(clipBlocks ? { blocks: clipBlocks } : {}),
        logger,
      });
      logEvent({
        kind: 'voice_clip',
        source: 'slack',
        sessionId: message.sessionId,
        userId: message.userId,
        question: messageText,
        answer: lastReply,
        ok: true,
        durationMs: Date.now() - startedAt,
        meta: { channel: message.channel, threadTs: message.threadTs, step: 'reply' },
      });
      return true;
    }
    const voiceBlocks = isErrorOrHelpText(voiceRequest.text)
      ? undefined
      : talkLiveTextBlocks('Voice clip.');
    await sendVoiceClip({
      speech,
      synthesizeVoice,
      uploadFile: uploadBotFile,
      postMessage,
      channel: message.channel,
      threadTs: message.threadTs,
      text: voiceRequest.text,
      comment: 'Voice clip.',
      ...(voiceBlocks ? { blocks: voiceBlocks } : {}),
      logger,
    });
    logEvent({
      kind: 'voice_clip',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: voiceRequest.text,
      ok: true,
      durationMs: Date.now() - startedAt,
      meta: { channel: message.channel, threadTs: message.threadTs, step: 'reply' },
    });
    return true;
  }

  // Project requests are relay commands. They do not go to the AI or
  // Dialogflow. Only Slack DMs use them. The relay log keeps the same
  // PROJECT REQUEST row; the user only sees the short confirmation.
  const pendingPicture =
    typeof isPicturePending === 'function' &&
    isPicturePending(message.conversationKey);
  const pictureRequest =
    isDrivePictureRequest(messageText) ||
    isPictureSendRequest(messageText) ||
    pendingPicture;
  const versionRequest = isVersionQuestion(messageText);
  const projectRequest =
    message.isDm && !pictureRequest && !versionRequest
      ? await resolveProjectRequest(messageText, {
          classifier: projectClassifier,
        })
      : null;
  if (projectRequest) {
    // Image attachments go with the request text so the relay gets the file
    // link and not only the words.
    const details = [projectRequest.details, message.imageNote]
      .filter(Boolean)
      .join('\n');
    const projectReply = buildProjectRequestReply(details);
    logEvent({
      kind: 'project_request',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: projectReply,
      intent: 'project_request',
      durationMs: Date.now() - startedAt,
      ok: true,
      meta: {
        channel: message.channel,
        threadTs: message.threadTs,
        path: 'project_request',
        ...(details ? {} : { noDetails: true }),
      },
    });
    const projectBlocks = talkLiveTextBlocks(PROJECT_REQUEST_REPLY);
    try {
      await postProjectRequest({
        postMessage,
        channel: message.channel,
        details,
        threadTs: message.threadTs,
        blocks: projectBlocks,
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
    return true;
  }

  // "system check" in a Slack DM answers directly from BigQuery. It skips
  // the AI and Dialogflow.
  if (message.isDm && isSystemCheckRequest(messageText)) {
    let result;
    try {
      if (typeof systemCheck !== 'function') {
        throw new Error('System check is not configured.');
      }
      result = await systemCheck(messageText);
      if (!result || typeof result.report !== 'string') {
        throw new Error('System check returned no report.');
      }
    } catch (error) {
      logger.error('System check failed: %s', error?.message ?? error);
      result = {
        ok: false,
        report: SYSTEM_CHECK_FAILED_REPLY,
        error: String(error?.message ?? error),
      };
    }
    const ok = result.ok !== false;
    logEvent({
      kind: 'system_check',
      source: 'slack',
      sessionId: message.sessionId,
      userId: message.userId,
      question: messageText,
      answer: result.report,
      intent: 'system_check',
      durationMs: Date.now() - startedAt,
      ok,
      error: ok ? undefined : String(result.error ?? 'System check failed.'),
      meta: {
        channel: message.channel,
        threadTs: message.threadTs,
        path: 'system_check',
      },
    });
    const reportBlocks = ok ? talkLiveTextBlocks(result.report) : undefined;
    try {
      await postMessage({
        channel: message.channel,
        text: result.report,
        threadTs: message.threadTs,
        ...(reportBlocks ? { blocks: reportBlocks } : {}),
      });
    } catch (error) {
      logger.error('Slack reply failed: %s', error?.message ?? error);
    }
    return true;
  }

  // "what time is it out loud" adds a voice clip to the normal reply.
  const strippedVoice = stripVoiceSuffix(messageText);
  const voiceAnswer = strippedVoice.voice && Boolean(strippedVoice.text);
  const inputText = voiceAnswer ? strippedVoice.text : messageText;
  // Tool jobs (calendar, email, tasks, contacts, lookups) skip the fast path
  // so the AI tool loop runs them. This also keeps a mixed job like "add a
  // calendar event and attach a song" from being answered as only a song.
  const toolJobRequest = isToolJobRequest(inputText);
  const contactQuick = parseContactQuestion(inputText).matched;
  const pendingContactChoice = hasPendingContactChoice(message.conversationKey);
  const hasAttachedPicture =
    Array.isArray(message.imageFiles) && message.imageFiles.length > 0;
  const parsedPictureQuick = parsePictureSendRequest(inputText);
  const pictureFollowUpQuick =
    message.isDm &&
    !hasAttachedPicture &&
    (isPictureFollowUpText(inputText) ||
      (parsedPictureQuick.matched &&
        !parsedPictureQuick.pictureName &&
        !parsedPictureQuick.picturePerson));
  const messageQuick =
    isMessageSendRequest(inputText) ||
    hasMessengerChatLink(inputText) ||
    pictureFollowUpQuick ||
    (typeof isMessagePending === 'function' &&
      isMessagePending(message.conversationKey));
  const pictureQuick =
    isDrivePictureRequest(inputText) ||
    isPictureSendRequest(inputText) ||
    pendingPicture ||
    pictureFollowUpQuick;
  const versionQuick = isVersionQuestion(inputText);
  const pcQuick = isPcActionRequest(inputText);
  const mixedToolJob =
    messageQuick || pictureQuick || versionQuick || pcQuick
      ? null
      : splitMixedToolJob(inputText);
  const songExtraNote =
    'For the song, I can send a link or make it here as a project request.';

  async function replyToSlack(replyText, comment, cardBlocks, image, images) {
    const attachments = Array.isArray(images)
      ? images.filter((item) => item?.bytes?.length)
      : image?.bytes?.length
        ? [image]
        : [];
    if (attachments.length > 0) {
      const links = attachments
        .map((item) => item.link)
        .filter(Boolean);
      const linkText = links.length
        ? ` ${links.length === 1 ? 'Here is the file link:' : 'File links:'} ${links.join(' ')}`
        : '';
      if (typeof uploadBotFile === 'function') {
        const failures = [];
        let uploaded = 0;
        for (const attachment of attachments) {
          try {
            await uploadBotFile({
              channel: message.channel,
              threadTs: message.threadTs,
              filename: attachment.filename || 'picture.jpg',
              title:
                attachment.title || attachment.filename || 'Drive picture',
              content: Buffer.isBuffer(attachment.bytes)
                ? attachment.bytes
                : Buffer.from(attachment.bytes),
              contentType: attachment.contentType || 'image/jpeg',
              ...(uploaded === 0 ? { initialComment: replyText } : {}),
            });
            uploaded += 1;
          } catch (error) {
            logger.error(
              'Slack picture upload failed: %s',
              error?.message ?? error,
            );
            failures.push(attachment);
          }
        }
        if (uploaded === 0) {
          const failureLine =
            attachments.length === 1
              ? 'I could not post the picture in Slack.'
              : 'I could not post the pictures in Slack.';
          await postMessage({
            channel: message.channel,
            text: `${replyText}\n${failureLine}${linkText}`,
            threadTs: message.threadTs,
          });
          return;
        }
        if (failures.length > 0) {
          const failedLinks = failures
            .map((item) => item.link)
            .filter(Boolean);
          const failedLinkText = failedLinks.length
            ? ` ${failedLinks.length === 1 ? 'Here is the file link:' : 'File links:'} ${failedLinks.join(' ')}`
            : '';
          const failedNames = failures
            .map((item) => item.title || item.filename || 'a picture')
            .join(', ');
          await postMessage({
            channel: message.channel,
            text: `I could not post ${failedNames} in Slack.${failedLinkText}`,
            threadTs: message.threadTs,
          });
        }
        return;
      }
      const failureLine =
        attachments.length === 1
          ? 'I could not post the picture in Slack.'
          : 'I could not post the pictures in Slack.';
      await postMessage({
        channel: message.channel,
        text: `${replyText}\n${failureLine}${linkText}`,
        threadTs: message.threadTs,
      });
      return;
    }
    if (voiceAnswer) {
      // The clip reads only the answer. Any comment text is also only the
      // answer, with no heard echo.
      const clipBlocks =
        Array.isArray(cardBlocks) && cardBlocks.length > 0
          ? cardBlocks
          : talkLiveReplyBlocks(comment ?? replyText);
      await sendVoiceClip({
        speech,
        synthesizeVoice,
        uploadFile: uploadBotFile,
        postMessage,
        channel: message.channel,
        threadTs: message.threadTs,
        text: replyText,
        comment: comment ?? replyText,
        ...(clipBlocks ? { blocks: clipBlocks } : {}),
        logger,
      });
      return;
    }
    const blocks =
      Array.isArray(cardBlocks) && cardBlocks.length > 0
        ? cardBlocks
        : talkLiveReplyBlocks(replyText);
    await postMessage({
      channel: message.channel,
      text: replyText,
      threadTs: message.threadTs,
      ...(blocks ? { blocks } : {}),
    });
  }

  // Hard check for AI replies: every http(s) URL must come from a real tool
  // result in this turn or fetch OK. If not, the reply becomes one honest line.
  async function verifyAiReply(reply, { sourceUrls = [] } = {}) {
    const result = await verifyReplyLinks(reply, {
      sourceUrls,
      fetchImpl: urlFetch,
      ...(urlLookup ? { lookupImpl: urlLookup } : {}),
      ...(Number.isFinite(linkCheckTimeoutMs) && linkCheckTimeoutMs > 0
        ? { timeoutMs: linkCheckTimeoutMs }
        : {}),
      logger,
    });
    return result.reply;
  }

  // One Slack progress note for fast-path and AI-tool sends.
  async function postProgressNote(note) {
    try {
      await postMessage({
        channel: message.channel,
        text: String(note),
        threadTs: message.threadTs,
      });
    } catch (error) {
      logger.warn('Slack progress note failed: %s', error?.message ?? error);
    }
  }

  let fallbackReply = '';
  let outcome = null;
  let replyError = null;
  // Slack DMs can use recent BigQuery history as background for the AI.
  // Fast paths return above this point, so they skip the history query.
  const loadHistory =
    message.isDm && typeof history?.load === 'function'
      ? () => history.load(message.userId)
      : undefined;

  // Find the team for a short sports follow-up like "when is there next
  // game". In-memory messages come first, then BigQuery history (capped).
  async function resolveSportsTeam() {
    const entries = memory?.get(message.conversationKey) ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const team = teamFromText(entries[i]?.text);
      if (team) {
        return { team };
      }
    }
    if (typeof history?.load === 'function') {
      try {
        const loaded = await history.load(message.userId);
        if (!loaded?.ok) {
          return { unknown: true };
        }
        const rows = Array.isArray(loaded.rows) ? loaded.rows : [];
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const team =
            teamFromText(rows[i]?.question) || teamFromText(rows[i]?.answer);
          if (team) {
            return { team };
          }
        }
        return { none: true };
      } catch (error) {
        logger.error(
          'Sports team history lookup failed: %s',
          error?.message ?? error,
        );
        return { unknown: true };
      }
    }
    return { none: true };
  }

  // A question about "our project" may only report the real project record
  // (request text and sent time). It never goes to the AI, so the bot cannot
  // invent progress.
  const projectStatusQuestion =
    message.isDm && isProjectStatusQuestion(inputText);

  try {
    if (projectStatusQuestion) {
      let record = null;
      let recordKnown = false;
      if (typeof history?.load === 'function') {
        try {
          const loaded = await history.load(message.userId);
          if (loaded?.ok) {
            recordKnown = true;
            record = latestProjectRequest(loaded.rows);
          }
        } catch (error) {
          logger.error(
            'Project record lookup failed: %s',
            error?.message ?? error,
          );
        }
      }
      const reply = record
        ? formatProjectRecordReply(record)
        : recordKnown
          ? NO_PROJECT_RECORD_REPLY
          : PROJECT_RECORD_UNAVAILABLE_REPLY;
      outcome = {
        reply,
        handled: false,
        intentName: 'project_record',
        path: 'project_record',
      };
      fallbackReply = reply;
      memory?.add?.(message.conversationKey, 'user', inputText);
      memory?.add?.(message.conversationKey, 'model', reply);
    } else {
      // The shared brain runs the Slack order: strong Dialogflow answer, then
      // these fast paths, then the AI. Sports follow-ups find their team from
      // recent messages before the fast path runs.
      const runSlackFastPath = async (text, options = {}) => {
        let effectiveText = text;
        const followParsed = parsePictureSendRequest(text);
        const vaguePictureSend =
          followParsed.matched &&
          !followParsed.pictureName &&
          !followParsed.picturePerson;
        if (
          !hasAttachedPicture &&
          typeof history?.load === 'function' &&
          (isPictureFollowUpText(text) || vaguePictureSend)
        ) {
          try {
            const loaded = await history.load(message.userId);
            if (loaded?.ok) {
              const resolved = resolvePictureFollowUp(text, {
                rows: loaded.rows,
                files: loaded.files,
              });
              if (resolved?.sendText) {
                effectiveText = resolved.sendText;
              }
            }
          } catch (error) {
            logger.error(
              'Slack picture memory lookup failed: %s',
              error?.message ?? error,
            );
          }
        }
        const pictureFollowUpNow =
          message.isDm && isPictureFollowUpText(effectiveText);
        const job = isToolJobRequest(effectiveText);
        const pcRequestNow = isPcActionRequest(effectiveText);
        const contactRequest =
          parseContactQuestion(effectiveText).matched ||
          hasPendingContactChoice(message.conversationKey);
        const messageRequest =
          isMessageSendRequest(effectiveText) ||
          hasMessengerChatLink(effectiveText) ||
          pictureFollowUpNow ||
          (typeof isMessagePending === 'function' &&
            isMessagePending(message.conversationKey));
        const pictureRequestNow =
          isDrivePictureRequest(effectiveText) ||
          isPictureSendRequest(effectiveText) ||
          pictureFollowUpNow ||
          (typeof isPicturePending === 'function' &&
            isPicturePending(message.conversationKey));
        const versionRequestNow = isVersionQuestion(effectiveText);
        if (
          job &&
          !parseCalendarQuickQuestion(effectiveText).matched &&
          !contactRequest &&
          !messageRequest &&
          !pictureRequestNow &&
          !versionRequestNow &&
          !pcRequestNow
        ) {
          return { handled: false, reply: '' };
        }
        let sportsTeam = '';
        let askTeam = false;
        try {
          const sportsQuestion = message.isDm
            ? parseSportsQuestion(effectiveText)
            : null;
          if (
            sportsQuestion?.matched &&
            !sportsQuestion.team &&
            sportsQuestion.followUp
          ) {
            const resolved = await resolveSportsTeam();
            if (resolved?.team) {
              sportsTeam = resolved.team;
            } else if (resolved?.none) {
              askTeam = true;
            }
          }
        } catch (error) {
          logger.error(
            'Slack sports follow-up failed: %s',
            error?.message ?? error,
          );
        }
        if (askTeam) {
          return { handled: true, reply: WHICH_TEAM_REPLY };
        }
        if (typeof fastPath !== 'function') {
          return { handled: false, reply: '' };
        }
        const slackPicture = await slackPictureForSend(effectiveText);
        return fastPath(effectiveText, {
          ...options,
          slackLinks: true,
          slackPriority: true,
          conversationKey: message.conversationKey,
          source: 'slack',
          isDm: message.isDm === true,
          channel: message.channel,
          notify: postProgressNote,
          ...(sportsTeam ? { sportsTeam } : {}),
          ...slackPicture,
        });
      };
      // A picture attached to the Slack message is downloaded once for a
      // picture send. A failure is reported plainly and nothing is sent.
      async function slackPictureForSend(text) {
        if (!isPictureSendRequest(text)) {
          return {};
        }
        const files = Array.isArray(message.imageFiles) ? message.imageFiles : [];
        if (files.length === 0) {
          return {};
        }
        const file =
          files.find((item) =>
            /^image\/(?:jpeg|jpg|png|gif|webp|bmp)/i.test(
              String(item.mimetype ?? item.mime_type ?? ''),
            ),
          ) ?? files[0];
        if (Number(file.size) > MAX_PICTURE_BYTES) {
          return {
            pictureError: 'That picture is too big. Use a picture under 8 MB.',
          };
        }
        if (typeof downloadFile !== 'function') {
          return {
            pictureError: 'I could not download the picture from Slack because file download is not set up.',
          };
        }
        try {
          const bytes = Buffer.from(await downloadFile(file));
          if (bytes.length === 0) {
            return { pictureError: 'The picture from Slack was empty.' };
          }
          if (bytes.length > MAX_PICTURE_BYTES) {
            return {
              pictureError: 'That picture is too big. Use a picture under 8 MB.',
            };
          }
          const mime = sniffImageMime(bytes);
          if (!mime) {
            return {
              pictureError:
                'That file from Slack is not a jpg, png, gif, webp, or bmp picture.',
            };
          }
          return {
            picture: {
              bytes,
              filename: buildPictureFilename(
                file.name ?? file.title ?? 'picture',
                mime,
              ),
              contentType: mime,
            },
          };
        } catch (error) {
          return {
            pictureError: `I could not download the picture from Slack: ${error?.message ?? error}`,
          };
        }
      }
      const replyDeadlineMs = messageQuick
        ? SLACK_MESSAGE_SEND_DEADLINE_MS
        : Number.isFinite(slackReplyDeadlineMs) && slackReplyDeadlineMs > 0
          ? slackReplyDeadlineMs
          : SLACK_REPLY_DEADLINE_MS;
      // YouTube latest and quick calendar reads still ask Dialogflow first,
      // then use their fast path; other tool actions skip Dialogflow.
      const quickDialogflowFirst =
        parseCalendarQuickQuestion(inputText).matched ||
        isYouTubeLatestQuestion(inputText);
      const answerResult = await withSlackDeadline(
        answerMessage({
          text: mixedToolJob ? mixedToolJob.toolText : inputText,
          userId: message.userId,
          conversationKey: message.conversationKey,
          sessionId: message.sessionId,
          dialogflow,
          ai,
          backupAi,
          memory,
          verifyAiReply,
          fastPath: runSlackFastPath,
          source: 'slack',
          isDm: message.isDm === true,
          notify: postProgressNote,
          // Slack: strong Dialogflow set answer first, then fast paths, then
          // the AI. Tool requests skip Dialogflow and go to the tools.
          aiFirst: true,
          quickAnswer: isSlackQuickQuestion(inputText),
          skipDialogflow:
            (needsSmartAnswer(inputText) ||
              toolJobRequest ||
              contactQuick ||
              pendingContactChoice ||
              messageQuick ||
              pictureQuick ||
              versionQuick ||
              pcQuick) &&
            !quickDialogflowFirst,
          ...(loadHistory ? { loadHistory } : {}),
          ...(linkSummaries ? { linkSummaries } : {}),
          logger,
        }),
        replyDeadlineMs,
      );
      if (answerResult?.timedOut) {
        outcome = {
          reply: SMART_FALLBACK_REPLY,
          handled: false,
          intentName: '',
          path: 'timeout',
          aiErrors: [`Deadline: Slack message took over ${replyDeadlineMs} ms.`],
        };
      } else if (answerResult?.error) {
        throw answerResult.error;
      } else {
        outcome = answerResult.value;
      }
      if (
        mixedToolJob &&
        outcome?.path === 'ai' &&
        outcome.reply &&
        !outcome.reply.includes(songExtraNote)
      ) {
        outcome = { ...outcome, reply: `${outcome.reply}\n${songExtraNote}` };
      }
      fallbackReply = outcome.reply;
    }
  } catch (error) {
    replyError = error;
    logger.error('Message handling failed: %s', error?.message ?? error);
  }

  // Slack text replies are only the answer. The phone webhook keeps its own
  // "You said:" text log row; Slack logs the question and answer separately.
  logEvent({
    kind: replyError ? 'error' : 'chat',
    source: 'slack',
    sessionId: message.sessionId,
    userId: message.userId,
    question: inputText,
    answer: fallbackReply,
    intent: outcome?.intentName || undefined,
    durationMs: Date.now() - startedAt,
    ok: !replyError,
    error: replyError ? String(replyError?.message ?? replyError) : undefined,
    meta: {
      channel: message.channel,
      threadTs: message.threadTs,
      ...(outcome?.path ? { path: outcome.path } : {}),
      ...(voiceAnswer ? { voiceClip: true } : {}),
      ...(outcome?.handled ? { handled: true } : {}),
      ...(typeof outcome?.memoryRows === 'number'
        ? { memoryUsed: outcome.memoryUsed === true, memoryRows: outcome.memoryRows }
        : {}),
      ...(Array.isArray(outcome?.aiErrors) && outcome.aiErrors.length > 0
        ? { aiErrors: outcome.aiErrors.slice(0, 4) }
        : {}),
    },
  });

  try {
    await replyToSlack(
      fallbackReply,
      undefined,
      outcome?.blocks,
      outcome?.image,
      outcome?.images,
    );
  } catch (error) {
    logger.error('Slack reply failed: %s', error?.message ?? error);
  }

  return true;
}

/**
 * Short in-memory history for each DM, channel thread, or phone call. This
 * helps the model understand follow-up messages. It is per-process, bounded,
 * and drops sessions that go quiet after ttlMs.
 */
export function createConversationMemory({
  maxMessages = MAX_MEMORY_MESSAGES,
  maxConversations = 500,
  ttlMs = DEFAULT_MEMORY_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const conversations = new Map();

  function prune() {
    const current = now();
    for (const [key, entry] of conversations) {
      if (current - entry.updatedAt > ttlMs) {
        conversations.delete(key);
      }
    }
  }

  return {
    get(key) {
      if (!key) {
        return [];
      }

      prune();
      const entry = conversations.get(key);
      return entry ? entry.messages.map((item) => ({ ...item })) : [];
    },

    add(key, role, text) {
      if (!key || !text) {
        return;
      }

      const value = String(text).trim();
      if (!value) {
        return;
      }

      prune();
      const entry = conversations.get(key) ?? {
        messages: [],
        updatedAt: now(),
      };
      entry.messages.push({ role, text: value });
      while (entry.messages.length > maxMessages) {
        entry.messages.shift();
      }
      entry.updatedAt = now();

      conversations.delete(key);
      conversations.set(key, entry);
      while (conversations.size > maxConversations) {
        conversations.delete(conversations.keys().next().value);
      }
    },
  };
}

/**
 * Keep a bounded in-memory list of event IDs so a Slack retry is not answered
 * twice. This is per-process; use a shared store if you run many instances.
 */
export function createEventDeduplicator(limit = MAX_SEEN_EVENTS) {
  const seen = new Set();

  return {
    firstTime(eventId) {
      if (!eventId) {
        return true;
      }

      if (seen.has(eventId)) {
        return false;
      }

      seen.add(eventId);
      if (seen.size > limit) {
        seen.delete(seen.values().next().value);
      }

      return true;
    },
  };
}
