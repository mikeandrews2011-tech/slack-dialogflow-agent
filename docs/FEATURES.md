# CASE11 Features

This list covers what the CASE11 bot and voice apps do today, what each part
needs, and its real state. It is written for Mike.

States used below:

- **Working**: tested and in use.
- **Partly working**: works with limits or needs a setup step.
- **Broken**: fails today and needs a fix or new setup.
- **Needs check**: built, but must be tried on Mike's PC or phone.

## Channels

### Slack

- **Working**: Direct messages to CASE11 and channel mentions. `POST /slack/events`
  checks the Slack signature and timestamp, and replies go to the DM or thread.
- **Working**: Quick answers (time, date, morning, weather, news, music, sports
  scores, next game, last game).
- **Working**: AI answers with tools, Dialogflow set answers as fallback.
- **Working**: Project requests ("start a project ...", "make me a ...",
  "picture of ...") are posted to Mike's CASE11 DM as `PROJECT REQUEST:` for the
  Freebuff agent.
- **Working**: "system check" DM with a report from the last 24 hours.
- **Working**: Daily 7 AM Minneapolis briefing DM (weather, calendar, mail,
  sports; muted senders are left out).
- **Working**: "Talk live" button in top-level DMs opens the voice app handoff.
- **Working**: Voice clips: "say that out loud" or "what time is it out loud"
  adds a spoken audio clip to the reply.
- **Working**: Reminders ("remind me in 20 minutes ..."), to-do list (memory
  only, resets on restart), web search, web page reader ("open example.com",
  "open link 3", "back"), link summaries, iHeartRadio links, translation.
- **Needs**: Slack signing secret, bot token with `chat:write`, `files:write`,
  and history scopes (for voice clips). No paid Slack plan is needed.

### Phone

- **Working**: Dialogflow ES phone gateway calls `POST /dialogflow-webhook`
  with the shared webhook token. Spoken text is short and clean.
- **Working**: Dialogflow intent first, then fast lanes, then AI on a fallback
  intent, all inside a 4.5 second deadline.
- **Working**: Quick answers: time, date, morning, weather, news, sports scores,
  next game, last game, music stations.
- **Working**: Signed webhook tests return HTTP 200 for all of these. A real
  call to +1 816-281-7974 needs Mike's phone to confirm audio quality.
- **Partly working**: Tool questions on the phone share the 4.5 second deadline.
  A slow Gmail summary can reach the deadline and get the short timeout line.
  The same question works in Slack without that limit.
- **Needs**: Dialogflow ES agent, Google Cloud billing as Dialogflow needs it,
  phone gateway number, `DIALOGFLOW_WEBHOOK_TOKEN` in the server environment.

### Windows widget (v1.2.0)

- **Needs check**: Floating Windows voice app. Uses `GET /voice/config`,
  `POST /voice/transcribe`, and `POST /voice/answer` with the `x-voice-token`
  header. Shows the reply and plays audio when available.
- **Needs check**: Dialogflow first, then fast lanes, then AI, with the answer
  kept inside the webhook deadline. The reply shape is `reply` plus
  `audioBase64` when speech works.
- **Working**: Download page and file links: `CASE11-Voice-Widget-v1.2.0.exe`
  and `CASE11-Voice-Widget-v1.2.0-Check.cmd` (shows the error and log path if
  the widget does not open).
- **Needs check**: Start it on Mike's PC and say one greeting and one question.
- **Needs**: Windows 10/11, microphone, internet, "allow unknown apps", and the
  Talk live link from Slack.

### Android app (v1.0.0)

- **Needs check**: Records speech, sends it to `POST /voice/transcribe`, then
  sends the text to `POST /voice/answer` and speaks the reply.
- **Working**: Download page and file link:
  `CASE11-Voice-Android-v1.0.0.apk`.
- **Needs check**: Install on Mike's phone and try one voice turn.
- **Needs**: Android phone, microphone, "install unknown apps", internet.

## Features by area

### Dialogflow intents and answering order

- **Working**: Dialogflow ES agent in project `slack-bot-518722` with 2,000
  intents. 71 greeting and "how are you" intents have many short reply
  variants. Time-of-day phrases ("good morning", etc.) go to matching intents.
- **Working**: Answering order:
  - Slack: project request, system check, fast lanes, then AI first (Groq for
    plain chat, Gemini for tools), then Dialogflow as fallback.
  - Phone: Dialogflow intent first, then fast lanes, then the Dialogflow answer
    if it is not a fallback, then AI on a fallback. This order did not change.
  - Voice apps: project request, then Dialogflow first (tool requests and help
    skip it), then fast lanes, then the Dialogflow answer or AI fallback.
- **Needs**: Google Cloud project with Dialogflow ES, a service account key
  with the Dialogflow API Client role. `DIALOGFLOW_PROJECT_ID`.
