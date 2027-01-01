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
- **Working (v1.5.0)**: Slack fast-answer order: a strong Dialogflow intent
  answer first, then model-free fast paths (time and date, cached weather,
  cached news, cached sports, YouTube latest lookup, calendar today/next, and
  plain arithmetic), then the AI. Fresh weather, news, and sports caches answer
  in under 1 second. A stale cache says so plainly at once. An empty cache
  refreshes once with a short 1.2 second limit, then answers and never falls
  through to the AI just because the cache is empty. Quick questions cap the
  Dialogflow-first check at 650 ms, so a fresh cache still answers in under 1
  second when Dialogflow is slow. The phone path is unchanged.
- **Working**: Quick answers (time, date, morning, weather, news, music, sports
  scores, next game, last game).
- **Working**: AI answers with tools, Dialogflow set answers as fallback.
- **Working**: Slack replies hold only the answer, with no `You said:` echo
  line. The BigQuery log row stores the question and answer separately.
  After the first turn there is no repeated greeting, no sign-off, and no
  `Sure!` preamble. Project requests and system-check replies keep their fixed
  format.
- **Working**: Slack AI replies pass a hard link check. The bot collects every
  http(s) URL in the reply, including Markdown and image links. Each URL must
  fetch OK or come from a real tool result in that turn. If any URL fails, the
  bot replaces the reply with one short honest line and sends no URL. Real news,
  radio, and song tool links pass through.
- **Working**: Project requests ("start a project ...", "make me a ...",
  "picture of ...", "make me a GIF of ...", "make an animation of ...",
  "draw me ...") are posted to Mike's CASE11 DM as `PROJECT REQUEST:` for the
  Freebuff agent. They never go to the AI.
- **Working**: "system check" DM with a report from the last 24 hours.
- **Working**: Daily 7 AM Minneapolis briefing DM (weather, calendar, mail,
  sports; muted senders are left out).
- **Working**: "Talk live" button in top-level DMs opens the voice app handoff.
- **Working**: Voice clips: "say that out loud" or "what time is it out loud"
  adds a spoken audio clip to the reply.
- **Working**: Reminders ("remind me in 20 minutes ..."), to-do list (memory
  only, resets on restart), web search, web page reader ("open example.com",
  "open link 3", "back"), link summaries, iHeartRadio links, translation.
- **Needs**: Slack signing secret, bot token with `chat:write`, `files:read`,
  `files:write`, and history scopes (for voice clips and named chat pictures).
  No paid Slack plan is needed.

### Phone

- **Working**: Dialogflow ES phone gateway calls `POST /dialogflow-webhook`
  with the shared webhook token. Spoken text is short and clean.
- **Working**: Dialogflow intent first, then fast lanes, then AI on a fallback
  intent, all inside a 4.5 second deadline.
- **Working**: Quick answers: time, date, morning, weather, news, sports scores,
  next game, last game, music stations.
- **Working**: The BigQuery log row stores both sides (`question` has the
  caller words, `answer` has the plain reply). The phone speaks only the answer,
  with no `You said:` prefix. Empty or silent turns get no echo.
- **Working**: Signed webhook tests return HTTP 200 for all of these. A real
  call to +1 816-281-7974 needs Mike's phone to confirm audio quality.
- **Partly working**: Tool questions on the phone share the 4.5 second deadline.
  A slow Gmail summary can reach the deadline and get the short timeout line.
  The same question works in Slack without that limit.
- **Needs**: Dialogflow ES agent, Google Cloud billing as Dialogflow needs it,
  phone gateway number, `DIALOGFLOW_WEBHOOK_TOKEN` in the server environment.

### Texting, Calling, and Messenger (PC bridge, v1.7.0, calls in v1.8.0, pictures in v1.9.0)

- **Needs check**: Mike can ask in Slack text or on a phone call to text a
  contact through TextNow or message a contact through Messenger. The bot
  reads the full saved Google Contacts directory (name, all phone numbers,
  emails) and the Dialogflow `contact` aliases as the send list. There is no
  hand-typed contacts sheet.
