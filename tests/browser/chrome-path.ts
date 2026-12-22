import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

export function resolveChromeExecutable(): string | undefined {
  const candidates = [
    process.env.AXTAPE_CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return undefined;
}

/**
 * Resolve a Chromium / Chrome-for-Testing executable that supports `--load-extension`
 * (branded Google Chrome 137+ disabled `--load-extension`).
 */
export function resolveExtensionBrowserExecutable(): string | undefined {
  if (process.env.AXTAPE_CHROMIUM_PATH && existsSync(process.env.AXTAPE_CHROMIUM_PATH)) {
    return process.env.AXTAPE_CHROMIUM_PATH;
  }

  try {
    const pwExec = chromium.executablePath();
    if (pwExec && existsSync(pwExec)) return pwExec;
  } catch {
    // ignore if Playwright default revision isn't installed
  }

  const cacheRoots = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root)
      .filter(name => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const dir of dirs) {
      const base = path.join(root, dir);
      const binCandidates = [
        path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(base, 'chrome-linux', 'chrome'),
        path.join(base, 'chrome-linux64', 'chrome'),
      ];
      for (const bin of binCandidates) {
        if (existsSync(bin)) return bin;
      }
    }
  }

  for (const sysBin of ['/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(sysBin)) return sysBin;
  }

  return resolveChromeExecutable();
}
