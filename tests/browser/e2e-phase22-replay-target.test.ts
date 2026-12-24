import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { replayTape } from '../../dist/repro/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import { changeApp, record, runExported, startApp, type AppOptions } from './replay-app.js';

/** Shows which of the elements with one selector was used. */
const SHOW_CLICKS = `document.querySelectorAll('.t').forEach((el, i) => {
  el.addEventListener('click', () => show(i + ';'));
  el.addEventListener('input', () => show(i + '=' + el.value.length + ';'));
});`;
const chips = (...labels: string[]) => labels.map(label => `<button class="t">${label}</button>`).join('');

interface Case {
  html: string;
  script?: string;
  drive: (page: Page) => Promise<unknown>;
  shown: string;
  /** The app at the time of the replay, when it is another one. */
  later?: AppOptions & { shown: string };
}

const nth = (page: Page, index: number) => page.locator('.t').nth(index);

const CASES: Record<string, Case> = {
  'the recorded text': {
    html: chips('All', 'Tea', 'Cups'),
    drive: async page => {
      await nth(page, 2).click();
      await nth(page, 1).click();
    },
    shown: '2;1;',
  },
  'the recorded text, also in another order': {
    html: chips('All', 'Tea', 'Cups'),
    drive: page => nth(page, 2).click(),
    shown: '2;',
    later: { html: chips('Cups', 'All', 'Tea'), shown: '0;' },
  },
  'the recorded place when the text is the same': {
    html: `<div>${chips('+')}</div><div>${chips('+')}</div><div>${chips('+')}</div>`,
    drive: page => nth(page, 1).click(),
    shown: '1;',
  },
  'the recorded place when the text has changed': {
    html: chips('Cart', 'Account', 'Help'),
    drive: page => nth(page, 1).click(),
    shown: '1;',
    later: { html: chips('Cart (1)', 'Profile', 'Help me'), shown: '1;' },
  },
  'a visible element before a hidden one': {
    html: `<div hidden>${chips('Menu')}</div>${chips('Menu')}`,
    drive: page => nth(page, 1).click(),
    shown: '1;',
  },
  'text with private data': {
    html: chips('Call Mina', 'Mail mina@example.com now', 'Mail mina@example.com later'),
    drive: page => nth(page, 2).click(),
    shown: '2;',
  },
  'a long text': {
    html: chips('A tea that is grown in the shade for three weeks', 'A tea that is grown in the shadow of a mountain'),
    drive: page => nth(page, 1).click(),
    shown: '1;',
  },
  'text with signs of a pattern': {
    html: chips('Tea (24) $1', 'Tea [4] ^.*'),
    drive: page => nth(page, 1).click(),
    shown: '1;',
  },
  'text in Korean with an emoji': {
    html: chips('전체', '찻잔 🍵 (4)', '찻잔 🍶 (4)'),
    drive: page => nth(page, 2).click(),
    shown: '2;',
  },
  'the field by its name': {
    html: '<input class="t" name="first" /><input class="t" name="last" />',
    drive: page => nth(page, 1).fill('Kim'),
    shown: '1=3;',
  },
  'an element that gets its text late': {
    html: chips('', ''),
    script: `setTimeout(() => ['Tea', 'Cups'].forEach((text, i) => {
      document.querySelectorAll('.t')[i].textContent = text;
    }), 50);`,
    drive: async page => {
      await page.waitForFunction(() => document.querySelectorAll('.t')[1]!.textContent === 'Cups');
      await nth(page, 0).click();
    },
    shown: '0;',
    later: {
      html: chips('', ''),
      script: `setTimeout(() => ['Cups', 'Tea'].forEach((text, i) => {
        document.querySelectorAll('.t')[i].textContent = text;
      }), 900);`,
      shown: '1;',
    },
  },
};
describe.concurrent('Phase 22 E2E: a replay uses the element that the user meant', { timeout: 60_000 }, () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });
  afterAll(() => browser?.close());

  for (const live of [false, true]) {
    it.for(Object.entries(CASES))(`${live ? 'dev' : 'production'} tape: %s`, async ([, test], ctx) => {
      const { html, script = '', drive, shown, later } = test;
      const app = await startApp(ctx, { html, live, script: SHOW_CLICKS + script });
      const { tape, ...recorded } = await record(browser, app, drive);
      expect(recorded.shown).toBe(shown);
      if (later) changeApp(app, { html: later.html, script: SHOW_CLICKS + (later.script ?? '') });

      const text = later?.shown ?? shown;
      const exportTestPath = path.join(os.tmpdir(), `axtape-phase22-${randomUUID()}.spec.ts`);
      ctx.onTestFinished(() => rm(exportTestPath, { force: true }));
      const result = await replayTape(tape, { url: app.url, expect: { selector: '#out', text }, exportTestPath });
      expect(result.expectation!.actual).toBe(text);
      expect(result.status).toBe('FIXED');
      const { passed, output } = await runExported(ctx, { replay: await readFile(exportTestPath, 'utf8') });
      expect(passed, output).toEqual({ replay: true });
    });
  }
});
