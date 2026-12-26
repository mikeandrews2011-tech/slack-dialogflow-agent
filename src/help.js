export const HELP_REPLY = [
  'Here is what I can do. Ask in plain words.',
  '',
  '- Open a website: "open example.com"',
  '- Open a link number: "open link 3"',
  '- Go back: "back"',
  '- Open iHeartRadio by default: "open a website"',
  '- Search the web or get news: "search for Minneapolis weather", "what is the current news"',
  '- Play music: "play z100 chicago", "iheart z100", "play 103.5 kiss fm"',
  '- Read email: "any unread mail", "search mail for receipt", "read email 1"',
  '- Send or delete email: "email bob@example.com about lunch tomorrow at noon", "delete the last email from alice"',
  '- Calendar: "what is on my calendar today", "add dentist to my calendar tomorrow at 2pm"',
  '- Drive and Sheets: "find my file budget", "read my sheet named Tracker", "add a row to Tracker: milk, 2"',
  '- To-do list: "add milk to my list", "show my list", "mark milk done"',
  '- Google Tasks: "add milk to my tasks", "read my tasks", "tick off milk"',
  '- Contacts: "who is Sam", "look up Mom in my contacts"',
  '- Reminders: "remind me in 20 minutes to take the pizza out", "remind me at 6 to leave"',
  '- Maps: "how long to the airport from here"',
  '- Translation: "how do you say good morning in Spanish", "translate this to French"',
  '- Daily briefing: one DM at 7 AM Minneapolis time with weather, calendar, mail, and sports',
  '- Link summary: paste a web link, then ask follow-up questions about it',
  '- YouTube: "what is my latest video", "summarize this YouTube link"',
  '- Drive and Sheets writing: "save this note to drive", "add 20 dollars to my spending sheet"',
  '- Smarter Gmail: "summarize my unread mail", "draft a reply to email 1", "mute this sender"',
  '- Voice reply: "say that out loud" after a reply, or "what time is it out loud"',
  '- Time: "what time is it"',
].join('\n');

const HELP_PATTERNS = [
  /^help$/,
  /^(please\s+)?help(\s+me)?$/,
  /^commands?$/,
  /^(show|list|give)\s+(me\s+)?(the\s+|your\s+)?(commands?|help)$/,
  /^(what|which)\s+(are|is)\s+(the\s+|your\s+|all\s+the\s+)?(commands?|options|things you can do)\b.*$/,
  /^what\s+(can|do)\s+you\s+(do|help with)\b.*$/,
  /^what\s+can\s+i\s+(ask|say|do)\b.*$/,
  /^how\s+do\s+i\s+use\s+(you|this bot|the bot)\b.*$/,
  /^(can|could)\s+you\s+help(\s+me)?$/,
];

function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when a Slack message asks for help or for the bot's commands.
 */
export function isHelpRequest(text) {
  const clean = normalizeText(text);
  if (!clean) {
    return false;
  }
  return HELP_PATTERNS.some((pattern) => pattern.test(clean));
}
