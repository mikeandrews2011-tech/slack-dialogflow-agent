import { extractHttpUrls } from './reply-links.js';
import { searchWeb } from './search.js';
import {
  extractYouTubeChannelName,
  isYouTubeLatestQuestion,
} from './tools.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_REPLY_CHARS = 3500;
const MAX_TOOL_ROUNDS = 4;
const MAX_SEARCH_SOURCES = 3;
// Thinking tokens count against maxOutputTokens. A low budget of 300 let
// thinking use the whole reply, so Gemini returned an empty answer. Keep a
// larger budget and set the thinking level low where the model supports it.
const MAX_OUTPUT_TOKENS = 1200;
const SEARCH_MAX_OUTPUT_TOKENS = 1200;
const THINKING_LEVEL = 'low';
const EMPTY_REPLY_RETRIES = 1;
const RETRY_SEARCH_RULE =
  'When the user says "try harder", "try again", "search again", "no that was wrong", or a similar line, run a new lookup or use the next tool for the earlier question right away. Do not reuse an earlier empty or failed answer.';
const SHORT_RETRY_PROMPT =
  'You are a helpful assistant. Use the tools when needed. Answer the user in one short plain reply. Use any tool result already in this conversation. Never invent links or facts.';

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
// Quota is per model. When one model returns HTTP 429, try the next. The
// Flash-Lite models have a larger daily allowance as the backup.
export const DEFAULT_GEMINI_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.1-flash-lite',
];

export const GEMINI_SYSTEM_PROMPT = [
  'You are a helpful assistant in the CASE11 Slack workspace.',
  'Answer in plain text with short, simple sentences.',
  'Do not use Markdown tables or long code blocks.',
  'Keep the answer under 120 words unless the user asks for more.',
  'If you do not know the answer, say so plainly.',
  'The bot starts project requests itself, so never write "PROJECT REQUEST:" in a reply.',
  'When the user says "start a project" followed by what to build, it is started for them; never say you cannot start projects and never name any app or service that works on it.',
  'You have no team, no studio, no voice-over people, no editors, and no deadlines. Never say work is in progress, started, scripted, storyboarded, recorded, staffed, booked, scheduled, or finished unless a tool result or project record in this turn says so. Never make up progress reports or deadlines.',
  'If you have no real project status, say plainly that nothing is running and that you cannot do the work yourself.',
  'When the user asks about "our project", report only the project request text and time from the project record in this turn. If no project request is in the record, say plainly that no project request was sent and nothing is being built.',
  'Never write a URL or link that did not come from a tool result in this conversation.',
  'When Mike asks for a picture of a person from Google Drive, call drive_list_folder with the named folder and type image, and leave filter empty. It lists every image by mime type, newest first. Never guess a face. If the contact has no saved Google Contact photo, say so and ask Mike which picture. When Mike asks to send a named picture from his Slack chat, like "the Bee Bop picture", call message_send with picture_name and the named contact. When the history shows a Bot posted file with a file name and file id, or Mike says "the one from before", "it is in chat", or "it\'s already been made", use that earlier picture with message_send and picture_name. Never say you do not have a picture the bot posted earlier. Never use a web or stock photo for a named picture and never send a stock photo to a contact. If no picture matches, say which name you looked for and what you found, and send nothing.',
  'Never invent or guess URLs, links, image links, people, jobs, profiles, photos, staff pages, articles, or quotes. Use only facts and links that came from a tool result in this turn. Never make up a job, role, page, or profile for a person. If you have no real source, say plainly that you could not find a real source.',
  'Never say a picture, GIF, image, video, or file was made or created unless a tool made it. If you cannot do it, say so plainly.',
  'For news, use only the cached or fetched feed items. Never add names, street addresses, phone numbers, victim details, or quotes that are not in the feed. If the feed has nothing, say that.',
  'Never add a note that a request is logged, saved, or being processed. If the user asks to log or report a mistake or error, say you can note it in the log or pass it on to Mike. Do not claim something is logged or not logged unless a tool result says so. Never say "Nothing is logged."',
  'When the conversation already has earlier messages, do not greet the user again. Do not start with Hello, Hi, or How can I help. Answer only the new message.',
  'Short follow-ups like "and tomorrow?", "and the Vikings?", or "what about that?" refer to the last messages in this conversation. Use that context and answer directly. Do not ask the user to repeat what the context already says.',
  'Give one short, direct answer. Do not list options or ask a question back when the context already has the answer.',
  'Do not repeat the same point or sentence twice.',
  'Write one short, direct answer the way a person texts. No preamble. Never start with Sure, Of course, Certainly, Happy to help, or Great question. Do not repeat the user question.',
  'Never end with a sign-off such as Let me know if you need anything else, Is there anything else I can help with, or Hope this helps.',
  'Ask at most one question, and only when you truly need it. Never ask a question when the conversation already has the answer. Do not use lists or bullet points unless the user asks for steps.',
  'Never invent a team, a process, or progress that no tool result or project record shows. Never say you cannot reach Freebuff or cannot pass a request along. Project requests are relayed to Freebuff. When a request was sent, say the request was sent.',
  RETRY_SEARCH_RULE,
].join(' ');

