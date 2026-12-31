import { readFileSync } from 'node:fs';

const PACKAGE_URL = new URL('../package.json', import.meta.url);

const VERSION_QUESTION_PATTERNS = [
  /\bwhat(?:'s|s| is)?\s+(?:the\s+)?(?:current\s+|latest\s+|last\s+)?(?:version|update)\b/i,
  /\bwhat\s+(?:version|update)\s+(?:are|is)\s+(?:you|it|the\s+bot)\s*(?:on|running)?\b/i,
  /\bwhat\s+changed\s+(?:in|with|to)\s+(?:the\s+)?(?:last|latest|current|new)?\s*(?:update|release|version)\b/i,
  /\bwhat\s+(?:was|were)\s+(?:in|changed\s+in)\s+(?:the\s+)?(?:last|latest)\s+(?:update|release)\b/i,
];

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function readPackageInfo() {
  try {
    return JSON.parse(readFileSync(PACKAGE_URL, 'utf8'));
  } catch {
    return {};
  }
}

function normalizeQuestion(text) {
  return cleanText(text)
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '')
    .replace(/[?!.,]+$/g, '')
    .trim();
}

/** True when the text asks the bot for its version or latest update. */
export function isVersionQuestion(text) {
  const value = normalizeQuestion(text);
  if (!value) {
    return false;
  }
  return VERSION_QUESTION_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Build a short factual version reply from the running build. The version and
 * latest change come from package.json and the commit comes from the Render
 * environment value RENDER_GIT_COMMIT. No version or commit is hardcoded here.
 */
export function buildVersionReply({
  version,
  commit,
  latestChange,
  env = process.env,
  packageInfo,
} = {}) {
  const pkg = packageInfo ?? readPackageInfo();
  const rawVersion = cleanText(version ?? pkg.version) || 'unknown';
  const versionLabel = rawVersion.startsWith('v')
    ? rawVersion
    : `v${rawVersion}`;
  const rawCommit = cleanText(commit ?? env?.RENDER_GIT_COMMIT ?? '');
  const shortCommit = /^[0-9a-f]+$/i.test(rawCommit)
    ? rawCommit.slice(0, 7)
    : '';
  const change = cleanText(latestChange ?? pkg.latestChange ?? '');

  const lines = [`CASE11 bot ${versionLabel}.`];
  if (shortCommit) {
    lines.push(`Live on Render, commit ${shortCommit}.`);
  }
  if (change) {
    lines.push(`Latest change: ${change}`);
  }
  return lines.join('\n');
}
