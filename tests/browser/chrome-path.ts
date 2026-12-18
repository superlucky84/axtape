import { existsSync } from 'node:fs';

export function resolveChromeExecutable(): string | undefined {
  const candidates = [
    process.env.BUGTAPE_CHROME_PATH,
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
