# CASE11 PC bridge (v1.8.0, calls added in bot v1.8.0)

This small app runs on Mike's Windows PC. It lets the CASE11 bot send texts
through TextNow, place calls through the TextNow call button, and send
messages through Messenger. The bot does the contact lookup and asks for
confirmation. The bridge only opens the signed-in pages on the PC and acts
only after Mike says yes.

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

## How to use it

In Slack or on a phone call, say or type one of these:

- `text Jeff Andrews saying I am running late`
- `text my brother that I will call you at 6`
- `call Jeff Andrews`
- `call my brother`
- `message Jeff Andrews on Messenger saying happy birthday`

The bot reads your full Google Contacts (name, phone numbers, emails, and the
Dialogflow `contact` aliases). It asks which contact if more than one matches,
and asks which number if the contact has more than one. It always shows the
exact person and message and waits for `yes` before sending.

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
