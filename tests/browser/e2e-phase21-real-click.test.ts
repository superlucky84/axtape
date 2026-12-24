import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { axtapeVitePlugin } from '../../dist/vite/index.js';
import type { ActAndTraceResult, BugTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

interface TestWindow {
  __AXTAPE__: {
    actAndTrace(input: { action: 'click'; selector: string }): Promise<ActAndTraceResult>;
    observer: { exportTape(): BugTapeV1 };
  };
  log: string[];
}

/** Every target of a click below, with a field that has the focus before it. */
const TARGETS: Record<string, string> = {
  button: '<button id="t">Go</button>',
  'text inside a button': '<button><b id="t">Go</b></button>',
  link: '<a id="t" href="#there">There</a>',
  'plain text': '<p id="t">Text</p>',
  drawing: '<svg id="s" width="40" height="40"><rect id="t" width="40" height="40" /></svg>',
  label: '<label id="t" for="other">Other</label><input id="other" />',
  checkbox: '<input id="t" type="checkbox" />',
  'tab panel': '<div tabindex="-1"><span id="t">Panel</span></div>',
  'submit button': '<form onsubmit="log.push(`submit`); return false"><button id="t">Send</button></form>',
  'disabled button': '<button id="t" disabled>Go</button>',
  'button that keeps the focus in the field': '<button id="t" onmousedown="event.preventDefault()">Bold</button>',
  'button with a cancelled pointerdown': '<button id="t" onpointerdown="event.preventDefault()">Go</button>',
};

const PAGE = `<!doctype html><meta charset="utf-8" /><input id="field" /><div id="box"></div>
<script>
  window.log = [];
  const types = 'pointerdown mousedown pointerup mouseup click focusout focusin input change'.split(' ');
  for (const type of types)
    document.addEventListener(type, e => log.push(type + ' ' + (e.target.id || e.target.localName) + ' ' + (e.buttons ?? '')), true);
</script>`;

describe('Phase 21 E2E: actAndTrace() clicks as a user does', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let page: Page;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'axtape-phase21-'));
    await writeFile(path.join(tmpDir, 'index.html'), PAGE);
    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [axtapeVitePlugin({ showPill: false })],
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  const show = async (html: string) => {
    await page.goto(baseUrl);
    await page.waitForFunction(() => '__AXTAPE__' in window);
    await page.evaluate(content => {
      document.querySelector('#box')!.innerHTML = content;
      document.querySelector<HTMLElement>('#field')!.focus();
      (window as unknown as TestWindow).log.length = 0;
    }, html);
  };
  const act = (selector: string) =>
    page.evaluate(
      target =>
        (window as unknown as TestWindow).__AXTAPE__.actAndTrace({ action: 'click', selector: target }),
      selector,
    );
  const outcome = () =>
    page.evaluate(() => ({
      log: (window as unknown as TestWindow).log.slice(),
      focus: document.activeElement?.id || document.activeElement?.localName,
      hash: location.hash,
    }));

  beforeEach(async () => {
    await page.goto('about:blank');
  });

  it.each(Object.entries(TARGETS))('does what the mouse does: %s', async (_name, html) => {
    await show(html);
    const box = (await page.locator('#t').boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(50);
    const mouse = await outcome();

    await show(html);
    await act('#t');
    expect(await outcome()).toEqual(mouse);
  });

  it('records the point of the click', async () => {
    await show(TARGETS.button!);
    await act('#t');
    const { target, point } = await page.evaluate(() => {
      const { events } = (window as unknown as TestWindow).__AXTAPE__.observer.exportTape();
      return events.find(event => event.kind === 'click') as unknown as {
        target: { rect: number[] };
        point: { x: number; y: number };
      };
    });
    const [x, y, width, height] = target.rect as [number, number, number, number];
    expect(Math.abs(point.x - (x + width / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(point.y - (y + height / 2))).toBeLessThanOrEqual(1);
  });

  it('counts a change of a text', async () => {
    await show('<button id="t" onclick="this.firstChild.data = 1">0</button>');
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    const { deadClick, effect, anomalies } = await act('#t');
    expect({ deadClick, mutations: effect.domMutations, anomalies }).toEqual({
      deadClick: false,
      mutations: 1,
      anomalies: [],
    });
    expect(errors).toEqual([]);
  });

  it('does not click an element that goes away with the focus', async () => {
    await show('<button id="t">Pick</button>');
    await page.evaluate(() => {
      document
        .querySelector('#field')!
        .addEventListener('blur', () => document.querySelector('#t')!.remove());
    });
    const { ok, deadClick } = await act('#t');
    expect({ ok, deadClick }).toEqual({ ok: true, deadClick: false });
    expect((await outcome()).log.filter(line => line.startsWith('click'))).toEqual([]);
  });
});
