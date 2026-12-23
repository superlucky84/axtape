import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { replayTape } from '../../dist/repro/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

const execFileAsync = promisify(execFile);

// Moves between `/` and `/detail` without loading a page; `#log` lists every move.
const PAGE = `<!doctype html>
<button id="open" type="button">Open</button><button id="back" type="button">Back</button><p id="log"></p>
<script type="module">
  import { createFlightRecorder } from '/recorder.js';
  const rec = createFlightRecorder();
  rec.start();
  window.__rec = rec;
  const byId = id => document.getElementById(id);
  const moves = [];
  const draw = () => {
    moves.push(location.pathname);
    byId('open').hidden = location.pathname !== '/';
    byId('back').hidden = location.pathname === '/';
    byId('log').textContent = moves.join(' ');
  };
  byId('open').onclick = () => { history.pushState(0, '', '/detail'); draw(); };
  byId('back').onclick = () => setTimeout(() => history.back(), 100);
  addEventListener('popstate', draw);
  draw();
</script>`;

// The same app with its pages behind the hash, as a hash router keeps them. It also lists where in
// the history each page is: a new entry for a page is not a move back to it.
const HASH_PAGE = PAGE.replaceAll('location.pathname', "(location.hash.slice(1).split('?')[0] || '/')")
  .replace("'/detail'", "'#/detail?tab=1'")
  .replace('const moves = [];', 'const moves = [], first = navigation.currentEntry.index;')
  .replace("moves.join(' ')", "moves.join(' ') + ' at ' + (navigation.currentEntry.index - first)");

describe('Phase 18 E2E: replaying an app that navigates in place', () => {
  let server: http.Server;
  let browser: Browser;
  let baseUrl: string;
  let documents = 0;

  beforeAll(async () => {
    const recorder = await readFile(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'));
    server = http.createServer((req, res) => {
      const isScript = req.url === '/recorder.js';
      if (!isScript && req.headers['sec-fetch-dest'] === 'document') documents++;
      res.setHeader('Content-Type', isScript ? 'text/javascript' : 'text/html; charset=utf-8');
      res.end(isScript ? recorder : req.url === '/hash' ? HASH_PAGE : PAGE);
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
  beforeEach(() => {
    documents = 0;
  });

  /** Record, then pretend that the tape came from production. */
  async function record(drive: (page: Page) => Promise<unknown>, start = '/'): Promise<AxTapeV1> {
    const page = await browser.newPage();
    await page.goto(baseUrl + start);
    await drive(page);
    const tape = await page.evaluate(() =>
      (window as unknown as { __rec: { exportTape: () => AxTapeV1 } }).__rec.exportTape(),
    );
    await page.close();
    documents = 0;
    return JSON.parse(JSON.stringify(tape).replaceAll(baseUrl, 'https://shop.example.com')) as AxTapeV1;
  }

  it('starts where the recording started, at the local origin', async () => {
    const tape = await record(page => page.click('#open'));
    expect(tape.env.url).toBe('https://shop.example.com/detail');
    const result = await replayTape(tape, { url: baseUrl, expect: { selector: '#log', text: '/ /detail' } });
    expect(result).toMatchObject({ status: 'FIXED', targetUrl: `${baseUrl}/`, replayedSteps: 1 });
  });

  it('goes back in the same document, never to the recorded origin', async () => {
    const tape = await record(async page => {
      await page.click('#open');
      await page.goBack();
      await page.click('#open');
    });
    expect(tape.events.map(e => e.kind)).toEqual(['click', 'nav', 'click']);
    const result = await replayTape(tape, {
      url: baseUrl,
      expect: { selector: '#log', text: '/ /detail / /detail' },
    });
    expect(result).toMatchObject({ status: 'FIXED', replayedSteps: 3 });
    expect(documents).toBe(1);
  });

  it('goes forward as well', async () => {
    const tape = await record(async page => {
      await page.click('#open');
      await page.goBack();
      await page.goForward();
      await page.click('#back');
    });
    const result = await replayTape(tape, {
      url: baseUrl,
      expect: { selector: '#log', text: '/ /detail / /detail /' },
    });
    expect(result.status).toBe('FIXED');
    expect(documents).toBe(1);
  });

  it('starts at the page of a hash router', async () => {
    const tape = await record(page => page.click('#log'), '/hash#/detail?tab=1');
    expect(tape.startUrl).toBe('https://shop.example.com/hash#/detail');
    const result = await replayTape(tape, { url: baseUrl, expect: { selector: '#log', text: '/detail at 0' } });
    expect(result).toMatchObject({ status: 'FIXED', targetUrl: `${baseUrl}/hash#/detail` });
  });

  it('goes back to the page of a hash router', async () => {
    const tape = await record(async page => {
      await page.click('#open');
      await page.goBack();
      await page.click('#open');
      await page.goBack();
    }, '/hash#/');
    expect(tape.events.map(e => (e.kind === 'nav' ? e.to : e.kind))).toEqual([
      'click',
      'https://shop.example.com/hash#/',
      'click',
      'https://shop.example.com/hash#/',
    ]);
    const result = await replayTape(tape, {
      url: baseUrl,
      expect: { selector: '#log', text: '/ /detail / /detail / at 0' },
    });
    expect(result.status).toBe('FIXED');
    expect(documents).toBe(1);
  });

  it('does not go back twice when a click in the page did it', async () => {
    const tape = await record(async page => {
      await page.click('#open');
      await page.click('#back');
      await page.waitForFunction(() => location.pathname === '/');
      await page.click('#open');
    });
    expect(tape.events.map(e => e.kind)).toEqual(['click', 'click', 'nav', 'click']);
    // The recorded device moved at once, this one takes 100 ms.
    tape.events[2]!.t = tape.events[1]!.t;
    const result = await replayTape(tape, {
      url: baseUrl,
      expect: { selector: '#log', text: '/ /detail / /detail' },
    });
    expect(result.status).toBe('FIXED');
  });

  it('is driven by the CLI flags', async () => {
    const tape = await record(page => page.click('#open'));
    const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-phase18-cli-'));
    try {
      const file = path.join(dir, 'tape.json');
      await writeFile(file, JSON.stringify(tape));
      const cli = (...flags: string[]) =>
        execFileAsync(process.execPath, [path.resolve('dist/cli/cli.js'), 'repro', file, '--url', baseUrl, '--json', ...flags]);
      const [fixed, broken] = await Promise.all([
        cli('--expect', '#log=/ /detail', '--ignore-request', '/a, /b/*'),
        cli('--expect=#log=/elsewhere'),
      ]);
      expect(JSON.parse(fixed.stdout)).toMatchObject({ status: 'FIXED' });
      expect(JSON.parse(broken.stdout)).toMatchObject({
        status: 'REPRODUCED',
        expectation: { selector: '#log', text: '/elsewhere', actual: '/ /detail' },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
