import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { replayTape } from '../../dist/repro/index.js';
import type { AxTapeV1 } from '../../dist/core/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import { startRaceApp, type Fix, type RaceApp } from './race-app.js';
import { showsText } from './replay-app.js';

const EXPECT_B = { selector: '#out', text: 'b' };
const execFileAsync = promisify(execFile);

// Every test has its own server and tape, so they can run side by side.
describe.concurrent('Phase 18 E2E: race replay', { timeout: 90_000 }, () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });
  afterAll(() => browser?.close());

  async function open({ onTestFinished }: TestContext): Promise<RaceApp> {
    const app = await startRaceApp();
    onTestFinished(() => app.close());
    return app;
  }

  async function record(app: RaceApp, drive: (page: Page) => Promise<void>) {
    const page = await browser.newPage();
    await page.goto(app.url);
    await page.waitForFunction(() => '__rec' in window);
    await drive(page);
    const shown = await page.textContent('#out');
    const tape = await page.evaluate(() =>
      (window as unknown as { __rec: { exportTape: () => AxTapeV1 } }).__rec.exportTape(),
    );
    await page.close();
    return { tape, shown };
  }

  /** Click a, then b. The answer to a arrives last and replaces the newer one. */
  async function recordStaleSearch(app: RaceApp): Promise<AxTapeV1> {
    const answerA = app.hold('a');
    const { tape } = await record(app, async page => {
      await page.click('#a');
      await page.waitForTimeout(80);
      await page.click('#b');
      await showsText(page, 'b');
      await page.waitForTimeout(150);
      answerA();
      await showsText(page, 'a');
    });
    return tape;
  }

  it.for<[Fix, string]>([
    ['none', 'REPRODUCED:a:2'],
    ['ignore-stale', 'FIXED:b:2'],
    ['abort', 'FIXED:b:2'],
  ])('replays a stale response 10 times the same way (fix: %s)', async ([fix, outcome], ctx) => {
    const app = await open(ctx);
    const tape = await recordStaleSearch(app);
    expect(tape.anomalies).toEqual([]);
    app.fix = fix;
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const pair = [0, 1].map(() => replayTape(tape, { url: app.url, expect: EXPECT_B }));
      for (const r of await Promise.all(pair)) {
        outcomes.push(`${r.status}:${r.expectation?.actual}:${r.requests.replayed}`);
      }
    }
    expect(outcomes).toEqual(Array(10).fill(outcome));
  });

  it('keeps the recorded order on a server slower than the recorded one', async ctx => {
    const app = await open(ctx);
    const tape = await recordStaleSearch(app);
    app.delays = { a: 50, b: 900 };
    const result = await replayTape(tape, { url: app.url, expect: EXPECT_B });
    expect(result).toMatchObject({ status: 'REPRODUCED', expectation: { actual: 'a' } });
  });

  it('makes a click wait for the response that came before it', async ctx => {
    const app = await open(ctx);
    const { tape, shown } = await record(app, async page => {
      await page.click('#a');
      await showsText(page, 'a');
      await page.waitForTimeout(100);
      await page.click('#clear');
    });
    expect(shown).toBe('cleared');
    app.delays = { a: 1200 };
    const result = await replayTape(tape, { url: app.url, expect: { selector: '#out', text: 'cleared' } });
    expect(result.status).toBe('FIXED');
  });

  it('makes a response wait for the click that came before it', async ctx => {
    const app = await open(ctx);
    const answerA = app.hold('a');
    const { tape } = await record(app, async page => {
      await page.click('#a');
      await page.click('#clear');
      await page.waitForTimeout(100);
      answerA();
      await showsText(page, 'a');
    });
    const result = await replayTape(tape, { url: app.url, expect: { selector: '#out', text: 'cleared' } });
    expect(result).toMatchObject({ status: 'REPRODUCED', expectation: { actual: 'a' } });
  });

  it('reports REPLAYED when there is nothing to judge by', async ctx => {
    const app = await open(ctx);
    const result = await replayTape(await recordStaleSearch(app), { url: app.url });
    expect(result.status).toBe('REPLAYED');
    expect(result).not.toHaveProperty('expectation');
    expect(result.requests).toEqual({ replayed: 2, missing: [], unrecorded: 0 });
  });

  it('diverges when a recorded request is never sent, unless it is ignored', async ctx => {
    const app = await open(ctx);
    app.extra = `fetch('/api/collect', { method: 'POST' });`;
    const tape = await recordStaleSearch(app);
    app.extra = '';
    const [strict, lenient] = await Promise.all([
      replayTape(tape, { url: app.url, expect: EXPECT_B }),
      replayTape(tape, { url: app.url, expect: EXPECT_B, ignoreRequests: ['/api/collect'] }),
    ]);
    expect(strict.status).toBe('DIVERGED');
    expect(strict.requests.missing).toEqual(['POST /api/collect']);
    expect(strict.divergedReason).toContain('--ignore-request');
    expect(lenient.status).toBe('REPRODUCED');
  });

  it('lets requests through that are not on the tape', async ctx => {
    const app = await open(ctx);
    const tape = await recordStaleSearch(app);
    app.extra = `fetch('/api/new-feature');`;
    const result = await replayTape(tape, { url: app.url, expect: EXPECT_B });
    expect(result.status).toBe('REPRODUCED');
    expect(result.requests).toEqual({ replayed: 2, missing: [], unrecorded: 1 });
  });

  it('replays a tape made before 0.4', async ctx => {
    const app = await open(ctx);
    const { startedAt: _startedAt, startUrl: _startUrl, ...old } = await recordStaleSearch(app);
    const result = await replayTape(old, { url: app.url, expect: EXPECT_B });
    expect(result.status).toBe('REPRODUCED');
  });

  it('exports a Playwright test that fails before the fix and passes after it', async ctx => {
    const app = await open(ctx);
    const tape = await recordStaleSearch(app);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'axtape-phase18-'));
    ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const exportTestPath = path.join(dir, 'race.spec.ts');
    const replayed = await replayTape(tape, { url: app.url, expect: EXPECT_B, exportTestPath });
    expect(replayed.status).toBe('REPRODUCED');
    expect(await readFile(exportTestPath, 'utf8')).not.toContain('@axtape/');

    await symlink(path.resolve('node_modules'), path.join(dir, 'node_modules'));
    await writeFile(
      path.join(dir, 'playwright.config.mjs'),
      `export default ${JSON.stringify({
        reporter: 'line',
        repeatEach: 3,
        workers: 3,
        fullyParallel: true,
        use: { launchOptions: { executablePath: resolveChromeExecutable(), args: ['--no-sandbox'] } },
      })};`,
    );
    const run = () =>
      execFileAsync(process.execPath, [path.resolve('node_modules/@playwright/test/cli.js'), 'test'], { cwd: dir }).then(
        ({ stdout }) => stdout,
        (err: { stdout: string }) => err.stdout,
      );
    const before = await run();
    expect(before).toContain('3 failed');
    expect(before).toMatch(/Expected.*"b"[\s\S]*Received.*"a"/);
    app.delays = { a: 50, b: 900 }; // slower than the recorded server, in the other order
    expect(await run()).toContain('3 failed');
    app.delays = {};
    for (const fix of ['ignore-stale', 'abort'] as const) {
      app.fix = fix;
      expect(await run()).toContain('3 passed');
    }
  });
});
