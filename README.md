# Slack + Dialogflow ES bot

A small Node.js bot that listens for Slack messages and answers with a Google Dialogflow ES agent. If Dialogflow does not know the answer, it can ask Google Gemini for a short reply.

- Direct messages (`message.im`) get a reply in the DM.
- Channel mentions (`app_mention`) get a reply in the same thread.
- Slack replies are only the answer, with no `You said:` echo line. After the first turn they do not repeat a greeting or add a sign-off. Phone speech also holds only the answer.
- Before a Slack AI reply is posted, every http(s) URL in it, including Markdown image links, must fetch OK or come from a real tool result in that turn. If any link fails, the reply is replaced by one short honest line with no link. Real links from news feeds, radio, and song tools pass through.
- `POST /slack/events` checks the Slack signature and timestamp, returns the `challenge` for `url_verification`, and acknowledges other events before slow work starts.
- The message text goes to Dialogflow ES `detectIntent` first. The fulfillment text goes back to Slack through `chat.postMessage`.
- On Slack, project requests, system checks, and fast lanes run first. Then Gemini answers with `GEMINI_API_KEY` for plain chat and tool jobs. If Gemini fails or returns nothing, Groq `openai/gpt-oss-120b` answers plain chat as the backup. If both AI steps fail, strong Dialogflow set answers are the fallback. Phone calls keep Dialogflow intent first, then fast lanes, then the AI on a fallback intent inside the 4.5 second deadline.
- Gemini can call a small set of free built-in tools with function calling: web lookup with Google Search grounding, a web page reader (title, short summary, up to 10 numbered links, "open link N", "back", and iHeartRadio as the default page), iHeartRadio station links, a per-user to-do list in memory, and the current date and time in Chicago (America/Chicago). No new keys or paid APIs are needed.
- Voice clips: say `say that out loud` (or add `out loud` to a question) and the bot posts the reply as a playable audio file in the same Slack conversation. Speech tries Gemini TTS on the free tier first, then falls back to Google Translate's free spoken audio endpoint. No paid service is needed.
- Optional Google account tools for the owner: unread mail, mail search, mail read, a mail send that goes straight out in Mike's Slack DM (confirmed elsewhere), a confirmed mail move to Trash, today and upcoming calendar events, a confirmed calendar add, Drive file search, and Google Sheets read and append. These use an OAuth refresh token in `GOOGLE_REFRESH_TOKEN` and need no extra paid API.
- A starter agent is stored in `dialogflow-agent/` and packaged as `dialogflow-agent.zip` for import.

## Before you start

You need:

- Node.js 20 or newer.
- A Google Cloud project where you can create a Dialogflow ES agent and a service account.
- Permission to install an app in your Slack workspace.
- A public HTTPS address for local development. Use a tunnel such as Cloudflare Tunnel or ngrok; Slack cannot call `localhost`.

## What is in this repo

| Path | Purpose |
| --- | --- |
| `src/server.js` | Reads environment variables, builds the app, and starts the HTTP server. |
| `src/app.js` | Express app with `/healthz`, `/slack/events`, and the `/oauth2` connect routes. |
| `src/slack.js` | Slack signature check and `chat.postMessage` client. |
| `src/dialogflow.js` | Dialogflow ES `detectIntent` wrapper and fallback detection. |
| `src/gemini.js` | Optional Gemini REST client for fallback answers, function calling, and Google Search grounding. |
| `src/web.js` | Guarded web page reader: public http/https only, 15 second timeout, page size cap, title and summary, numbered links, and short page history in memory. |
| `src/radio.js` | iHeartRadio station lookup with iHeart's public catalog API, Slack link formatting, and the default iHeartRadio page. |
| `src/messaging.js` | Confirmation-based text, call, and Messenger actions: full Google Contacts send list, saved Messenger link per contact, idempotent PC bridge calls, and contact action cards. |
| `src/cards.js` | Slack contact action cards with the saved Google Contact photo, action, and result. |
| `src/drive-pictures.js` | Named Drive folder picture lookup: all images newest first, photo comparison, and real Slack image upload for singular and plural picture requests, with newest-picture fallback. |
| `src/web-pictures.js` | Web photo lookup for named people and things: Wikipedia/Commons first, then Openverse, with real image download and honest source caption. |
| `src/version.js` | Version and latest-update fast answer from `package.json` and the Render commit. |
| `src/photo-match.js` | Gemini vision compare of the saved contact photo with Drive pictures. |
| `src/pc.js` | Owner-only PC actions for Mike's Slack DM: open known folders, launch allowlisted apps, run simple commands, and return screenshots. Refuses other users, other channels, and the phone line. |
| `bridge/` | Small Windows PC bridge that sends through signed-in TextNow and Messenger pages, places TextNow calls, and runs allowlisted PC actions for Mike's Slack DM, with a free ngrok or cloudflared tunnel. See `bridge/README.md`. |
| `src/speech.js` | Short voice clips: Gemini TTS first with the existing Gemini key, then Google Translate's free spoken audio endpoint (MP3). |
| `src/voice.js` | Voice command parsing (`say that out loud`, `out loud` suffix) and posting the clip or a plain text fallback. |
| `src/google.js` | Google OAuth URL and token exchange helpers, plus the Google REST client for Gmail, Calendar, Drive, and Sheets. |
| `src/tools.js` | Tool declarations and runners: web lookup, web pages, iHeartRadio links, to-do list, Chicago time, and the Google account tools with the yes-before-action draft flow. |
| `src/bot.js` | Slack event filtering, session IDs, Dialogflow call, Gemini fallback, short thread memory, and Slack reply. |
| `src/reply-links.js` | Hard check for http(s) URLs in Slack AI replies: tool links pass; other links must fetch OK, or the reply becomes one honest line. |
| `dialogflow-agent/` | Editable Dialogflow ES agent files. |
| `dialogflow-agent.zip` | Import package made from `dialogflow-agent/`. |
| `test/` | Tests with a mocked Dialogflow reply and mocked Slack post. |
| `slack-app-manifest.yaml` | Optional Slack app manifest. |
| `Dockerfile` | Container image for deployment. |
| `.github/workflows/container-test.yml` | GitHub Actions: offline test container gate, then live link checks with the network on. |
| `scripts/live-check.mjs` | Safe live checks for Render health, phone webhook, Slack auth, Dialogflow agent, and Google token refresh. |