- **Partly working**: The agent is at the 2,000 intent cap. The Dialogflow
  design-time read quota (300 reads per minute) can block bulk audits for a
  short time.

### AI answers (Gemini and Groq)

- **Working**: Groq answers plain chat first; Gemini answers with built-in
  tools and is the second fallback. Failures and empty replies move to the next
  step.
- **Working**: Pending drafts (mail send/delete, calendar add) ask yes or no
  before acting.
- **Needs**: `GROQ_API_KEY` (free tier), `GEMINI_API_KEY` (free tier). Without
  them, answers fall back to Dialogflow only. `GROQ_API_KEY` also turns on voice
  transcription.

### Gmail

- **Working** (with a valid token): unread list, search, read one message,
  confirmed send, confirmed move to Trash, summarize unread mail, confirmed
  reply, mute a sender.
- **Working** (checked live 12/27): unread mail summary returned 201 unread
  messages in Slack.
- **Partly working**: Google OAuth is in testing mode, so the refresh token
  expires every 7 days. A new token from `/oauth2/start` is needed each week.
- **Needs**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `GOOGLE_REFRESH_TOKEN`, Gmail API enabled, and the Gmail scopes approved.

### Calendar

- **Working** (with a valid token, checked live 12/27): today's events,
  upcoming events, confirmed event add.
- **Partly working**: Same 7-day testing-mode token expiry.
- **Needs**: same Google OAuth setup, Calendar API enabled.

### Drive

- **Working** (with a valid token, checked live 12/27): file search.
- **Partly working**: Save a note to Drive and add to the spending sheet need
  the `drive.file` scope. The current live token does not have it yet, so these
  return a scope error until Mike re-consents at `/oauth2/start`.
- **Needs**: same Google OAuth setup, Drive API enabled.

### Sheets

- **Working** (with a valid token): read a sheet, append a row.
- **Partly working**: Spending sheet add uses Drive and Sheets; it needs the
  newer `drive.file` scope on the live token.
- **Needs**: same Google OAuth setup, Sheets API enabled.

### Tasks

- **Broken** (checked live 12/27): List, add, and complete Google Tasks return
  HTTP 403 "the Google sign-in token is missing the needed scope." The code is
  ready; the live refresh token needs the `tasks` scope.
- **Needs**: Re-consent at `/oauth2/start`, Tasks API enabled, and a fresh
  `GOOGLE_REFRESH_TOKEN` in Render.
- **Not built**: Google Keep has no tool in this bot.

### Contacts

- **Broken** (checked live 12/27): Contact lookup returns HTTP 403 "missing
  the needed scope." The code is ready; the live refresh token needs
  `contacts.readonly`.
- **Needs**: Re-consent and a fresh `GOOGLE_REFRESH_TOKEN`.

### YouTube

- **Broken** (checked live 12/27): Latest video and summarize a YouTube link
  return HTTP 403 "missing the needed scope." The code is ready; the live
  refresh token needs `youtube.readonly`.
- **Needs**: Re-consent and a fresh `GOOGLE_REFRESH_TOKEN`.

### Maps

- **Broken today** (checked live 12/27): Directions and travel time need a
  Google Maps Routes API key with a billing account. No key is set on Render
  now, so the reply is the short setup line.
- **Needs**: `GOOGLE_MAPS_API_KEY` with billing enabled.

### Sports

- **Working**: Minnesota teams (Vikings, Timberwolves, Twins, Wild, Lynx,
  Minnesota United). Last score and live game from the cached ESPN scoreboard,
  next game and last game from the ESPN team schedule with opponent, day, time,
  and score.
- **Working**: If the score cache is empty or stale, the fast lane asks ESPN
  once. Follow-ups like "who do they play next", "when is there next game",
  and "how did they do last game" take the team from recent messages. The two
  bugs from before ("next time the vikings play" gave the stale line, and
  "when is there next game" asked which team) are fixed for Slack, phone, and
  voice.
- **Needs**: free public ESPN API. No key. Internet access.

### Weather

- **Working**: Minneapolis if no city is named; current temperature and
  conditions from Open-Meteo. The warm cache is refreshed by cron/warm; a
  failed lookup uses the last good copy (up to 2 hours) with a stale note.
- **Needs**: free Open-Meteo API. No key.

### News

- **Working**: Up to 3 short headlines from Google News RSS. Fresh for 60
  minutes in the cache.
- **Needs**: no key. Internet access.

### Music

- **Working**: "play music", "play z100 chicago", "iheart ..." looks up up to 3
  iHeartRadio stations and returns names or links.
- **Needs**: free iHeart public catalog API. No key.

### Pictures

