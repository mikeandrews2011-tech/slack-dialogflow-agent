export const DOWNLOAD_FILES = {
  windows: {
    filename: 'CASE11-Voice-Widget.exe',
    route: '/downloads/CASE11-Voice-Widget.exe',
    contentType: 'application/vnd.microsoft.portable-executable',
  },
  android: {
    filename: 'CASE11-Voice-Android.apk',
    route: '/downloads/CASE11-Voice-Android.apk',
    contentType: 'application/vnd.android.package-archive',
  },
};

/** Small public page with two download buttons. No secrets or tokens. */
export function renderDownloadsPage() {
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
  .meta { display: block; margin-top: 4px; font-size: 0.82rem; font-weight: 400; opacity: 0.85; }
  .note { margin: 14px 0 0; font-size: 0.86rem; color: #616061; line-height: 1.4; }
  .note strong { color: #1d1c1d; }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>CASE11 Voice</h1>
    <p class="line">Install the app, allow the warning or unknown apps, then tap Talk live in Slack.</p>
    <a class="button windows" href="${DOWNLOAD_FILES.windows.route}" download>Download for Windows<span class="meta">${DOWNLOAD_FILES.windows.filename} · about 55 MB</span></a>
    <a class="button android" href="${DOWNLOAD_FILES.android.route}" download>Download for Android<span class="meta">${DOWNLOAD_FILES.android.filename} · about 34 KB</span></a>
    <p class="note"><strong>PC:</strong> run the file once. It sets the Talk live link and starts listening.</p>
    <p class="note"><strong>Phone:</strong> tap the APK to install, allow "install unknown apps", open CASE11 Voice, and allow the mic.</p>
  </div>
</main>
</body>
</html>`;
}