## 1. Create the Dialogflow agent

The agent is imported in the Dialogflow console. The import API needs Google Cloud admin credentials, so this repo does not call it. The runtime service account only needs the smaller "Dialogflow API Client" role.

### 1.1 Create the Google Cloud project and the agent

1. Open the [Google Cloud console](https://console.cloud.google.com/) and create or select a project.
2. Copy the **project ID**. It looks like `my-project-123456`. This ID identifies your Dialogflow ES agent. The project name and project number are not the same thing.
3. Enable billing if your Dialogflow edition needs it.
4. Enable the [Dialogflow API](https://console.cloud.google.com/flows/enableapi?apiid=dialogflow.googleapis.com) for the project.
5. Open the [Dialogflow ES console](https://dialogflow.cloud.google.com/) and select **Create Agent**.
6. Set:
   - **Agent name:** `Slack Starter Bot` (or any name you like)
   - **Default language:** English (`en`)
   - **Default time zone:** UTC
   - **Google project:** the existing project from step 1
7. Select **Create**.

### 1.2 Import the starter agent

1. In your agent, select the gear icon next to the agent name.
2. Open the **Export and Import** tab.
3. Select **Import from ZIP**.
4. Select `dialogflow-agent.zip` from this repo and import it. Wait for agent training to finish.

Use **Import from ZIP**. It adds the starter intents listed below and replaces intents with the same names. **Restore from ZIP** would overwrite everything in the agent.

The starter agent has these intents:

| Intent | Example input | Reply |
| --- | --- | --- |
| `Greeting` | `hello`, `hi`, `good morning` | "Hello! How can I help you today?" or "Hi there! What can I do for you?" |
| `Help` | `help`, `what can you do` | Explains what the bot can do |
| `HowAreYou` | `how are you`, `how's it going` | "I'm doing well, thanks for asking. How can I help you?" |
| `Thanks` | `thanks`, `thank you` | "You're welcome!" |
| `Goodbye` | `bye`, `goodbye`, `see you later` | "Goodbye! Talk to you later." |
| `WhoAreYou` | `who are you`, `what is your name` | Short description of the bot |
| `Default Welcome Intent` | `WELCOME` event | Short introduction |
| `Default Fallback Intent` | Anything not matched | "I'm not sure how to help with that yet. Try saying hello or ask for help." |

Do not add intents for mail, calendar, Drive, Sheets, the to-do list, the Chicago time, or web lookup. Those messages must reach the `Default Fallback Intent` so the bot can call the Gemini tools. A matching intent reply skips those tools. Pending email and calendar drafts are checked before Dialogflow, so `yes` and `no` replies still work. Web page requests (`open example.com`, `open link 3`, `back`) also need the fallback path.

The agent name is not part of a Dialogflow export. The name you entered in the console stays the same after import.

To change the agent files later, edit `dialogflow-agent/`, then rebuild the ZIP from the folder contents:

```bash
cd dialogflow-agent
zip -r ../dialogflow-agent.zip . -x '.*'
cd ..
```

The ZIP must have `agent.json` at its root, not inside an extra folder.

### 1.3 Create the service account key

1. In the Google Cloud console, open **IAM & Admin** > [Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts).
2. Select your project, then select **Create service account**.
3. Enter a name such as `slack-dialogflow-bot`, then select **Create and continue**.
4. Grant the role **Dialogflow API Client** (`roles/dialogflow.client`).
5. Select **Continue**, then **Done**.
6. Open the new service account, go to the **Keys** tab, and select **Add key** > **Create new key** > **JSON** > **Create**.
7. Save the downloaded JSON file as `secrets/dialogflow-service-account.json` in this repo.

The Bot User OAuth Token from Slack is the only credential sent to Slack. The Google key file stays on the server and is never sent to Slack.

## 2. Create the Slack app

### 2.1 Create the app

1. Open [Your Apps](https://api.slack.com/apps) and select **Create New App**.
2. Select **From scratch**.
3. Enter an app name such as `Dialogflow Starter Bot`, choose your workspace, and select **Create App**.

### 2.2 Add bot scopes

1. In the app settings, open **OAuth & Permissions**.
2. Scroll to **Scopes** > **Bot Token Scopes**.
3. Add exactly these five scopes:
   - `app_mentions:read` — lets the bot see channel mentions of itself.
   - `chat:write` — lets the bot post replies.
   - `files:read` — lets the bot find named pictures already posted in your Slack DM.
   - `files:write` — lets the bot upload voice clips as audio files.
   - `im:history` — lets the bot see direct messages sent to it.

Do not add a User Token scope. You do not need Socket Mode or an app-level token.

### 2.3 Copy the signing secret and bot token

1. Open **Basic Information** > **App Credentials** and copy **Signing Secret**. This goes in `SLACK_SIGNING_SECRET`.
2. Open **OAuth & Permissions**, select **Install to Workspace** (or **Install App**), and approve the request.
3. Copy **Bot User OAuth Token**. It starts with `xoxb-`. This goes in `SLACK_BOT_TOKEN`.

If you change scopes later, reinstall the app and copy the token again. Voice clips need the `files:write` scope. Named chat pictures need the `files:read` scope. If the bot was installed before a scope was added, add it, reinstall the app, copy the new Bot User OAuth Token into `SLACK_BOT_TOKEN` on Render, and redeploy.

The slash command `/invite @Dialogflow Bot` adds the bot to a channel. Mentions only reach the bot in channels that contain the bot.

### 2.4 Optional: create the app from a manifest

After you have a public HTTPS address from step 4, you can use `slack-app-manifest.yaml` instead of the manual steps above:

1. Replace `https://YOUR_PUBLIC_HOST/slack/events` in the manifest with your real URL.
2. Open [Your Apps](https://api.slack.com/apps), select **Create New App** > **From an app manifest**, and choose your workspace.
3. Paste the YAML, select **Next**, then **Create**.
4. Install the app to the workspace and copy the signing secret and bot token as above.

The manifest contains the same scopes and bot events as the manual setup.

## 3. Configure the environment and run locally

### 3.1 Create the environment file

```bash
cp .env.example .env
mkdir -p secrets
# Put the Google service account JSON at:
# secrets/dialogflow-service-account.json
```

Edit `.env` and set these values:

| Variable | Required | Value |
| --- | --- | --- |
| `PORT` | No | Local port. Default is `3000`. |
| `SLACK_SIGNING_SECRET` | Yes | Signing Secret from Slack **Basic Information**. |
| `SLACK_BOT_TOKEN` | Yes | Bot User OAuth Token (`xoxb-...`) from Slack **OAuth & Permissions**. |
| `DIALOGFLOW_PROJECT_ID` | Yes | Google Cloud project ID that holds the Dialogflow ES agent. |
| `DIALOGFLOW_LANGUAGE_CODE` | No | Agent language. Default is `en`. It must match the agent language. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Yes for local use | Path to the JSON key, normally `./secrets/dialogflow-service-account.json`. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Alternative to the line above | The whole JSON key as one line in an environment variable. It takes precedence when set. Use this on hosts that do not accept secret files. |
| `GEMINI_API_KEY` | No | Free Google AI Studio API key for Gemini answers. Leave empty to use Dialogflow only. |
| `GEMINI_MODEL` | No | Gemini model name. Default is `gemini-4-hydrogen`. |
| `GEMINI_TTS_MODEL` | No | Gemini text-to-speech model for voice clips. Default is `gemini-3.8-flash-lite-tts`. If it is not available to the key, the bot uses Google Translate's free spoken audio endpoint. |
| `GOOGLE_CLIENT_ID` | No | OAuth client ID for the optional Google account tools. Leave empty to keep those tools off. |
| `GOOGLE_CLIENT_SECRET` | No | OAuth client secret for the optional Google account tools. |
| `GOOGLE_REFRESH_TOKEN` | No | Refresh token from `/oauth2/callback` for one Google account. Stored only in the server environment. |
| `GOOGLE_REDIRECT_URI` | No | Callback URL for the OAuth client. Default is `https://slack-bot-luu5.onrender.com/oauth2/callback`. |

`.env` and `secrets/` are in `.gitignore`. Keep them out of Git, chat, screenshots, and logs.

### 3.2 Optional: add a Gemini smart fallback

Dialogflow still answers first. Gemini is used only when Dialogflow returns the `Default Fallback Intent` or a low-confidence match.

1. Open [Google AI Studio API keys](https://aistudio.google.com/apikey) and create a free API key. Do not link a billing account if you want to stay on the free tier.
2. Add the key to `.env` as `GEMINI_API_KEY`. Do not commit `.env`.
3. Optionally set `GEMINI_MODEL` to another model your key can use. The default is `gemini-4-hydrogen`.
4. Restart the server.

If `GEMINI_API_KEY` is empty, the bot starts normally and uses the Dialogflow fallback reply, exactly as before. If the Gemini call fails, the bot also posts the Dialogflow fallback reply. The free tier has rate limits, and Google may use free-tier prompts to improve its products. Do not send sensitive data on the free tier.

Gemini replies use an output budget of 1200 tokens. For `gemini-4-hydrogen` the thinking level is set to `low`, so thinking tokens do not use up the reply. An empty reply is retried once with a short prompt before the bot moves to the next step. Each AI call has a 12 second total deadline (phone keeps its 4.5 second deadline), and one Slack message has a hard 14.5 second cap. If the user says `try harder`, `try again`, `yes try harder`, `no that was wrong`, or a similar line, the bot reruns the earlier real question right away with the next model, tool, or provider instead of reusing an empty answer. Groq HTTP 400/422 bodies are logged, and Groq retries without the failing optional field or uses the next free model.

The same key turns on the built-in tools. No extra key is needed:

- **Web lookup:** the model calls Gemini again with the Google Search grounding tool, then answers with short plain text and source names. It does not show long URLs.
- **To-do list:** each Slack user has a short list. The user can add a task, list tasks, or mark a task done. The list is kept in memory only and resets when the bot restarts. The reply adds one short note about this when a task is added or listed.
- **Web pages:** opens a web page and replies with the title, a short summary, and up to 10 numbered links (text and address). Say `open link 3` to follow a link and `back` to return. When the user says `open a website` with no address, it opens `https://www.iheart.com`. The bot keeps the last 10 pages for each Slack user and conversation in memory only, and the list resets when the bot restarts. The fetcher allows only public http and https addresses. It refuses localhost, private networks, and cloud metadata addresses. It uses a 15 second timeout and reads at most 300 KB of each page. It sends a normal browser user agent.
- **iHeartRadio links (`iheart_station`):** looks up a station by name, call sign, or city with iHeart's public catalog API, then replies with up to 5 matches as tappable Slack links (`<https://www.iheart.com/live/...|Station name>`) plus one line with city, frequency, and call sign. It never sends a bare URL and never makes up a station address. Every link comes from iHeart's own station page or its `/live/<id>/` address. If nothing matches, it asks for a city or call sign.
- **Date and time:** shows the current date and time in America/Chicago.

**Voice clips:** say `say that out loud`, `read that out loud`, or `send a voice clip` to read the last bot reply in this DM or thread. You can also add `out loud` to a question (`what time is it out loud`), or say `say hello out loud` or `read this out loud: good morning`. The bot makes the speech and uploads it with Slack's file flow (`files.getUploadURLExternal`, upload bytes, `files.completeUploadExternal`) into the same DM or thread. Spoken text is capped at about 600 characters. Speech tries the Gemini TTS model first with the existing `GEMINI_API_KEY`. If that model is not available to the key, it falls back to Google Translate's free spoken audio endpoint, which needs no key and returns MP3. Gemini TTS returns WAV on the free tier; Slack plays both WAV and MP3 in the message. If speech or the upload fails, the bot posts a plain text line and the words instead.

Dialogflow intents still answer first. Intent replies are stored in Dialogflow and are not changed by the code. Re-import `dialogflow-agent.zip` in the Dialogflow console after the agent files in this repo change. When asked in plain words, the model describes these tools.

### 3.3 Optional: connect your Google account

This is a personal bot for one owner. One OAuth refresh token in an environment variable is enough. The tools are free and use the Google APIs directly.

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an OAuth client of type **Web application**.
2. Add `https://slack-bot-luu5.onrender.com/oauth2/callback` as an **Authorized redirect URI**. If you use a different host, set `GOOGLE_REDIRECT_URI` and add that URL instead.
3. Enable the Gmail API, Google Calendar API, Google Drive API, and Google Sheets API for the project.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the server environment, then redeploy.
5. Open `https://slack-bot-luu5.onrender.com/oauth2/start` in a browser. Approve the scopes for the owner account.
6. The callback page shows the refresh token in a big monospace line. Copy it into `GOOGLE_REFRESH_TOKEN` in Render. The server log also prints `GOOGLE_REFRESH_TOKEN=...` when the callback runs.
7. Save and redeploy. Open `https://slack-bot-luu5.onrender.com/oauth2/status` to check. It shows if the refresh token is set and if a token refresh works.

If the bot adds a new Google permission later, open `/oauth2/start` again, copy the new refresh token into `GOOGLE_REFRESH_TOKEN`, and redeploy.

If `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, or `GOOGLE_REFRESH_TOKEN` is missing, the bot still starts. Every Google tool then replies with one short line that asks the owner to open `https://slack-bot-luu5.onrender.com/oauth2/start` once. Web lookup, the web page tool, the to-do list, and the time tool still work.

The Google tools are:

- **`mail_unread`**: unread count and the latest 5 messages with sender, subject, and one-line summary.
- **`mail_search`**: Gmail search words or a Gmail query. It pages through all matches, skips Trash, and shows the real count with a short list (first 10) when the list is long.
- **`mail_read`**: read one message by its list number or message id. It shows sender, subject, date, and up to about 1500 characters of plain text.
- **`mail_send`**: in Mike's Slack DM it sends the email at once and returns the sent result with no yes step. In other chats or on the phone it drafts a plain-text email and shows to, subject, body, and "say yes to send". It sends only when the next message in the same DM or thread is a clear yes (for example yes, yep, send it, do it, ok). A no, or a new subject, drops the draft.
- **`mail_delete`**: drafts moving one email to Trash and shows the sender, subject, and date with "say yes to move it to Trash". It moves the email only after a clear yes in the same DM or thread. A no, or a new subject, drops the draft. If several emails match, it lists them and asks which one. For `delete all emails from Cash App`, it pages through all matches, skips Trash, shows the real number with a short list, and waits for a yes. Then it moves the emails in batches of 25, checks each Gmail response for the TRASH label, and reports the exact moved and failed counts. It never says an email was moved unless Gmail confirmed it. Emails stay in Trash and can be restored.
- **`cal_today`** and **`cal_upcoming`**: events for today and the next 7 days with title and Chicago time.
- **`cal_add`**: drafts an event in Chicago time and shows "say yes to add". It adds only after a clear yes in the same DM or thread.
- **`drive_search`**: finds Drive files by name or words, up to 5, with name, type, modified date, and id.
- **`sheet_read`** and **`sheet_append`**: read the first rows of a Google Sheet or add one row. The bot asks which spreadsheet the first time, then remembers it in memory for that user until a restart.

The draft flow uses an in-memory pending action per DM or thread. It expires after 10 minutes and is lost on restart.

### 3.4 Install, test, and start

```bash
npm install
npm test
npm start
```

The server prints:

```text
Slack-Dialogflow bot listening on http://0.0.0.0:3000
Slack Events URL: https://<your-public-host>/slack/events
```

Check that it is alive:

```bash
curl http://localhost:3000/healthz
# {"status":"ok"}
```

For auto-restart during development, use `npm run dev` instead of `npm start`.

## 4. Give the bot a public HTTPS address

Keep the server running. In a second terminal, start a tunnel to port 3000.

With Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

With ngrok:

```bash
ngrok http 3000
```

Copy the `https://...` address from the tunnel output. Your Slack Events URL is:

```text
https://<your-tunnel-host>/slack/events
```

A quick tunnel gives you a new address each time it starts. Update the Slack Request URL after a restart, or use a named tunnel or a deployed service for a stable URL.

## 5. Set the Slack Event Subscription URL

You need the server and tunnel running for this step. Slack checks the URL as soon as you save it.

1. Open your Slack app settings and select **Event Subscriptions**.
2. Turn **Enable Events** on.
3. In **Request URL**, enter `https://<your-public-host>/slack/events` and wait for **Verified** to appear.
   - Slack sends a signed `url_verification` POST with a `challenge` value.
   - The server checks the signature and returns the challenge as plain text.
4. Under **Subscribe to bot events**, select **Add Bot User Event** and add:
   - `app_mention`
   - `message.im`
5. Select **Save Changes**.
6. If Slack asks you to reinstall the app, select **Reinstall**.

The server answers Slack within the 3-second limit. It sends the 200 response first, then calls Dialogflow and posts the reply.

## 6. Test it in Slack

1. Open a direct message with your bot and send `hello`, `help`, then `something random`.
2. Invite the bot to a channel with `/invite @Dialogflow Bot`.
3. Mention the bot in the channel: `@Dialogflow Bot help`.

Expected results:

- `hello` gets a greeting reply from the `Greeting` intent.
- `help` gets the help reply from the `Help` intent.
- `thanks`, `how are you`, `who are you`, and `bye` get fixed replies from their intents.
- `something random` gets a Gemini reply when `GEMINI_API_KEY` is set. Without the key, it gets the fallback reply from the `Default Fallback Intent`.
- `add milk to my list`, `show my list`, and `mark milk done` use the to-do tools and show a short note that the list is in memory.
- `what's the news on ...` or `what time is it` uses web lookup or the Chicago time tool.
- `open example.com` or `go to news.ycombinator.com` shows the page title, a short summary, and a numbered link list. `open link 2` opens that link. `back` returns to the page before it. `open a website` with no address opens the iHeartRadio home page.
- `play z100 chicago` or `iheart z100` shows tappable iHeartRadio station links with city and frequency. If nothing matches, ask with a station name and a city or call sign.
- After any reply, `say that out loud` posts the reply as a playable audio clip in the same DM or thread. `what time is it out loud` answers with a voice clip. `say hello out loud` reads those words.
- With Google connected: `any unread mail`, `search mail for receipt`, `what's on my calendar today`, `read my sheet named Tracker`, and `add a row to Tracker: milk, 2`.
- `email bob@example.com about lunch tomorrow at noon` shows a draft. Reply `yes` to send it. `add dentist to my calendar tomorrow at 2pm` shows a draft. Reply `yes` to add it.
- `delete the last email from alice` shows the sender and subject. Reply `yes` to move it to Trash. Reply `no` to keep it.
- `delete all emails from cash app` searches every matching email (not just 5), skips Trash, shows the real count, and waits for `yes`. After `yes`, it moves them in batches and says how many moved and how many failed.
- A follow-up in the same DM or thread can use the last few messages as context.
- A DM reply appears in the DM. A channel mention gets a reply in a thread.

If you do not see a reply, check the server terminal for errors and see the troubleshooting table below.

## 7. Deploy

The app works on any host that runs Node.js 20+ or a container and gives it a public HTTPS URL.

### Docker

```bash
docker build -t slack-dialogflow-bot .
docker run --rm -p 3000:3000 --env-file .env \
  -v "$PWD/secrets:/app/secrets:ro" \
  slack-dialogflow-bot
```

- The container listens on `0.0.0.0:$PORT`.
- The health check path is `/healthz`.
- Put the container behind an HTTPS reverse proxy or a platform that provides HTTPS.
- If your host cannot mount the JSON key file, set `GOOGLE_SERVICE_ACCOUNT_JSON` as a secret environment variable and remove the `-v` mount.
- For Gemini answers, add `GEMINI_API_KEY` as a secret environment variable. Optionally add `GEMINI_MODEL`.
- On Render, add these variables on the service **Environment** page. Render redeploys the service when you push to the connected branch on GitHub.
- Update the Slack Request URL to `https://<your-domain>/slack/events`.

The event deduplication store and the short thread memory are in memory. Run one instance, or move them to a shared store before you scale to many instances.
- Voice clips add no system packages and no new npm dependencies. Speech uses REST calls only, so the 512 MB free Render image stays small. The audio file is uploaded to Slack and not kept on the server.

The web page tool uses plain HTTP fetch only. Headless Chromium (Playwright) is not included: the browser needs about 720 MB of files and many extra system libraries, which does not fit the free Render plan (about 512 MB). Clicking buttons and typing into forms are not supported.

## Tests

```bash
npm test
```

### Run the tests in a test container

`Dockerfile.test` builds the app from a clean `node:24-alpine` image, installs the
packages, and runs the server tests and the Windows widget tests with no
secrets and no outside network.

With Docker:

```bash
docker build -f Dockerfile.test -t case11-test .
docker run --rm --network none case11-test
```

With Docker Compose:

```bash
docker compose -f docker-compose.test.yml run --rm test
```

### Live test container workflow (GitHub Actions, v1.9.0)

`.github/workflows/container-test.yml` runs on every push to any branch and on
every pull request. It has two jobs:

1. **Offline gate:** `docker build -f Dockerfile.test -t case11-test .` then
   `docker run --rm --network none case11-test`. The server, PC bridge, and
   voice widget suites must pass with the network off.
2. **Live checks:** runs only after the offline gate passes, with the network
   on. It checks the Render health endpoint, the phone webhook with the
   harmless sentence "what time is it", Slack `auth.test`, the Dialogflow
   agent, and Google token refresh. It reports each link as PASS or FAIL in
   the job summary. It never sends a real message, a real call, or a real
   order. A failed offline gate or a failed live link fails the workflow run.

A green run of this workflow is what allows a push to Render to go live,
per Mike's rule. Do not let a new push go live before this workflow is green.

Mike adds these secrets in GitHub: open the repository, select **Settings**,
then **Secrets and variables**, then **Actions**, then **New repository
secret** for each one:

| Secret | Used for |
| --- | --- |
| `SLACK_BOT_TOKEN` | Slack `auth.test` |
| `RENDER_URL` | Render base URL, for example `https://slack-bot-luu5.onrender.com` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Dialogflow agent read check |
| `DIALOGFLOW_PROJECT_ID` | Dialogflow agent read check |
| `DIALOGFLOW_WEBHOOK_TOKEN` | Phone webhook check |
| `GOOGLE_CLIENT_ID` | Google token refresh check |
| `GOOGLE_CLIENT_SECRET` | Google token refresh check |
| `GOOGLE_REFRESH_TOKEN` | Google token refresh check |

Read secrets from GitHub Actions secrets only. Never type a secret into a
file, a command, or chat. After the secrets are saved, one push to any branch
starts the workflow. Open the repository **Actions** tab and select
**Container test and live links** to see the result.

With rootless Podman (the setup used in the sandbox without Docker):

```bash
podman build --isolation=chroot -t case11-test -f Dockerfile.test .
podman run --rm --network none --cgroups=disabled --user 0 --group-add keep-groups case11-test
```

The last direct Node test run (Slack fast-answer order, cache-first weather/news/sports, plain-chat 4.5 second budget, YouTube typo lookup, calendar quick reads, arithmetic, Drive folder listing and filters, plus the earlier regression checks) was: 373 server tests pass, 0 fail; 5 widget tests pass, 0 fail.

> [!WARNING]
> **⚠️ Needs testing on your PC — these checks cannot run in the test container:**
> - Run the Docker test container on your PC (`docker compose -f docker-compose.test.yml run --rm test`). Docker is not available in the cloud sandbox, so the server and widget tests above ran directly with Node, not in the container. Confirm the same counts in the container.
> - Real Gmail search and delete-all with Cash App mail: search count across all pages, Trash skipped, `yes` moves every match in batches, and the reply matches what Gmail confirms. The tests use a mocked Gmail API and no real mailbox or credentials.
> - Live phone webhook after the change: call the phone or run `tools/phone-sim.mjs` against the deployed server and check the search count and the yes/no delete reply. The container only covers the mocked phone webhook tests.
> - Live Slack fast answers and plain chat: write "what's the weather in Minneapolis?", "minnesota sports", "what is 12 times 7?", and "what is the capital of France?". The first three must answer under 1 second from cache or the fast path; the capital question must answer well under 5 seconds through the AI path. Tests use mocked cache, AI, and Slack.
- Live Drive folder listing: ask "what is inside my Hailey folder", then "show me the first 5 in that folder", then "find a picture of Hailey in my Drive". The bot must list names, types, and links, then filter, and never delete or move files. The container uses a mocked Drive API and no real credentials.
- Live Slack plain reply: write a DM such as "helo" and confirm the reply has no `You said:` line and no repeated greeting or sign-off. Confirm the BigQuery row stores the question and the answer separately. Tests use a mocked Slack post and mocked logger.
> - Live link check: ask in Slack for "a picture of Jeff Andrews in Minnesota" and for a staff profile. The reply must not show a guessed or dead URL. It must say plainly when it has no real source. Check that a real news, radio, or song tool link still shows. The container tests use mocked fetches and a mocked AI.
> - Live phone spoken text: call +1 816-281-7974 and confirm the bot speaks only the answer. It must not say "You said". The container tests check the webhook text only, not real phone audio or the 4.5 second limit.
> - Live Slack radio pick: write "Play 106.7", then "Play one" and "play 2". The second reply must pick from that same list with no new search. Then write "play music" and check that the stations are local to Minneapolis. Tests use a mocked iHeart API.
> - Live weather with no city: write "yes i need to know the curretn temp" in Slack and on the phone. It must answer for Minneapolis with no city question. Tests use a mocked weather API.
> - Live PROJECT REQUEST reply: send "start a project test" in Slack and confirm the reply starts with "PROJECT REQUEST:". Tests use a mocked Slack post.
> - Live meaning routing and classifier: send "i need a document made about cats" and "can you put together a report on sleep" in Slack. Both must go to the relay with `PROJECT REQUEST:`. Send "what is a document?" and check that the AI answers. Send one unclear ask such as "i need something for my wall" and check the time to reply (the classifier cap is 1.2 seconds). Tests use a mocked classifier and mocked AI.
> - Live news refresh fallback: when Google News RSS returns HTTP 429, `/warm` must fall back to NPR and then BBC. The container has no network, so the tests use mocked feeds. Check the live `/warm` result on Render after the deploy.
> - Start `CASE11-Voice-Widget-v1.2.0.exe` on real Windows with a double-click and with **Run as administrator**. The container only runs the Wine smoke test, not a real Windows desktop.
> - SmartScreen, Windows Defender, or an "unblock" prompt on the downloaded exe (a real Windows security check).
> - The `case11voice://talk` link from the Slack **Talk live** button opens the widget directly in Edge or Chrome with no "Get an app" prompt. The container only checks the registry command written by the app.
> - The widget window appears, the handoff browser tab closes by itself, and the microphone starts listening on real Windows audio devices.
> - Spoken audio playback, speaker and microphone permission prompts, and the on-screen version `v1.2.0` on the real widget window.
> - Live Slack DM voice logging and BigQuery rows on Render with real credentials (the container uses mocks and no network).
> - Live `/voice/answer`, Dialogflow, phone webhook, and Slack replies on Render.

The tests start the real Express app on a local port and use a mocked Dialogflow response, a mocked AI model, and a mocked Slack post. They check:

- A signed `url_verification` request returns the challenge as plain text.
- A signed DM event calls Dialogflow with the message text and posts the answer to the DM channel.
- Slack reply text and the Slack logged answer hold only the answer. The phone webhook logs the echo as text but returns and speaks only the answer, with no echo on empty input or fast no-input turns.
- A Slack AI reply with a made-up URL (bare or Markdown image) is not sent as-is. It becomes one short honest line with no URL. A real URL that fetches OK passes unchanged. A URL from a real tool result passes without a fetch.
- A signed channel mention removes the bot mention and posts the reply in a thread.
- Invalid signatures and stale timestamps get `401`.
- Bot messages are ignored, and the same Slack event ID is answered only once.
- A Dialogflow failure gets a short error reply in Slack.
- Slack asks Dialogflow first, then uses model-free fast paths (time/date, cached weather/news/sports, YouTube latest, quick calendar, arithmetic), then Gemini for plain chat and tool jobs. A Gemini failure or empty reply moves to the Groq backup for plain chat. Tool actions skip Dialogflow set answers and do not use Groq.
- A phone fallback intent calls Gemini first with the phone timeout, then Groq as the backup, inside the 4.5 second deadline. A missing key keeps the Dialogflow-only behavior.
- Recent messages in the same DM or thread are sent to the AI as history.
- The Dialogflow service builds the correct `detectIntent` request, reads text replies, and marks fallback or low-confidence matches.
- The Gemini service sends the correct REST request with the key in the `x-goog-api-key` header and rejects errors.
- The Gemini service runs a function-call loop, sends tool results back, adds the memory note, and gives a plain answer when a tool fails.
- Grounded web lookup sends `google_search`, removes URLs, and names sources in words.
- The web page tool blocks localhost, private, loopback, and cloud metadata addresses, checks redirect targets, sends a browser user agent, caps the page size, and reports load failures plainly. It lists clean links, opens a numbered link, and goes back through up to 10 pages per conversation.
- Voice clips: the Gemini TTS request carries the key only in the `x-goog-api-key` header; when Gemini TTS is unavailable, the bot builds chunked Google Translate TTS requests (no key) and returns MP3. Speech text is capped at about 600 characters. The bot uploads the file with Slack's three-step flow, shares it in the same channel or thread, and never sends the bytes to any host outside `*.slack.com`.
- iHeartRadio: station searches use iHeart's public catalog API with the station name, call sign, or city. Replies use Slack links with a station name, never bare URLs. Station page links come from iHeart's own redirect or its `/live/<id>/` address. A query with no matches gets a plain ask for a city or call sign.
- The to-do store adds, lists, and completes tasks per Slack user, and the time tool shows Chicago time.
- The OAuth start URL is correct, the callback exchanges the code and shows the refresh token, and the status route checks the token.
- The Google client caches the access token, refreshes near expiry, and gives a plain setup line without credentials.
- Each Google tool sends the correct REST request shape, and a Google API error becomes a plain answer.
- News refresh tries Google News RSS first, then NPR, then BBC, and uses the first feed that returns items. `news.ok` is false only when every try and every source fails, and the last good items stay cached. `searchWeb` keeps DuckDuckGo as its second provider.
- Picture, image, GIF, animation, and drawing asks (for example "make me a picture of a beach but i want it to be a still ...", "make me a GIF of a cat", "make an animation of a rocket", "draw me a dragon") go to the project relay and never reach the AI. The router still keeps small chat asks like "make a list of gifs" and "make a joke about pictures" on the AI path.
- The AI instructions forbid any URL that did not come from a tool, forbid claiming a picture, GIF, video, or file was made unless a tool made it, and limit news answers to the cached or fetched feed items with no extra names, street addresses, phone numbers, victim details, or quotes.
- In Mike's Slack DM, picture sends, text sends, Messenger sends, email sends, and email replies go straight out with no yes step. So do PC actions from Mike's own Slack DM (`UCPJ17CKW` in `D0B2JMUH43B`): open folders, launch allowlisted apps, run simple allowlisted commands, and take screenshots that upload into the DM. Only that DM can trigger PC actions; other users, other channels, and the phone line are refused. Other users, other channels, calls, the phone path, `mail_delete`, and `cal_add` keep the yes step. `mail_delete` asks which one when several emails match. Gmail search pages through every match, adds `-in:trash` to the query, shows the real count with the first 10 results, and delete-all moves in batches and counts only moves that Gmail confirms with the TRASH label. The phone webhook sends `yes` to the pending draft for the same call.
- Voice clips: the Gemini TTS request body, headers, and 600-character text cap are checked without network calls. When Gemini TTS fails or no key is set, the test checks the chunked Google Translate TTS requests and the MP3 result. Voice commands (`say that out loud`, `out loud` suffix, `say hello out loud`) upload the clip in the same channel or thread, ask for a reply first when there is none, and fall back to plain text when speech or upload fails. The Slack upload test checks the three-step flow and rejects a non-Slack upload URL.
- iHeartRadio: query cleanup, Slack link format (no bare URLs), search/detail/canonical-link lookup with a mocked iHeart API, no-match and error replies, and the default iHeartRadio page when `web_open` gets no address.

No real Slack or Google credentials are used by the tests. A live end-to-end run needs the credentials and the imported agent described above.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Missing required environment variable ...` on startup | Copy `.env.example` to `.env` and fill in all required values. |
| `GOOGLE_APPLICATION_CREDENTIALS points to a file that does not exist` | Put the service account JSON at the exact path in `.env`, or use `GOOGLE_SERVICE_ACCOUNT_JSON`. |
| Slack shows the Request URL is not verified | Make sure the server and tunnel are running, the URL ends in `/slack/events`, and `SLACK_SIGNING_SECRET` is the Signing Secret for this Slack app. Check the server log. |
| Slack API error `invalid_auth` or `not_authed` | `SLACK_BOT_TOKEN` is wrong or incomplete. Copy the Bot User OAuth Token again. |
| Slack API error `missing_scope` | Add all bot scopes, including `files:read` for named chat pictures, reinstall the app, copy the new bot token into `.env`, and restart the server. |
| Dialogflow error `PERMISSION_DENIED` | The service account needs **Dialogflow API Client** on the same project as the agent. Check `DIALOGFLOW_PROJECT_ID`. |
| Dialogflow error `NOT_FOUND` or no agent | Confirm the project ID belongs to the project that contains the imported Dialogflow ES agent. |
| Dialogflow language error | Set `DIALOGFLOW_LANGUAGE_CODE` to the agent default language (`en` for the starter agent). |
| No reply to a channel mention | Invite the bot to the channel with `/invite @Dialogflow Bot`. Subscribe to the `app_mention` bot event. |
| No reply to a DM | Subscribe to the `message.im` bot event and confirm the `im:history` scope. |
| Reply works after a direct test but not from Slack | The tunnel may have changed its URL. Update the Slack Request URL. |
| Duplicate replies | Make sure only one server instance is running against the same Slack app, or use shared event deduplication. |
| `GEMINI_API_KEY is not set` warning in the log | This is expected without the optional key. The bot uses Dialogflow only. Add `GEMINI_API_KEY` to turn on Gemini fallback. |
| A Gemini fallback question gets the Dialogflow fallback text | Check the server log for a `Gemini request failed` message. Confirm `GEMINI_API_KEY` is valid and `GEMINI_MODEL` is a model your key can use. The bot keeps working with Dialogflow. |
| Gemini replies time out | The call has a 15-second limit. Use a faster model, for example set `GEMINI_MODEL=gemini-3.5-flash-lite`. |
| A tool does not work or says it failed | Check the server log for a `Tool ... failed` or `Gemini search` message. The bot still gives a short plain reply or the Dialogflow fallback. |
| To-do tasks are gone after a deploy or restart | The to-do list is kept in memory only. This is expected. Web lookup and time keep working. |
| A web page does not open | The bot opens only public http and https pages. It refuses localhost, private networks, and cloud metadata addresses. Some sites block bots or need a login. |
| A voice clip says `I cannot make a voice clip right now` | Speech failed in both Gemini TTS and Google Translate TTS. Check the Render log for `Gemini TTS` and `Text to speech failed` lines. The bot still posts the words as text. |
| A voice clip says `I could not post it in Slack` | The Slack app needs the `files:write` scope. Add it in OAuth & Permissions, reinstall the app, copy the new bot token into `SLACK_BOT_TOKEN`, and redeploy. |
| `play z100 chicago` finds no station | Try a call sign or a shorter station name with a city, for example `play kiss fm chicago` or `iheart WHTZ`. |
| Page history is gone after a deploy | The last 10 pages per conversation are kept in memory only. This is expected. |
| A button or form on a web page does nothing | The bot uses a plain HTTP fetch. It cannot click buttons or fill forms. |
| A Google tool says Google is not connected | Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN`, then redeploy. Open `https://slack-bot-luu5.onrender.com/oauth2/start` once to get the refresh token. |
| A Gmail delete says permission denied after the update | The new Gmail permission needs a fresh sign-in. Open `/oauth2/start` again, copy the new refresh token into `GOOGLE_REFRESH_TOKEN`, and redeploy. |
| `/oauth2/start` shows `GOOGLE_CLIENT_ID is not set` | Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on the Render Environment page and redeploy. |
| The callback shows `redirect_uri_mismatch` or `Google did not return a refresh token` | The redirect URI must match the OAuth client exactly. Remove the old app access at myaccount.google.com/permissions and open `/oauth2/start` again. |
| `/oauth2/status` says `Token refresh: failed` | The refresh token is wrong or revoked. Open `/oauth2/start` once, copy the new `GOOGLE_REFRESH_TOKEN`, and redeploy. |
| A Google tool says HTTP 403 | Enable the Gmail, Calendar, Drive, and Sheets APIs for the Google Cloud project, or approve all scopes again at `/oauth2/start`. |

## Security notes

- Every `/slack/events` request must have a valid Slack signature and a timestamp within five minutes.
- The signature is checked against the raw request body before JSON parsing.
- Messages from bots and messages with a subtype are ignored to prevent reply loops.
- Slack event IDs are deduplicated in memory.
- Error replies to Slack do not include internal error details. Details go to the server log only.
- Keep `.env` and `secrets/` private. Use the smallest Google role, **Dialogflow API Client**, for the runtime service account.
- The Gemini API key is sent only in the `x-goog-api-key` header to `generativelanguage.googleapis.com`. It is not put in URLs, Slack messages, or logs.
- Tool results and the to-do list stay in the server process. The to-do list is keyed by Slack user ID and is not shared across users. It is lost on restart.
- The Google refresh token is stored only in the server environment and sent only to `oauth2.googleapis.com`. Slack replies never include tokens, client secrets, or long URLs. The `/oauth2/start`, `/oauth2/callback`, and `/oauth2/status` routes are for the owner; keep the callback URL private.
- Pending email and calendar drafts are keyed by DM or channel thread, expire after 10 minutes, and run only after a clear yes.
- Voice clips: spoken text is short (about 600 characters) and links are dropped before speech. The Slack upload uses the bot token and only sends file bytes to the `*.slack.com` upload URL that Slack returns. The bot posts the clip only in the same DM or thread. The Google Translate fallback is free and needs no key.
- iHeartRadio links: every station address comes from iHeart's own API or redirect. Replies show `<url|Station name>` links, never a bare URL. Station names are cleaned of `<`, `>`, and `|` before they go into a Slack link.
- The web page reader loads only public http and https URLs. It refuses localhost, private and loopback addresses, link-local and cloud metadata addresses, and redirects to them. It uses a 15 second timeout and reads at most 300 KB per page. Page text and link lists stay in memory per Slack user and conversation, up to 10 pages, and are lost on restart.

## Reference links

- [Slack: Verifying requests from Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack)
- [Slack: Using HTTP Request URLs](https://docs.slack.dev/apis/events-api/using-http-request-urls)
- [Slack: `chat.postMessage`](https://docs.slack.dev/reference/methods/chat.postMessage)
- [Dialogflow ES: Create an agent](https://cloud.google.com/dialogflow/es/docs/quick/build-agent)
- [Dialogflow ES: Setup and authentication](https://cloud.google.com/dialogflow/es/docs/quick/setup)
- [Dialogflow ES: Agent export and import](https://cloud.google.com/dialogflow/es/docs/agents-settings)
- [Gemini API: Get an API key](https://aistudio.google.com/apikey)
- [Gemini API: Generating content reference](https://ai.google.dev/api/rest/v1beta/models/generateContent)
- [Gemini API: Text-to-speech generation](https://ai.google.dev/gemini-api/docs/generate-content/speech-generation)
- [Slack: Uploading files](https://docs.slack.dev/messaging/working-with-files)
- [Slack: `files.completeUploadExternal`](https://docs.slack.dev/reference/methods/files.completeUploadExternal)
