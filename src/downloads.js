import { APP_VERSIONS } from './app-versions.js';

export { APP_VERSIONS, DOWNLOAD_FILES } from './app-versions.js';

/** Small public page with the download buttons. No secrets or tokens. */
export function renderDownloadsPage() {
  const windows = APP_VERSIONS.windows;
  const android = APP_VERSIONS.android;
  const hourlyTime = APP_VERSIONS.hourlyTime;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#4A154B">
<title>CASE11 Voice downloads</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; padding: 24px 16px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; background: #f8f4f8; color: #1d1c1d; }
  main { max-width: 520px; margin: 0 auto; }
  .card { background: #fff; border: 1px solid #eadbe8; border-radius: 16px; padding: 22px 20px; box-shadow: 0 6px 20px rgba(74, 21, 75, 0.08); }
  h1 { margin: 0 0 8px; font-size: 1.5rem; color: #4A154B; }
  .line { margin: 0 0 18px; font-size: 1rem; line-height: 1.45; }
  a.button { display: block; margin: 12px 0 0; padding: 15px 16px; border-radius: 12px; text-decoration: none; text-align: center; font-size: 1.05rem; font-weight: 700; }
  a.windows { background: #4A154B; color: #fff; }
  a.android { background: #e8f5e9; color: #1b5e20; border: 1px solid #a5d6a7; }
  a.button:focus-visible { outline: 3px solid #1264a3; outline-offset: 2px; }
  .ver { display: inline-block; margin-left: 4px; padding: 1px 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.2); font-size: 0.78rem; vertical-align: 1px; }
  a.android .ver { background: rgba(27, 94, 32, 0.12); }
  .meta { display: block; margin-top: 4px; font-size: 0.82rem; font-weight: 400; opacity: 0.85; overflow-wrap: anywhere; }
  .note { margin: 14px 0 0; font-size: 0.86rem; color: #616061; line-height: 1.4; }
  .note strong { color: #1d1c1d; }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>CASE11 Voice</h1>
    <p class="line">Install the app, allow the warning or unknown apps, then tap Talk live in Slack.</p>
    <a class="button windows" href="${windows.route}" download>Download for Windows<span class="ver">v${windows.version}</span><span class="meta">${windows.filename} · about 90 MB</span></a>
    <a class="button android" href="${android.route}" download>Download for Android<span class="ver">v${android.version}</span><span class="meta">${android.filename} · about 34 KB</span></a>
    <a class="button android" href="${hourlyTime.route}" download>Download Hourly Time<span class="ver">v${hourlyTime.version}</span><span class="meta">${hourlyTime.filename} · ${hourlyTime.sizeLabel}</span></a>
    <p class="note"><strong>PC:</strong> run the file once. It sets the Talk live link and starts listening. The version is shown at the bottom of the widget window.</p>
    <p class="note"><strong>If the widget does not open:</strong> download <a href="${windows.checkRoute}" download>${windows.checkFilename}</a>, put it in the same folder as the widget, and run it. It shows the error and the log file path.</p>
    <p class="note"><strong>Phone:</strong> tap the APK to install, allow "install unknown apps", open CASE11 Voice, and allow the mic. The version is shown at the bottom of the app screen.</p>
    <p class="note"><strong>Hourly Time:</strong> ${hourlyTime.note} After install, open it, turn the switch on, and allow notifications and exact alarms.</p>
  </div>
</main>
</body>
</html>`;
}