- **Needs check**: In Mike's Slack DM, a text or Messenger request sends right
  away once the contact, channel, message, and (for Messenger) the saved link
  are known. v1.16.0 removed the yes step there. More than one matching contact
  asks which one; more than one phone number asks which number. A missing
  contact or message is asked for. An unclear channel asks `text` or
  `Messenger` once. A missing Messenger link asks once. Other users, other
  channels, the phone path, and calls still show the exact contact, target
  number or chat link, and message text, then wait for `yes`. A missing phone
  or Messenger link is stated plainly. The bot never invents a number or link.
  A name matches only the saved contact: a different surname such as
  `Mary Tomasko` never falls back to `Mary Rita`, and a first name that fits
  more than one contact asks which one. A Facebook message uses Messenger.
  Contact cards show the saved Messenger chat link with phone, email, and
  photo. Saved links also go to the `CASE11 Messenger Links` Google Sheet so
  they survive a restart.
- **v1.9.0**: A raw number with no saved Google Contact gets the same Slack
  card with "Information unavailable" and only the number. Call and text cards
  stay in Slack; the phone path reads the contact name aloud.
- **Needs check**: The first Messenger send for a contact asks Mike for that
  chat link once. Valid Messenger or Facebook chat links are saved on the
  contact card and in the `CASE11 Messenger Links` Google Sheet, then reused
  and shown on the card, so Mike does not fill a list by hand and a redeploy
  does not lose the link.
- **Needs check**: One request id goes to the bridge for each message. Repeated
  `yes`, retries, and timeouts cannot send twice. An unclear result says so and
  offers `check send` or `cancel`.
- **Needs**: A small bridge app on Mike's Windows PC (`bridge/`), Node.js 20+,
  Chrome or Edge, manual sign-in to TextNow and Messenger once on that PC, a
  free ngrok tunnel, and `BRIDGE_URL` plus `BRIDGE_TOKEN` on the server. Keep
  the PC and bridge window open when sending. No paid server is used.

### v1.8.0 fixes