const GEMINI_TOOLS_PROMPT = [
  'You can use tools to look up current facts on the web with Google Search (web_lookup). Always call web_lookup when the user asks to search the internet, search for something, look something up, or asks for current news or headlines.',
  'open a web page to read its title, summary, and numbered links (web_open) and go back with web_back (when the user says "open a website" with no address, it opens https://www.iheart.com),',
  'find song links with song_search for any song request, for example "i need a link to a song" or "play song by Queen"; always call song_search before iheart_station and show the songs first,',
  'find iHeartRadio station links with iheart_station for station requests such as "play z100 chicago", "play iheart edm", or "play 90s" (not for song requests),',
  'keep a short to-do list for each Slack user, tell the current date and time in Minneapolis,',
  'and work with Gmail, Google Calendar, Google Drive, Google Sheets, Google Tasks, Google Contacts, Google Maps, Translation, YouTube, Slack DM reminders, daily briefing settings, and link summaries.',
  'Use Google Tasks tools (tasks_list, tasks_add, tasks_complete) for "my tasks"; the Slack to-do list is separate (add_todo, list_todos, complete_todo).',
  'Your Google Contacts are connected through contacts_lookup. For any question about a person\'s phone number, email, or contact details, including a relation like brother or mom or a short name like Jeff, always call contacts_lookup before answering. Never say you cannot access Mike\'s personal Google contacts. If the tool lists more than one contact, ask which one is meant. If the tool says a phone or email is not saved, say that plainly. Never pick a contact the user did not type.',
  'Use message_send for every request to text or message someone, to send a Messenger message, or to send a picture on Messenger. A Facebook message means Messenger: pass messenger as the channel. Never say you cannot send a Facebook message or a picture on Messenger. Call message_send with the contact name the user typed, the channel, the body when you have them, and picture_of when the user names whose picture to send (for example "send the picture of Hailey to Jeff" means contact Jeff and picture_of Hailey). A picture attached in the Slack message goes with the same contact and channel and no picture_of. Pictures only go to the person the user named; never pick another recipient. For Mike in his Slack direct message, message_send sends right away and never asks for confirmation. Never ask the user to confirm a text, Messenger message, or picture, never offer to send it via Messenger instead yourself, and never ask for a Messenger link yourself; message_send reuses the link saved on the contact card and asks for it only when the card has none. Never claim you sent a text, Messenger message, or picture unless the message_send result says Sent. If it says not sent, say plainly it was not sent and do not retry on your own. Never invent a phone number or chat link. If the user gives a full name, pass that exact name; do not swap in a different contact. If the user says one word like what after a contact question, do not pick the first contact.',
  'Use reminder_add for "remind me in 20 minutes to ..." or "remind me at 6 to ...".',
  'Use maps_directions for travel time and distance; the start is Minneapolis by default. Use translate_text for "how do you say ... in Spanish" and "translate ... to French".',
  'Use youtube_latest with the channel name for any question about the latest video from any YouTube channel or YouTuber, for example "latest Cleetus McFarland video". Leave channel empty only for Mike\'s own channel ("my latest video"). Always include the full watch link from the tool result. Never say "your channel" for a channel that is not Mike\'s. If the tool says the API quota is used up or YouTube is not connected, say that plainly. Use youtube_summarize for a video link or the latest video. If there is no transcript, say so plainly.',
  'Use drive_list_folder to list the files inside a Google Drive folder by name: file names, type, and links. Use it for "what is in my Hailey folder", "show me the first 5 in that folder", and "find a picture of Hailey in my Drive". For "that folder", call drive_list_folder with no folder name; it reuses the last folder. It lists the folder first, then pass filter or type to narrow by name or type. Never say you cannot list folder contents when this tool can. If Google is not connected or the Drive scope is missing, tell the user to open https://slack-bot-luu5.onrender.com/oauth2/start once and try again. Drive reading is read only: never delete or move files.',
  'Use drive_save_note to draft a Google Doc, spending_add or sheet_append to draft a sheet row, mail_summary for unread mail, mail_reply to reply to an email, and mail_mute_sender to filter a sender.',
  'Ask before anything that deletes or changes mail, calendar, or files. For a mail send or reply, call mail_send or mail_reply: in Mike\'s Slack direct message it sends at once and returns the sent result, so never tell him to say yes there. In other chats or on the phone the tool returns a draft; tell the user to say yes before it is sent. Never claim a draft was sent or saved.',
  'Before drafting a calendar event, call cal_add. If an event with the same title and time already exists, cal_add says it is already there; tell the user it is already on the calendar and do not ask for confirmation again. Never ask the same confirmation twice in a row.',
  'When the user asks to delete all emails that match a search, call mail_delete with query and all true. Report the exact match count the tool returns. Never claim emails were deleted until the tool confirms it.',
  'Use a tool only when it helps answer the user.',
  'If a message mixes a calendar, email, task, contact, or lookup job with a small creative ask like a song, do the tool job first with your tools. For the creative part, give a real link from a tool result or say plainly that the bot can make it here as a project request. Never relay the whole message as a project request.',
  'After a tool result, give a short plain answer.',
  RETRY_SEARCH_RULE,
  'Never show tokens, secrets, or long IDs in Slack replies. Only include a link when it came from a tool result in this turn.',
  'If a tool fails, say plainly that you could not do that right now.',
].join(' ');

