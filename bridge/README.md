# CASE11 PC bridge (v1.10.0, PC actions added in bot v1.20.0)

This small app runs on Mike's Windows PC. It lets the CASE11 bot send texts
through TextNow, place calls through the TextNow call button, send messages
through Messenger, and send pictures on Messenger. From bot v1.20.0 and bridge
v1.10.0 it also opens known folders, launches allowlisted apps, runs simple
allowlisted commands, and takes screenshots for Mike's own Slack DM. The bot
does the contact lookup. In Mike's Slack DM it sends right away; other users
are asked first. PC actions accept only Mike's Slack user id and are refused
for everyone else and for the phone line. The bridge only opens the signed-in
pages on the PC and acts only on a real request.

## Updates

The bridge checks the Render server for newer bridge files each time it
starts. `start-bridge.cmd` runs `update-bridge.js` first through `npm start`.
If a newer version is on Render, the bridge downloads it before it opens the
browser pages. `.env`, `data`, and the sign-in profiles are never changed.

Old v1.8.0 copies need one first update: close the bridge window, download
`https://slack-bot-luu5.onrender.com/bridge/UPDATE-BRIDGE.cmd` into
`C:\case11-bridge`, and double-click it. After that, updates happen on each
start with no extra steps. The update file downloads the updater from
`/bridge/file?path=update-bridge.js`. v1.9.1 fixed the old 404 link. v1.9.2 clicks the Messenger photo or attachment button first and waits for the hidden file input before attaching a picture. v1.10.0 adds the owner-only `/pc` route and allowlisted PC actions. Close the bridge window before updating, run `UPDATE-BRIDGE.cmd` from `C:\case11-bridge`, then start the bridge again and restart the cloudflared window if you use a quick tunnel.

It uses the free ngrok tunnel. No paid server is needed.

## What Mike installs on the PC

1. Node.js 20 or newer.
2. Google Chrome or Microsoft Edge (Chrome is tried first).
3. ngrok from https://ngrok.com/download. Make a free account and copy the
   sign-in token from https://dashboard.ngrok.com/get-started/your-authtoken.

## One-time setup

1. Copy the `bridge` folder to the PC, for example `C:\case11-bridge`.
2. Open `bridge\.env.example`, copy it to `bridge\.env`, and fill in:
   - `BRIDGE_TOKEN`: a long random value. Make one in the bridge folder with
     `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
   - `NGROK_AUTHTOKEN`: the free ngrok sign-in token.
3. Double-click `login-bridge.cmd`. Sign in to TextNow and Messenger in the
   browser windows that open. When both show their messages page, press Enter
   in the black window. Never type your passwords or codes in chat.
4. Double-click `start-bridge.cmd`. Leave the black window open while you use
   texting or Messenger.
5. Copy the `ngrok public URL` line that the bridge prints. In Render, open the
   CASE11 service, then Environment, and set:
   - `BRIDGE_URL`: the ngrok address, with `https://` and no slash at the end.
   - `BRIDGE_TOKEN`: the same long random value from `bridge\.env`.
   Save and redeploy.

## PC actions (v1.10.0)

Use these in Mike's Slack DM only. There is no yes step.

- `open downloads folder on my pc` (also documents, desktop, pictures, music, videos, home)
- `open notepad on my pc` (also calculator, paint, file explorer, chrome, edge, wordpad, settings)
- `run ipconfig on my pc` (also whoami, hostname, ver, date, time)
- `take a screenshot of my pc` (the PNG comes back into the same Slack DM)

The bot sends `POST /pc` with `x-bridge-token` and Mike's Slack user id. The
bridge also checks `BRIDGE_OWNER_SLACK_USER_ID` (default `UCPJ17CKW`) and
refuses any other user. No password, remote PIN, or Google code goes into
Slack, a log, or a file in this repo. Chrome Remote Desktop is not used from
Render because it needs a full browser, Google sign-in, 2FA, and may block a
datacenter IP. Use Chrome Remote Desktop by hand when you need full desktop
control.

## How to use it

In Slack or on a phone call, say or type one of these:

- `text Jeff Andrews saying I am running late`
- `text my brother that I will call you at 6`
- `call Jeff Andrews`
- `call my brother`
- `message Jeff Andrews on Messenger saying happy birthday`
- `send this picture to Jeff on Messenger` (attach the picture to the same
  Slack message)
- `send the picture of Hailey to Jeff` (uses the newest picture in the Hailey
  Google Drive folder)

Pictures only go to the contact Mike names. They go on Messenger only. The
bot hosts the picture at a short-lived random link on the Render server, and
the bridge downloads it to a temp file, attaches it in the open Messenger
chat, sends it, then deletes the temp file. The picture link stops working
after about 30 minutes. A send request can also carry a local picture path,
but the bridge only reads image files inside its `data` folder or folders
listed in `BRIDGE_ALLOWED_DIRS`. A picture link must come from the CASE11
server (`BRIDGE_ATTACHMENT_HOSTS` can add hosts). Pictures must be under 8 MB.

The bot reads your full Google Contacts (name, phone numbers, emails, and the
Dialogflow `contact` aliases). It asks which contact if more than one matches,
and asks which number if the contact has more than one. In Mike's Slack DM
sends go right away. Other users and the phone path get the exact person and
message, then wait for `yes` before sending.

The first time you message a contact on Messenger, the bot asks for that
contact's Messenger chat link. Open the chat on Messenger, copy the link
(`https://www.messenger.com/t/...`, `https://m.me/...`, or
`https://www.facebook.com/messages/...`), and paste it once. The bot saves it
and does not ask again. It never invents a phone number or chat link.

Each send has one request id. A repeated `yes`, retry, or bridge timeout cannot
send the same message twice. If a send is unclear, the bot says so and lets
you say `check send` or `cancel`.

## If something does not work

- `Not signed in to TextNow` or `Not signed in to Messenger`: run
  `login-bridge.cmd` again and sign in.
- `ngrok was not found`: install ngrok, or run `ngrok http 4317` in another
  window and set `BRIDGE_URL` on Render to the https address it shows.
- TextNow changed its page: the bridge may say it cannot find the New Text
  button or message box. Update the selectors near the top of
  `drivers/textnow.js` or `drivers/textnow-call.js`.
- The free ngrok address can change each time ngrok restarts. If it changes,
  update `BRIDGE_URL` in Render.
- Keep the PC awake and the bridge window open when you send.
