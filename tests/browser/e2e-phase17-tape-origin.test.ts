import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

// `/` shows the open button; it moves to `/detail` with pushState, which has only the save button.
const PAGE = `<!doctype html>
<button id="open" type="button">Open</button><button id="save" type="button">Save</button><p id="view"></p>
<script type="module">
  import { createFlightRecorder } from '/recorder.js';
  const rec = createFlightRecorder({ maxEvents: Number(new URLSearchParams(location.search).get('max')) || undefined });
  rec.start();
  window.__rec = rec;
  const byId = id => document.getElementById(id);
  const draw = () => {
    const home = location.pathname === '/';
    byId('open').hidden = !home;
    byId('save').hidden = home;
    byId('view').textContent = location.pathname;
  };
  byId('open').onclick = () => { history.pushState(0, '', '/detail'); draw(); };
  draw();
</script>`;

describe('Phase 17 E2E: tape origin of an app that navigates in place', () => {
  let server: http.Server;
  let browser: Browser;
  let baseUrl: string;

  beforeAll(async () => {
    const recorderCode = await readFile(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'));
    server = http.createServer((req, res) => {
      const isScript = req.url === '/recorder.js';
      res.setHeader('Content-Type', isScript ? 'text/javascript' : 'text/html; charset=utf-8');
      res.end(isScript ? recorderCode : PAGE);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>(resolve => server?.close(() => resolve()));
  });

  async function record(query: string): Promise<AxTapeV1> {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/${query}`);
    await page.click('#open');
    await page.click('#save');
    const tape = await page.evaluate(() =>
      (window as unknown as { __rec: { exportTape: () => AxTapeV1 } }).__rec.exportTape(),
    );
    await page.close();
    return tape;
  }

  it('starts at the page of the first click even though the tape was exported elsewhere', async () => {
    const tape = await record('');
    expect(tape.events.map(e => e.kind)).toEqual(['click', 'click']);
    expect(new URL(tape.startUrl!).pathname).toBe('/');
    expect(new URL(tape.env.url).pathname).toBe('/detail');
    expect(Date.parse(tape.startedAt!)).toBeLessThanOrEqual(Date.parse(tape.createdAt));
  });

  it('starts at the page of the oldest click it kept once the first one was dropped', async () => {
    const tape = await record('?max=1');
    expect(tape.events.map(e => (e.kind === 'click' ? e.target.selector : e.kind))).toEqual(['#save']);
    expect(tape.droppedEvents).toBe(1);
    expect(new URL(tape.startUrl!).pathname).toBe('/detail');
  });
});