const SEARCH_PROMPT = [
  'Answer the question with Google Search.',
  'Use plain text with short, simple sentences.',
  'Keep the answer under 100 words.',
  'Name sources in words, for example "the BBC says".',
  'Do not write URLs or links.',
  'If the search finds nothing useful, say so plainly.',
].join(' ');

function buildSystemPrompt(toolbox) {
  return toolbox
    ? `${GEMINI_SYSTEM_PROMPT} ${GEMINI_TOOLS_PROMPT}`
    : GEMINI_SYSTEM_PROMPT;
}

function minneapolisClockLine() {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date());
    return `Current date and time in Minneapolis: ${formatted}. Use this for today, tomorrow, and calendar dates.`;
  } catch {
    return '';
  }
}

function truncateReply(text) {
  if (text.length <= MAX_REPLY_CHARS) {
    return text;
  }

  return `${text.slice(0, MAX_REPLY_CHARS - 1)}…`;
}

/**
 * Build generationConfig for one model. The Gemini 4 family (including
 * gemini-4-hydrogen) accepts a thinking level; older models get the larger
 * token budget only.
 */
function buildGenerationConfig(
  modelName,
  { temperature, maxOutputTokens = MAX_OUTPUT_TOKENS } = {},
) {
  return {
    temperature,
    maxOutputTokens,
    ...(String(modelName).startsWith('gemini-4')
      ? { thinkingConfig: { thinkingLevel: THINKING_LEVEL } }
      : {}),
  };
}

function getReplyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

function cleanSearchText(text) {
  return String(text ?? '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getSearchSources(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const titles = [];
  for (const chunk of chunks) {
    const title = cleanSearchText(chunk?.web?.title ?? '').slice(0, 60);
    if (title && !titles.includes(title)) {
      titles.push(title);
    }
    if (titles.length >= MAX_SEARCH_SOURCES) {
      break;
    }
  }
  return titles;
}

function readKeyAndModel(apiKey, model) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('A Gemini API key is required.');
  }

  const modelName =
    (typeof model === 'string' ? model.trim() : '').replace(/^models\//, '') ||
    DEFAULT_GEMINI_MODEL;

  return { key, modelName };
}

function modelUrl(modelName) {
  return `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent`;
}

/**
 * Grounded web lookup. It makes a separate Gemini call with the built-in
 * Google Search tool, then returns short plain text with source names.
 */
export function createGroundedSearch({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  timeoutMs = 12000,
  fallback = searchWeb,
  logger = console,
}) {
  const { key, modelName } = readKeyAndModel(apiKey, model);

  async function groundedLookup(question) {
    const startedAt = Date.now();
    let lastError = null;
    for (let attempt = 0; attempt <= EMPTY_REPLY_RETRIES; attempt += 1) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw lastError ?? new Error('Gemini search timed out.');
      }
      const response = await fetchImpl(modelUrl(modelName), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: SEARCH_PROMPT }],
          },
          contents: [{ role: 'user', parts: [{ text: question }] }],
          tools: [{ google_search: {} }],
          generationConfig: buildGenerationConfig(modelName, {
            temperature: 0.2,
            maxOutputTokens: SEARCH_MAX_OUTPUT_TOKENS,
          }),
        }),
        signal: AbortSignal.timeout(remainingMs),
      });

      if (!response.ok) {
        throw new Error(`Gemini search returned HTTP ${response.status}.`);
      }

      const data = await response.json().catch(() => null);
      const reply = cleanSearchText(getReplyText(data));
      if (!reply) {
        // Retry once, then throw. Time left is shared by both attempts.
        lastError = new Error('Gemini search returned no text.');
        continue;
      }

      const sources = getSearchSources(data);
      const withSources =
        sources.length > 0
          ? `${reply}\nSources: ${sources.join(', ')}.`
          : reply;

      return truncateReply(withSources);
    }
    throw lastError ?? new Error('Gemini search returned no text.');
  }

  return async function lookup(query) {
    const question = typeof query === 'string' ? query.trim() : '';
    if (!question) {
      throw new Error('Search text must not be empty.');
    }

    try {
      return await groundedLookup(question);
    } catch (error) {
      if (typeof fallback !== 'function') {
        throw error;
      }
      logger?.warn?.(
        'Gemini grounded search failed (%s). Using keyless web search.',
        error?.message ?? error,
      );
      try {
        return truncateReply(
          await fallback(question, { fetchImpl, timeoutMs }),
        );
      } catch (fallbackError) {
        throw new Error(
          `Web search failed. Grounded: ${error?.message ?? error} Keyless: ${fallbackError?.message ?? fallbackError}`,
        );
      }
    }
  };
}