- **Fixed (needs live check on Mike's PC)**: Drive picture search. When Mike
  names a Drive folder and asks for a picture (for example `i want a piture of
  hailey from my google drive`), the bot lists every image file in that folder
  by mime type, newest first, with no file-name filter. Names such as
  `Snapchat-1786501133.jpg` and `received_170315560922491.jpeg` now appear. It
  says "no image files" only when the folder truly has no images.
- **Needs check**: Drive picture picking uses the saved Google Contact photo.
  Contact cards now carry the People API `photos` URL for the saved contact.
  The bot compares that photo with the newest Drive pictures using Gemini
  vision and picks a match. When the contact has no saved photo, or no match is
  confirmed, it says so and asks Mike which picture; it never guesses a face.
- **Needs check**: Calls and texts show an action card in the Slack DM with the
  contact name, saved photo (or `No photo saved in Google Contacts.`), the
  action, and the result. The card goes with the confirmation message and the
  final result. On the phone path the spoken reply includes the contact's
  name. `call Jeff` and `call my brother` use a new additive `call` channel on
  the PC bridge (TextNow call button); messages still use the v1.7.0 TextNow
  and Messenger channels.
- **Needs check**: The confirmation rule is unchanged: show the exact contact,
  number or link, and message (or call target), then wait for `yes`. A repeated
  `yes` cannot send or call twice.

### v1.9.0 fixes

- **Needs check**: When Mike calls or texts a number with no saved Google
  Contact, the Slack card still shows with **Information unavailable** in place
  of the name and photo, and only the number being called or texted. The bot
  never guesses a name.
- **Working**: Call and text action cards stay in Slack only. On the phone
  path the bot reads the saved contact name aloud (or the number when there is
  no contact).
- **Working**: GitHub Actions workflow `.github/workflows/container-test.yml`
  runs on every push to any branch and on pull requests. Job 1 is the offline
  `Dockerfile.test` gate with no network. Job 2 runs live checks with the
  network on: Render health, phone webhook with "what time is it", Slack
  `auth.test`, Dialogflow agent reachable, and Google token refresh. It never
  sends a real message, call, or order. A green run is what allows a push to
  Render to go live, per Mike's rule.

### v1.20.0 PC actions

- **Working**: In Mike's Slack DM only (`UCPJ17CKW` in `D0B2JMUH43B`), full-sentence requests now reach his Windows PC through the existing PC bridge and `BRIDGE_TOKEN`. There is no yes step. Other users, other Slack channels, and the phone line get a plain refusal before any bridge call. The bridge also checks the owner Slack user id.
- **Working**: `open downloads folder on my pc` opens known Windows folders (downloads, documents, desktop, pictures, music, videos, home). `open notepad on my pc` and similar open allowlisted apps (Notepad, Calculator, Paint, File Explorer, Chrome, Edge, WordPad, Settings). `run ipconfig on my pc` and similar run allowlisted read-only commands (ipconfig, whoami, hostname, ver, date, time).
- **Working**: `take a screenshot of my pc` captures the screen on the PC through PowerShell and uploads the PNG into the same Slack DM. Bot v1.20.0 pairs with bridge v1.10.0.
- **Needs check on Mike's PC**: Run `UPDATE-BRIDGE.cmd` so the bridge updates to 1.10.0, restart the bridge window and the cloudflared window, then try one folder open, one app open, one simple command, and one screenshot from Slack. Container tests cannot touch a real Windows desktop or cloudflared tunnel.
- **Not used**: Chrome Remote Desktop from Render. It needs a full headless browser, Mike's Google sign-in and 2FA, and may be blocked from a datacenter IP. The existing bridge is the reliable path. Chrome Remote Desktop is still the way Mike and his assistant control the full desktop by hand.

### v1.19.4 fixes

- **Working**: No yes step in Mike's Slack DM for picture sends, text sends,
  Messenger sends, email sends, and email replies. A request goes straight
  out and the reply reports the result in one line. Missing details such as a
  contact, message body, Messenger link, or email fields still ask once.
- **Working**: The yes step stays for other users, other Slack channels,
  calls, and the phone path. A phone call still asks before it places the
  call. `mail_delete`, `cal_add`, and sheet or Drive drafts keep their yes
  step.
- **Working**: `Send the bee bop picture to Jeff` in Mike's DM still finds the
  chat picture and sends at once with no yes prompt. The bridge version at that
  release was 1.9.2.

### v1.19.3 fixes

- **Needs check on Mike's PC (bridge 1.9.2)**: Messenger picture attach now
  clicks the photo or attachment button first and waits for the hidden file
  input to appear. It also handles the paperclip/photo menu and the e2ee chat
  link. If the button, menu, upload input, or attach step is missing, the error
  names that step. The old driver looked only for an input already in the page,
  so it timed out on Messenger's chat composer.
- **Working**: Conversation memory for pictures now reads recent BigQuery chat
  rows and `bot_posted_file` rows (file name and Slack file id) from the saved
  DM history. Phrases like "the one from before", "it is in chat", "it's
  already been made", and "the picture of Bee Bop" resolve the earlier picture
  and recipient. The bot never says it does not have a picture it posted
  earlier. Every Slack file the bot posts is logged as a `bot_posted_file` row
  with the file name and file id. The bridge version is 1.9.2.

### v1.19.2 fixes

- **Working**: A message that names a contact and a picture, such as "Send the
  bee bop picture to jeff" or "I want you to send the bee bop picture to jeff",
  now goes to the Messenger picture-send path. In Mike's Slack DM it sends with
  no yes step. It never goes to a Drive or web photo search.
- **Working**: "the Bee Bop picture" is found in Mike's Slack DM with the
  `files:read` scope. The bot reads recent DM images and picks the newest whose
  file name matches. It found `F0D1E6M9MS6` (`beebop_manly.png`). "the picture
  of Hailey" still uses the Google Drive folder for Hailey.
- **Working**: A stock Openverse or Wikipedia photo is never used for a named
  picture and never sent to a contact. If no chat picture matches, the bot says
  which name it looked for, lists what it found, and sends nothing.

### v1.19.1 fixes

- **Working**: `UPDATE-BRIDGE.cmd` now downloads `update-bridge.js` from
  `/bridge/file?path=update-bridge.js` (the same route the manifest uses).
  The old v1.19.0 file used `/bridge/files/update-bridge.js`, which gave 404.
  The server also keeps `/bridge/files/:file` as an alias, so old cmd copies
  already on the PC still work. The cmd runs `update-bridge.js` first, which
  updates `start-bridge.cmd` and `package.json` before the cmd calls
  `start-bridge.cmd`. Bridge version was 1.9.1 at that release.

### v1.19.0 fixes

- **Needs check on Mike's PC (bridge 1.9.0)**: Messenger picture sending is
  built in. `send this picture to Jeff on Messenger` (with a picture attached
  in the same Slack message) and `send the picture of Hailey to Jeff` send the
  picture to the named contact on Messenger. The bot hosts the picture at a
  short-lived random link on the Render server (30 minutes, 8 MB limit). The
  bridge downloads it to a temp file, attaches it in the open Messenger chat,
  sends it, and deletes the temp file. A local picture path is also accepted
  only inside the bridge `data` folder or `BRIDGE_ALLOWED_DIRS`.
- **Needs check**: In Mike's Slack DM a picture send goes right away with no
  yes step, just like a text. It uses the Messenger link saved on the contact
  card. It asks for a link only when the card has none. Pictures go only to the
  contact Mike named, never to another person, and only on Messenger. If the
  bridge fails, the bot says plainly the picture was not sent and never retries
  on its own. There are no new Slack commands.
- **Needs check**: The PC bridge now updates itself. Each start runs
  `update-bridge.js`, which checks `/bridge/manifest` on Render and replaces
  changed bridge files. An old v1.8.0 copy needs one first update: close the
  bridge window, put `UPDATE-BRIDGE.cmd` from
  `https://slack-bot-luu5.onrender.com/bridge/UPDATE-BRIDGE.cmd` in
  `C:\case11-bridge`, and double-click it. After that, no PC manual step is
  needed for bridge updates. `.env`, `data`, and sign-in profiles are kept.
- **Working**: The phone webhook uses the same picture-send path. The phone
  asks for `yes` before sending a picture, like other phone sends.

### v1.18.0 fixes

- **Fixed (needs live check on Mike's PC)**: `google contacts` and `list my
  contacts` answer fast from the quick contacts path with a short numbered
  list of saved names. They never wait for the 12 second AI lookup and never
  answer `Sorry, I could not answer that right now.`
- **Fixed**: `facebook message` in a send request means Messenger. `send jeff
  a facebook message` asks for the body when none is written, reuses the saved
  Messenger link, and sends through the same Messenger bridge channel. The bot
  never answers `I'm not able to send a Facebook message`.
- **Fixed**: Contact matching uses only alias terms that match the typed name,
  so `Jeff Andrews` never matches `Hailey Andrews`. A different surname or a
  nickname synonym cannot pull in another contact. A bare `what` after a
  contact choice is not a choice: the bot lists the choices again and never
  picks contact 1.
- **Fixed**: If the bot asks `Would you like me to send it via Messenger
  instead?` and Mike says `yes`, the same send continues. It uses the saved
  Messenger link on the card, asks for the body only when none was written,
  and sends. It no longer stops with `Yes, I will do that for you.` with no
  action.
- **Fixed**: A contact's Messenger chat link is saved on the contact card and
  shown with phone, email, and photo (`Messenger: <url>` or `not saved`). The
  send flow reads the saved link first and asks for a link only when the card
  has none. Links are also saved in the `CASE11 Messenger Links` Google Sheet,
  so a link saved earlier survives a Render restart or redeploy. The 06:06 UTC
  Jeff link was lost because the old local state file was wiped on the v1.17.0
  deploy, and the earlier Slack-wrapped link had gone to the page reader.
- **Kept**: Mary Rita and Mary Tomasko stay two separate contacts. No alias
  joins them.

### v1.17.0 fixes

- **Fixed (needs live check on Mike's PC)**: A Messenger link pasted after the
  bot asks for it now sends the waiting message at once. The bot keeps the
  pending contact, channel, and message text across turns on both the
  fast-path request and the AI-path request. It takes the next
  `messenger.com/e2ee/t/`, `messenger.com/t/`, or `m.me` link, including a
  Slack `<url|label>` link, saves it for that contact, and sends the saved
  text with no new question and no yes step.
- **Fixed**: The AI now has a `message_send` tool. In Mike's Slack DM the tool
  sends right away and the prompt and tool results never ask for a
  confirmation step. The AI prompt no longer tells the model to ask for a
  Messenger link itself.
- **Fixed**: A request such as `send facebook message to mary tomasko` matches
  only a saved contact named Mary Tomasko. It no longer falls back to Mary
  Rita because the first name Mary matches. The reply uses the name Mike
  typed. A first name only, when more than one saved contact matches, asks
  which one and lists them.
- **Fixed**: A Dialogflow fulfillment callback for a Slack session that the
  server just asked about no longer runs the phone webhook AI path or writes a
  `webhook` row in `bot_events`. Slack messages stay on the Slack path.

### v1.16.0 fixes

- **Needs check**: In Mike's Slack DM with the bot, `text Jeff saying hello`,
  `message Jeff on Messenger saying hello`, and `send it` send right away. The
  bot does not ask `Reply yes to send` first. It still asks for a missing
  contact or message, asks `text` or `Messenger` once when the channel is
  clear, and asks once for a Messenger chat link when none is saved. After the
  link is saved, it sends the message at once.
- **Working**: The yes step stays for every other Slack user, for channel
  mentions, for the phone path, for calls, and for other actions such as
  deleting intents or pushing code.
- **Working**: The AI prompt now tells the model about the direct send in
  Mike's Slack DM.

### v1.15.0 fixes

- **Fixed (needs live check on Mike's PC)**: A Messenger chat link pasted in
  Slack is now saved for the waiting contact instead of being sent to the web
  page reader. Links such as `https://www.messenger.com/e2ee/t/<id>`,
  `https://www.messenger.com/t/<id>`, and `https://m.me/<name>` count,
  including Slack's `<url|label>` wrapping. The bot replies that the link is
  saved, then asks before sending.
- **Fixed**: After a Messenger link is saved, `message Jeff on Messenger saying
  ...` (or `yes` / `send it`) uses the PC bridge `/send` with channel
  `messenger` and that chat link. The TextNow path is unchanged.
- **Fixed**: The bot says `Sent to <name> on Messenger.` only when the bridge
  answers `sent: true`. Otherwise it says plainly that the message was not
  sent and gives the reason.

### v1.14.0 fixes

- **Working**: The PC bridge TextNow driver now looks for the current "New
  Text" button first, then the older "New Message" and "New chat" names. It
  also matches more recipient search box placeholders. The driver fails fast:
  it opens the page with a 25 second limit, checks all selectors inside short
  total waits, and gives a clear error when the New Text button or message box
  is missing.
- **Working**: Slack text sends now wait up to about 90 seconds for the PC
  bridge instead of giving up early. While the bridge works, Slack gets one
  plain line that says the text is going out, that it can take about 90
  seconds, and that it will not send twice. The final line says if it was sent
  or not. The one request id rule stays, and `check send` and `send now` work
  as before. The phone path still answers right away and checks in background.
  The bridge version is 1.9.1.

### v1.13.0 fixes

- **Working**: Slack web photo requests such as "i need a picture of george
  clooney", "get me a photo of X", "find a picture of X", and "show me a
  picture of X" now download a real openly licensed photo and upload it into
  the Slack DM. The bot tries the Wikipedia page image first (Wikipedia and
  Wikimedia Commons APIs), then Openverse. It uses a scaled 1000 px image under
  Slack's size limit and checks the jpg, png, gif, or webp bytes. The caption
  names the subject and source, for example "George Clooney, photo from
  Wikimedia Commons." It never makes an image. If no photo is found, it says
  so in one line and offers a Drive photo or an AI picture instead. The order
  stays saved contact photo and Drive folder pictures first, then web search.
  The phone path stays text only.

### v1.12.0 fixes

- **Working**: Slack show/send/see picture requests, singular or plural, now post
  real image files into the Slack DM and never a bare link list. Examples:
  "show me pictures of hailey", "pictures of shyler", "send me a photo of
  hailey", and "i want to see hailey photos". A plural request posts up to the
  3 newest pictures from the named folder as separate uploads, with one short
  caption line that names the folder and the file names, and says more are in
  the folder. A singular request keeps the newest-picture behavior and offers
  other pictures. Folder order stays newest first with all images and no name
  filter. The 10 MB thumbnail handling stays. The phone path stays text only.

### v1.11.0 fixes

- **Working**: Version and update questions ("what version are you", "what
  is the current update", "what update are you on", "what changed in the
  last update") answer in 1 to 3 short lines on both Slack and the phone path.
  The answer reads the version and latest change from `package.json` and the
  commit from the Render `RENDER_GIT_COMMIT` value. If no commit is present,
  it gives the version without a commit line. It never uses Dialogflow or the
  knowledge base. The phone path reads the same text aloud.

### v1.10.0 fixes

- **Needs check in Slack**: A Drive picture request in Slack now downloads the
  chosen jpg, png, gif, or webp image from Google Drive and uploads the real
  file into the Slack DM, so the picture shows in the chat. It keeps the
  newest-first folder lookup and saved-contact photo match. With no clear
  match it sends the newest picture from the folder, says the file name, and
  offers other pictures by number or name. Files over 10 MB use the Drive
  thumbnail when one is available, and non-image files are never uploaded.
  If the download fails, the reply says so and shows the file link. The phone
  path stays text only and never attaches an image.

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
  - Slack: project request, system check, then a strong Dialogflow intent
    answer, then model-free fast paths, then AI (Gemini for plain chat and tool
    jobs, then Groq `openai/gpt-oss-120b` as the backup for plain chat). Tool
    actions such as email or Drive still skip Dialogflow set answers.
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

- **Working**: Gemini answers first for plain chat and tool jobs, with the
  free `GEMINI_API_KEY`. The default model is `gemini-4-hydrogen`; set
  `GEMINI_MODEL` to use another free-tier model id your key allows. Groq
  `openai/gpt-oss-120b` is the backup for plain chat when Gemini fails or
  returns an empty reply. Tool jobs do not use Groq. Failures and empty replies
  move to the next step. Phone keeps Dialogflow intent first and uses the AI
  only on a fallback intent, inside the 4.5 second deadline.
- **Fixed**: Gemini replies use a 1200-token output budget and the low thinking
  level for `gemini-4-hydrogen`, so thinking tokens no longer use up the reply
  and cause "Gemini API returned no text." An empty reply is retried once
  with a short prompt before the next step. All retries share the phone 4.5
  second deadline.
- **Fixed (v1.5.0)**: A one-line Slack factual question with no tools gets a
  total 4.5 second budget, including the short 2.5 second Dialogflow-first
  check. Gemini gets about 1.5 seconds, then Groq gets the rest, so a simple
  question such as "what is the capital of France?" answers well under 5
  seconds instead of reaching the 14.5 second cutoff. Tool requests keep the
  full Slack time cap.
- **Fixed (v1.4.0)**: Each AI call (Gemini answer, Gemini web search, Groq) has
  a 12 second total deadline. A Slack reply has a hard 14.5 second cap, so one
  message never takes more than 15 seconds.
- **Fixed (v1.4.0)**: When Gemini returns no text, the bot retries once with a
  short prompt, then uses Groq for plain chat. If a tool result already exists
  (for example YouTube or web search data), the bot builds the reply from that
  data without asking the AI for the whole answer again.
- **Fixed (v1.4.0)**: A Groq HTTP 400/422 body is logged with the rejected
  fields. Groq then retries the same model without the optional fields, or
  moves to the next free model when the model itself is rejected.
- **Fixed**: "try harder", "try again", "yes try harder", "no that was
  wrong", and similar lines rerun the earlier real question with a fresh
  lookup. Short replies like "no" are skipped. The retry uses the next model,
  tool, or provider right away and stays inside the Slack time cap. The failed
  turn is not reused as the answer.
- **Fixed**: The AI instructions forbid made-up URLs, image links, people, jobs,
  profiles, photos, staff pages, articles, and quotes. If there is no real
  source, the model must say so plainly. The Slack link check is a second guard
  before the reply is stored or sent.
- **Working**: Pending drafts (mail send/delete, calendar add) ask yes or no
  before acting.
- **Needs**: `GROQ_API_KEY` (free tier), `GEMINI_API_KEY` (free tier). Without
  them, answers fall back to Dialogflow only. `GROQ_API_KEY` also turns on voice
  transcription.

### Gmail

- **Working** (with a valid token): unread list, search, read one message,
  confirmed send, confirmed move to Trash, summarize unread mail, confirmed
  reply, mute a sender.
- **Fixed (needs live check on Mike's PC)**: search pages through all matches
  and skips Trash. Delete-all shows the real count, waits for yes, moves in
  batches of 25, checks each Gmail response for the TRASH label, and reports
  moved and failed counts. The tests use a mocked Gmail API, so Mike must
  check it live with real Cash App mail.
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

- **Working (v1.5.0)**: `drive_list_folder` lists the files inside a Drive
  folder by folder name: file names, type, and links. Ask "what is in my Hailey
  folder", "show me the first 5 in that folder", or "find a picture of Hailey
  in my Drive". The bot lists the folder first, then filters by name or type.
  It remembers the last folder for "that folder". Read only: it never deletes
  or moves files.
- **Fixed (v1.8.0, v1.10.0 uploads the image)**: A picture request for a named
  folder lists every image by mime type, newest first, with no name filter. The
  direct picture path compares the saved Google Contact photo to the newest
  pictures when Gemini is set up. With no saved photo or no match it sends the
  newest picture in the folder, says the file name, and offers others. In Slack
  the real image file is uploaded to the DM; the phone path stays text only.
- **Working** (with a valid token, checked live 12/27): file search.
- **Working scope check (12/29)**: The live Google token already has
  `drive.readonly` and `drive.file`, so no reconnect is needed right now. If a
  later token lacks Drive read access, the bot says plainly to reconnect at
  `https://slack-bot-luu5.onrender.com/oauth2/start`. Save a note to Drive and
  add to the spending sheet still need `drive.file`.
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

- **Fixed (v1.6.0)**: Contact lookup reads all saved Google Contacts, page by
  page, not just the first 100. It matches full names, partial names (so
  "Jeff Andrews" finds the saved contact "Jeff"), relations, phone numbers,
  emails, and the synonyms in the Dialogflow `contact` entity (so "my brother"
  finds Jeff by phone). The answer lists the saved phone and email and says
  plainly when a field is not saved. When more than one contact matches, it
  asks which one is meant and accepts a number or name reply.
- **Fixed (v1.6.0)**: Contact questions on Slack text and phone use the direct
  contact lookup before the AI, so Gemini timeouts no longer block them. The
  AI prompt now says Google Contacts are connected and never to claim it cannot
  access them.
- **Scope**: `contacts.readonly` is enough. Other Contacts need the extra
  `contacts.other.readonly` scope, so that list is not read.
- **Working with v1.7.0**: The same full Google Contacts lookup is the send
  list for TextNow texts and Messenger messages. See the PC bridge section.
- **Added in v1.8.0**: Contact records and action cards carry the saved People
  API photo URL. Contacts with no saved photo say so plainly.

### YouTube

- **Fixed (v1.4.0)**: `youtube_latest` now looks up any public YouTube channel
  by name (for example Cleetus McFarland) through the YouTube Data API. It
  finds the channel, reads its uploads playlist, and returns the real latest
  video title and full watch link `https://www.youtube.com/watch?v=...`. When
  the channel is not found, or has no public videos, the reply says so plainly.
  If the YouTube quota is used up, the API is disabled, or the Google token
  lacks YouTube permission, the reply says that instead of "your channel has no
  videos."
- **Fixed (v1.5.0)**: On Slack, a latest-video question uses the deterministic
  YouTube lookup in the fast path (after Dialogflow falls back) before any AI
  text call. A misspelled or short channel name such as "cleets" prefers the
  fuller channel name from earlier messages in the same conversation (for
  example Cleetus McFarland), not a different fuzzy match.
- **Partly working**: If the live `GOOGLE_REFRESH_TOKEN` still lacks
  `youtube.readonly`, the tool now says the permission is missing. It needs a
  fresh token from `/oauth2/start` with the YouTube scope and the YouTube Data
  API enabled on the Google Cloud project. Live check after the v1.4.0 deploy.
- **Needs**: Re-consent and a fresh `GOOGLE_REFRESH_TOKEN`. Summarize a YouTube
  link still needs captions on the video.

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
- **Fixed**: Words like "temp", "temperature", "how hot", "how cold", and
  "weather" with no city answer for Minneapolis right away. They do not ask
  for a city. Only a named other place changes the city.
- **Needs**: free Open-Meteo API. No key.

### News

- **Working**: Up to 3 short headlines. The refresh tries Google News RSS
  first, then NPR (`https://feeds.npr.org/1001/rss.xml`), then BBC
  (`https://feeds.bbci.co.uk/news/rss.xml`). It uses the first feed that
  returns items. Fresh for 60 minutes in the cache. Three tries with a 1
  second gap; `news.ok` is false only when every try and every source fails,
  and the last good items stay cached.
- **Fixed (needs live check on Mike's PC)**: NPR and BBC backup feeds when
  Google News fails or returns no items. The tests mock the feeds (network is
  off in the container), so check the live `/warm` result on Render after the
  deploy.
- **Needs**: no key. Internet access.

### Music

- **Working**: "play music", "play z100 chicago", "iheart ..." looks up up to 3
  iHeartRadio stations and returns names or links.
- **Fixed**: "play one", "play 1", "play number 2", "the first one",
  "play that one", and "open link 1" pick from the last station list shown in
  that chat (Slack channel or phone call). They do not search again. The list
  is remembered per chat for 30 minutes. With no list, the bot asks for a
  station name and does not search.
- **Fixed**: "play music" and "play" with no station name use local Minneapolis
  stations only, not random stations from other states. A named station still
  searches as before. The list format is unchanged.
- **Needs**: free iHeart public catalog API. No key.

### Pictures

- **Working**: "picture of a red barn", "draw ...", "make me a logo",
  "make me a picture of ...", "make me a GIF of ...", "make an animation of ..."
  and similar requests are sent as project requests to the Freebuff agent
  through Mike's Slack DM. The bot itself does not make images.
- **Fixed**: Project routing works by meaning, not fixed phrases. Any clear
  ask to make or create a thing goes to the relay, in any wording: "i need a
  document made about cats", "can you put together a report on sleep", "whip
  me up a song about my cat", "write me a plan to get fit", "put together a
  letter to my landlord". The thing list covers picture, image, drawing, GIF,
  animation, video, film, song, music, jingle, document, report, letter,
  story, poem, poster, logo, slideshow, chart, table, checklist, and plan.
- **Fixed**: Plain questions stay with the AI ("what is a document?", "how do
  I make a song?", "tell me about cats"). Unclear wording gets one short
  YES or NO AI classifier call with a 1.2 second cap. A NO or a slow model
  keeps the message on the normal chat path.
- **Fixed**: Image attachments from Slack go with the project request. The
  relay message adds one line per image with the file name and Slack link, so
  the request has the picture and not only the words. Image-only messages are
  still not a project request.
- **Fixed**: Media asks with extra words that contain "it", "this", or
  "that" (for example "make me a picture of a beach but i want it to be a
  still ...") used to slip past the router to the AI. They now go to the
  project relay.
- **Fixed**: The AI instructions forbid made-up URLs and say the AI must not
  claim a picture, GIF, video, or file was made unless a tool made it. The
  old line that told the model to never refuse pictures was removed.
- **Needs**: Slack DM relay and the Freebuff agent. No extra key.

### Project requests via GitHub

- **Working**: Slack DM and voice "start a project ..." post `PROJECT REQUEST:`
  to Mike's CASE11 DM. The Freebuff agent picks it up and works in its own
  GitHub branch. The bot does not push code to GitHub for these requests.
- **Fixed**: Every Slack reply for a project request includes the words
  `PROJECT REQUEST:` and the request text, so the assistant watcher picks it
  up at once. The voice reply stays short ("I'll get that started").
- **Needs**: Slack bot token and the Freebuff agent connected to the chat.

### BigQuery logging

- **Working**: Every chat, call, voice, project request, system check, and
  briefing event is written to
  `slack-bot-518722.slack_bot_logs.bot_events`. Slack DM history also reads
  recent rows from the same table for follow-up context. Slack rows keep the
  question and the plain answer. Phone rows keep the caller words in `question`
  and only the reply in `answer`, so both sides are stored with no echo prefix.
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
  Only the answer is spoken, and Slack text stays answer-only.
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
6. The v1.7.0 PC bridge needs a live check on Mike's PC: sign in to TextNow
   and Messenger, start the bridge and free ngrok tunnel, set `BRIDGE_URL` and
   `BRIDGE_TOKEN` on the server, and send one test text and one Messenger
   message. The TextNow and Messenger page selectors may need a small update
   if either site changes its layout.