- **Working**: "picture of a red barn", "draw ...", "make me a logo" and
  similar requests are sent as project requests to the Freebuff agent through
  Mike's Slack DM. The bot itself does not make images.
- **Needs**: Slack DM relay and the Freebuff agent. No extra key.

### Project requests via GitHub

- **Working**: Slack DM and voice "start a project ..." post `PROJECT REQUEST:`
  to Mike's CASE11 DM. The Freebuff agent picks it up and works in its own
  GitHub branch. The bot does not push code to GitHub for these requests.
- **Needs**: Slack bot token and the Freebuff agent connected to the chat.

### BigQuery logging

- **Working**: Every chat, call, voice, project request, system check, and
  briefing event is written to
  `slack-bot-518722.slack_bot_logs.bot_events`. Slack DM history also reads
  recent rows from the same table for follow-up context.
- **Needs**: service account with Dialogflow API Client plus BigQuery read/write
  (or the same key given BigQuery permissions), dataset and table in Google
  Cloud. If the write fails, replies still go out.

### System check DM

- **Working**: Say "system check" in a Slack DM to get a report from the last
  24 hours: counts, errors, slow steps, and top questions. Also runs daily at
  8 AM Minneapolis time and posts a DM.
- **Needs**: BigQuery access and Slack bot token.

### 7 AM briefing

- **Working**: One DM at 7 AM Minneapolis time with weather, calendar, unread
  mail, and sports. Muted senders are left out. Runs once per day.
- **Needs**: Google OAuth token for calendar and mail (weather and sports need
  no key). Slack bot token. On Render, set `BOT_STATE_FILE` to a persistent disk
  path so reminders, mutes, and the daily marker survive restarts.

### Phone gateway

- **Working**: Dialogflow phone gateway integration at
  `POST /dialogflow-webhook`. Requires `x-webhook-token`
  (`DIALOGFLOW_WEBHOOK_TOKEN`). Empty or silent turns get a short 200 line.
- **Working**: "Speak Text For Voice" echo makes the bot voice read replies.
- **Needs**: Dialogflow phone gateway number and the shared token.
- **Needs check**: A real call from Mike's phone.

## Extras that ship with the bot

- **Working**: Translation (free Google Translate endpoint, no key).
- **Working**: Web lookup and web page reader with a safe URL guard (blocked
  private and local addresses).
- **Working**: To-do list (memory only) and reminders (state file).
- **Working**: `/oauth2/start`, `/oauth2/callback`, `/oauth2/status` for Google
  connect and diagnostics.
- **Working**: Download page `/downloads` with both apps and versions, plus the
  Windows check file.
- **Working**: `/warm` and `/warm/status` protect the phone cache; a cron job
  calls `/warm`.

## Known Dialogflow content to review (kept, not deleted)

No Dialogflow intents or training phrases were deleted in this cleanup. The
live agent has 2,000 intents and 3,017 training phrases (3,013 unique).

- **Duplicate phrases** (4 phrases across 8 intents, checked live on 12/27):
  - "i am bored": `I'm Bored`, `Bored`
  - "can you learn": `Can You Learn New Things`, `Can You Remember`
  - "cheer me up": `Cheer Up`, `Motivate Me`
  - "suggest a song": `Song Ideas`, `Recommend Music`
- **Deprecated template phrases**: 1,295 old template phrases are still in the
  agent. They are kept and listed for review, not deleted.
- **Unclear intents kept until the usage checks on 1/2 and 1/9** (26):
  Homework Help, Resume Help, Interview Prep, Help Me Decide, Help Me Think,
  Help Me Write, Give Me Advice, Give Me Ideas, Give Me A Tip, Gift Idea,
  Birthday Gift, Recommend A Book, Recommend A Movie, Quick Recipe,
  Weekend Ideas, Aches, Locked Out, Money Stuff, Phone Charger, What Is A Bot,
  What Is AI, What Is Slack, What Is Dialogflow, What Is Gemini, What Is
  GitHub, What Is JavaScript.
- **Earlier removed intents**: 1,586 one-off fact and lookup intents were
  removed on 12/26 before this cleanup. A restore file was saved outside the
  repo at that time. Nothing else was removed.

## Known broken or incomplete today

1. Google Tasks, Contacts, and YouTube return 403 until Mike re-consents at
   `https://slack-bot-luu5.onrender.com/oauth2/start` and updates
   `GOOGLE_REFRESH_TOKEN` in Render. Drive save note and spending sheet also
   need that re-consent for `drive.file`.
2. Google Maps needs billing on a Maps API key.
3. Gmail OAuth in testing mode expires the refresh token every 7 days.
4. Azure/other hosting is not used; Render free instance sleeps after idle time,
   so the first message or call can be slow while it wakes.
5. The Windows widget and Android app must be tried on Mike's PC and phone after
   this change.