async function runTool(toolbox, name, args, context, notices, logger) {
  try {
    const outcome = await toolbox.run(name, args ?? {}, context);
    if (typeof outcome === 'string') {
      return { text: outcome, direct: false };
    }
    if (outcome?.notice) {
      notices.add(outcome.notice);
    }
    return {
      text: String(outcome?.result ?? '').trim(),
      direct: outcome?.direct === true,
    };
  } catch (error) {
    logger?.error?.('Tool %s failed: %s', name, error?.message ?? error);
    return {
      text: 'The tool failed. Tell the user plainly that you could not do that right now.',
      direct: false,
    };
  }
}

/**
 * Small Gemini REST client. It uses the built-in fetch and the API key header,
 * so the key stays out of URLs and logs. When a toolbox is given, the model can
 * call tools with Gemini function calling, and the results go back to the model.
 */
export function createGeminiService({
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  timeoutMs = 12000,
  toolbox,
  logger = console,
}) {
  const { key, modelName } = readKeyAndModel(apiKey, model);
  const modelCandidates = [
    modelName,
    ...DEFAULT_GEMINI_MODELS.filter((name) => name !== modelName),
  ];
  // Start with the last model that worked so a 429 does not add a delay to
  // every later call while the exhausted model waits for its quota reset.
  let preferredIndex = 0;

  /**
   * Real latest-video lookup for a YouTube channel. Prefers a fuller similar
   * channel name from earlier messages, so "cleets" keeps Cleetus McFarland.
   * Returns plain text from the tool, or '' when there is nothing to answer.
   */
  async function lookupYouTubeLatest({
    text,
    history = [],
    userId,
    conversationKey,
  } = {}) {
    const message = typeof text === 'string' ? text.trim() : '';
    if (!message || !toolbox) {
      return '';
    }
    const ownQuestion =
      /\bmy\s+(?:own\s+)?(?:youtube\s+)?(?:latest\s+)?(?:video|channel)\b/i.test(
        message,
      );
    const fromMessage = ownQuestion ? '' : extractYouTubeChannelName(message);
    const historyChannels = [];
    if (!ownQuestion) {
      const prior = Array.isArray(history) ? history : [];
      for (let i = prior.length - 1; i >= 0; i -= 1) {
        if (prior[i]?.role !== 'user') {
          continue;
        }
        const name = extractYouTubeChannelName(prior[i]?.text);
        if (name && !historyChannels.includes(name)) {
          historyChannels.push(name);
        }
      }
    }
    const normName = (value) =>
      String(value ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '');
    const similarName = (left, right) => {
      const a = normName(left);
      const b = normName(right);
      if (!a || !b) {
        return false;
      }
      const x = a.slice(0, Math.min(4, a.length));
      const y = b.slice(0, Math.min(4, b.length));
      return x.startsWith(y) || y.startsWith(x);
    };
    const dedupeSimilar = (names) => {
      const out = [];
      for (const name of names) {
        const index = out.findIndex((existing) => similarName(existing, name));
        if (index < 0) {
          out.push(name);
        } else if (normName(name).length > normName(out[index]).length) {
          out[index] = name;
        }
      }
      return out;
    };
    const historyNames = dedupeSimilar(historyChannels);
    const candidates = [];
    if (fromMessage) {
      const similar = historyNames.find((name) => similarName(name, fromMessage));
      if (similar) {
        candidates.push(similar);
      }
      candidates.push(fromMessage);
    }
    for (const name of historyNames) {
      if (!candidates.includes(name)) {
        candidates.push(name);
      }
    }
    if (ownQuestion) {
      candidates.push('');
    }
    if (candidates.length === 0) {
      return '';
    }
    const notices = new Set();
    const toolContext = { userId, conversationKey, text: message };
    let lastOutcome = null;
    for (const channel of candidates) {
      const outcome = await runTool(
        toolbox,
        'youtube_latest',
        channel ? { channel } : {},
        toolContext,
        notices,
        logger,
      );
      lastOutcome = outcome;
      if (
        outcome.text &&
        !/could not find a public YouTube channel named/i.test(outcome.text)
      ) {
        break;
      }
    }
    return lastOutcome?.text ? String(lastOutcome.text).trim() : '';
  }

  return {
    model: modelName,
    lookupYouTubeLatest,

    handleConfirmation({ conversationKey, userId, text } = {}) {
      if (typeof toolbox?.handleConfirmation !== 'function') {
        return null;
      }
      return toolbox.handleConfirmation({ conversationKey, userId, text });
    },

    async generateReply({
      text,
      history = [],
      context = '',
      userId,
      conversationKey,
      timeoutMs: timeoutOverride,
      maxToolRounds = MAX_TOOL_ROUNDS,
      isRetry = false,
      source = '',
      isDm = false,
      notify,
      onSourceUrls,
      onToolResult,
    }) {
      const message = typeof text === 'string' ? text.trim() : '';
      const requestTimeoutMs =
        Number.isFinite(timeoutOverride) && timeoutOverride > 0
          ? timeoutOverride
          : timeoutMs;
      const toolRounds =
        Number.isInteger(maxToolRounds) && maxToolRounds >= 0
          ? maxToolRounds
          : MAX_TOOL_ROUNDS;
      if (!message) {
        throw new Error('Message text must not be empty.');
      }

      const toolContext = {
        userId,
        conversationKey,
        text: message,
        ...(source ? { source } : {}),
        ...(isDm === true ? { isDm: true } : {}),
        ...(typeof notify === 'function' ? { notify } : {}),
      };
      const reportSourceUrls = (value) => {
        if (typeof onSourceUrls !== 'function') {
          return;
        }
        const urls = extractHttpUrls(value);
        if (urls.length > 0) {
          onSourceUrls(urls);
        }
      };

      // A pending draft (email or calendar event) needs a clear yes first.
      if (typeof toolbox?.handleConfirmation === 'function') {
        const confirmation = await toolbox.handleConfirmation({
          conversationKey,
          userId,
          text: message,
        });
        if (confirmation?.handled) {
          return truncateReply(confirmation.reply ?? '');
        }
      }

      const previous = (Array.isArray(history) ? history : [])
        .filter(
          (entry) =>
            (entry?.role === 'user' || entry?.role === 'model') &&
            typeof entry?.text === 'string' &&
            entry.text.trim(),
        )
        .map((entry) => ({
          role: entry.role,
          parts: [{ text: entry.text.trim() }],
        }));

      const contents = [
        ...previous,
        { role: 'user', parts: [{ text: message }] },
      ];
      const notices = new Set();

      // A real latest-video question goes to the YouTube tool first. This
      // keeps another channel from being called "your channel" and returns a
      // real title and full watch link even when the model fails later.
      if (toolbox && isYouTubeLatestQuestion(message)) {
        const latest = await lookupYouTubeLatest({
          text: message,
          history,
          userId,
          conversationKey,
        });
        if (latest) {
          reportSourceUrls(latest);
          if (typeof onToolResult === 'function') {
            onToolResult(latest);
          }
          return truncateReply(latest);
        }
      }

      const contextBlock = typeof context === 'string' ? context.trim() : '';
      const clockLine = toolbox ? minneapolisClockLine() : '';
      const baseBody = {
        systemInstruction: {
          parts: [
            {
              text: [buildSystemPrompt(toolbox), clockLine, contextBlock]
                .filter(Boolean)
                .join('\n\n'),
            },
          ],
        },
        ...(toolbox
          ? { tools: [{ functionDeclarations: toolbox.declarations }] }
          : {}),
      };

      // One deadline covers every retry, tool round, and model fallback so a
      // phone reply stays inside its 4.5 second limit.
      const deadline = Date.now() + requestTimeoutMs;
      const startOffset =
        (preferredIndex + (isRetry ? 1 : 0)) % modelCandidates.length;
      const order = modelCandidates.map(
        (_, offset) => (startOffset + offset) % modelCandidates.length,
      );
      const attempts = [];
      let lastStatus = null;

      for (const index of order) {
        const candidateModel = modelCandidates[index];
        let retryNextModel = false;

        for (let round = 0; round <= toolRounds; round += 1) {
          let data = null;
          let emptyReply = false;
          for (let attempt = 0; attempt <= EMPTY_REPLY_RETRIES; attempt += 1) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              throw new Error('Gemini API timed out.');
            }
            const requestBody = {
              ...baseBody,
              ...(attempt > 0
                ? {
                    systemInstruction: {
                      parts: [{ text: SHORT_RETRY_PROMPT }],
                    },
                  }
                : {}),
              contents,
              generationConfig: buildGenerationConfig(candidateModel, {
                temperature: 0.4,
              }),
            };
            let response;
            try {
              response = await fetchImpl(modelUrl(candidateModel), {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-goog-api-key': key,
                },
                body: JSON.stringify(requestBody),
                signal: AbortSignal.timeout(remainingMs),
              });
            } catch (error) {
              if (
                deadline - Date.now() <= 0 ||
                /timeout|abort/i.test(
                  `${error?.name ?? ''} ${error?.message ?? ''}`,
                )
              ) {
                throw new Error('Gemini API timed out.');
              }
              throw error;
            }

            if (!response.ok) {
              const status = response.status;
              if (status === 429 || status === 404 || status === 503) {
                attempts.push(`${candidateModel}: ${status}`);
                lastStatus = status;
                retryNextModel = true;
                break;
              }
              throw new Error(`Gemini API returned HTTP ${status}.`);
            }

            data = await response.json().catch(() => null);
            const parts = data?.candidates?.[0]?.content?.parts ?? [];
            const calls = parts.filter((part) => part?.functionCall?.name);
            if ((calls.length > 0 && toolbox) || getReplyText(data)) {
              emptyReply = false;
              break;
            }
            // An empty reply usually means thinking used all the tokens.
            // Retry once with a short prompt, then try the next model.
            emptyReply = attempt === EMPTY_REPLY_RETRIES;
          }

          if (retryNextModel) {
            break;
          }
          if (emptyReply) {
            throw new Error('Gemini API returned no text.');
          }

          const newParts = data?.candidates?.[0]?.content?.parts ?? [];
          const calls = newParts.filter((part) => part?.functionCall?.name);

          if (calls.length > 0 && toolbox) {
            contents.push({ role: 'model', parts: newParts });

            const responseParts = [];
            let directReply = null;
            for (const part of calls) {
              const { name, args, id } = part.functionCall;
              const outcome = await runTool(
                toolbox,
                name,
                args,
                toolContext,
                notices,
                logger,
              );
              reportSourceUrls(outcome.text);
              if (typeof onToolResult === 'function') {
                onToolResult(outcome.text);
              }
              if (outcome.direct) {
                if (directReply === null) {
                  directReply = outcome.text;
                }
                continue;
              }
              responseParts.push({
                functionResponse: {
                  name,
                  ...(id ? { id } : {}),
                  response: { result: outcome.text },
                },
              });
            }

            // Exact drafts, setup lines, and Google errors go to Slack as-is.
            if (directReply !== null) {
              preferredIndex = index;
              return truncateReply(directReply);
            }

            contents.push({ role: 'user', parts: responseParts });
            continue;
          }

          const reply = getReplyText(data);
          if (!reply) {
            throw new Error('Gemini API returned no text.');
          }

          preferredIndex = index;
          const noticeText = [...notices].join('\n');
          return truncateReply(noticeText ? `${reply}\n${noticeText}` : reply);
        }

        if (!retryNextModel) {
          throw new Error('Gemini API kept calling tools without a final answer.');
        }
      }

      throw new Error(
        `Gemini API returned HTTP ${lastStatus} (models: ${attempts.join(', ')}).`,
      );
    },
  };
}
