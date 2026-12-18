import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { replayTape } from '../../packages/repro/dist/index.js';
import type { BugTapeV1 } from '../../packages/core/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

function renderCheckoutPage(fixed: boolean, withRecorder = false): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Checkout (${fixed ? 'Fixed' : 'Buggy'})</title>
    <style>
      body { margin: 0; font-family: sans-serif; padding: 16px; }
      #email { width: 280px; height: 40px; margin-bottom: 16px; display: block; }
      #pay-btn {
        position: fixed;
        bottom: ${fixed ? '76px' : '0px'};
        left: 16px;
        width: 240px;
        height: 48px;
        z-index: 5;
      }
      #sticky-banner {
        position: fixed;
        bottom: 0;
        left: 0;
        width: 100%;
        height: 60px;
        z-index: 20;
        background: #0f172a;
        color: #ffffff;
      }
    </style>
  </head>
  <body>
    <input id="email" type="email" placeholder="Email" />
    <button id="pay-btn" type="button">Pay Now</button>
    <div id="sticky-banner">Sticky Promo Footer</div>
    ${
      withRecorder
        ? `<script type="module">
      import { createFlightRecorder } from '/recorder.js';
      const rec = createFlightRecorder();
      rec.start();
      window.__rec = rec;
    </script>`
        : ''
    }
  </body>
</html>`;
}

describe('Phase 3 E2E: @bugtape/recorder prod capture -> @bugtape/repro replay, screenshot & test export', () => {
  let server: http.Server;
  let browser: Browser;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase3-'));
    const recorderCode = await readFile(
      path.resolve(process.cwd(), 'packages/recorder/dist/recorder.min.js'),
      'utf8',
    );

    server = http.createServer((req, res) => {
      if (req.url === '/recorder.js') {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.end(recorderCode);
        return;
      }
      if (req.url?.startsWith('/fixed')) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderCheckoutPage(true, false));
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(renderCheckoutPage(false, req.url?.includes('record=1') ?? false));
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>(resolve => server?.close(() => resolve()));
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('captures redacted prod tape, replays as REPRODUCED before fix with PNG screenshot, and FIXED after fix with exported spec', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/buggy?record=1&token=super_secret_jwt`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean((window as unknown as { __rec?: unknown }).__rec));

    // User types PII email and taps occluded Pay button
    await page.locator('#email').fill('alice.secret@example.com');
    await page.evaluate(() => {
      const btn = document.getElementById('pay-btn')!;
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
        }),
      );
    });

    const tape = await page.evaluate(() => {
      return (window as unknown as { __rec: { exportTape: (n: string) => BugTapeV1 } }).__rec.exportTape(
        'User alice.secret@example.com could not click Pay Now',
      );
    });
    await context.close();

    // Verify PII redaction on exported production tape
    const tapeJson = JSON.stringify(tape);
    expect(tape.schema).toBe('bugtape@1');
    expect(tape.source).toBe('prod-recorder');
    expect(tapeJson).not.toContain('alice.secret@example.com');
    expect(tapeJson).not.toContain('super_secret_jwt');
    expect(tape.anomalies.some(a => a.code === 'CLICK_OCCLUDED')).toBe(true);

    // Replay against buggy page with --screenshot -> REPRODUCED + valid PNG
    const screenshotPath = path.join(tmpDir, 'repro-before.png');
    const before = await replayTape(tape, {
      url: `${baseUrl}/buggy`,
      screenshotPath,
    });
    expect(before.status).toBe('REPRODUCED');
    expect(before.observedAnomalyCodes).toContain('CLICK_OCCLUDED');
    const pngBytes = await readFile(screenshotPath);
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50); // 'P'
    expect(pngBytes[2]).toBe(0x4e); // 'N'
    expect(pngBytes[3]).toBe(0x47); // 'G'

    // Replay against fixed page with --export-test -> FIXED + standalone Playwright spec
    const exportTestPath = path.join(tmpDir, 'checkout-regression.spec.ts');
    const after = await replayTape(tape, {
      url: `${baseUrl}/fixed`,
      exportTestPath,
    });
    expect(after.status).toBe('FIXED');
    expect(after.observedAnomalyCodes).toEqual([]);
    const specContent = await readFile(exportTestPath, 'utf8');
    expect(specContent).toContain('@playwright/test');
    expect(specContent).toContain('#pay-btn');
    expect(specContent).not.toContain('@bugtape/');
  });
});
