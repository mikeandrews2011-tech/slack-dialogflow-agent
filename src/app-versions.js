// Single source of truth for the voice app versions and download file names.
// The app builds must match these versions: case11-voice-widget/package.json
// sets the widget version, and the Android manifest sets the APK version.
export const APP_VERSIONS = {
  windows: {
    version: '1.2.0',
    filename: 'CASE11-Voice-Widget-v1.2.0.exe',
    route: '/downloads/CASE11-Voice-Widget-v1.2.0.exe',
    checkFilename: 'CASE11-Voice-Widget-v1.2.0-Check.cmd',
    checkRoute: '/downloads/CASE11-Voice-Widget-v1.2.0-Check.cmd',
    contentType: 'application/vnd.microsoft.portable-executable',
  },
  android: {
    version: '1.0.0',
    filename: 'CASE11-Voice-Android-v1.0.0.apk',
    route: '/downloads/CASE11-Voice-Android-v1.0.0.apk',
    contentType: 'application/vnd.android.package-archive',
  },
  hourlyTime: {
    version: '1.0.0',
    filename: 'HourlyTime-1.0.0.apk',
    route: '/downloads/HourlyTime-1.0.0.apk',
    sizeLabel: 'about 650 KB',
    note: 'Speaks the time every hour, works with the screen off.',
    contentType: 'application/vnd.android.package-archive',
  },
};

export const DOWNLOAD_FILES = {
  ...APP_VERSIONS,
  windowsCheck: {
    version: APP_VERSIONS.windows.version,
    filename: APP_VERSIONS.windows.checkFilename,
    route: APP_VERSIONS.windows.checkRoute,
    contentType: 'application/octet-stream',
  },
};
