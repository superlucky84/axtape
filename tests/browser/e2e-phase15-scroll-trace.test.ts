import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import type { WaitForTapeResult } from '../../dist/bridge/index.js';
import { AxtapeMcpHandler } from '../../dist/mcp/index.js';
import { axtapeVitePlugin } from '../../dist/vite/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

const STICKY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>axtape Phase 15 Scroll & Sticky Trace E2E</title>
    <style>
      body { margin: 0; height: 2800px; font-family: sans-serif; }
      .hero { height: 260px; background: #e2e8f0; }
      #sticky-bar {
        position: relative;
        height: 52px;
        background: #0f172a;
        color: #fff;
        display: flex;
        align-items: center;
        padding: 0 16px;
      }
      #sticky-bar.is-stuck {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        z-index: 50;
      }
      .spacer { height: 2200px; padding: 24px; }
    </style>
  </head>
  <body>
    <div class="hero">Hero Banner</div>
    <!-- START {nodeName=tems:tp, id=901, name=StickySubNav} -->
    <nav id="sticky-bar" class="sub-nav">Sticky Sub Navigation</nav>
    <!-- END {nodeName=tems:tp, id=901} -->
    <div class="spacer">Long scrollable content</div>
    <script>
      const bar = document.getElementById('sticky-bar');
      window.addEventListener('scroll', () => {
        if (window.scrollY >= 260) {
          bar.classList.add('is-stuck');
        } else {
          bar.classList.remove('is-stuck');
        }
      }, { passive: true });
    </script>
  </body>
</html>`;

describe('Phase 15 E2E: Scroll timeline & pinnedTarget.scrollTrace across sticky transition in Chrome', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: AxtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'axtape-phase15-')));
    await writeFile(path.join(tmpDir, 'index.html'), STICKY_HTML, 'utf8');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [axtapeVitePlugin()],
    });
    await viteServer.listen();

    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind Vite server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    mcp = new AxtapeMcpHandler({ bridgeUrl: baseUrl });

    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('records scroll timeline without viewport spam and captures pinnedTarget.scrollTrace across relative->fixed sticky transition', async () => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 700 } });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for WS session
    let connected = false;
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('axtape_list_sessions');
      if (((res.payload as { sessions?: unknown[] }).sessions ?? []).length > 0) {
        connected = true;
        break;
      }
      await page.waitForTimeout(100);
    }
    expect(connected).toBe(true);

    // 1. Pick #sticky-bar at scrollY = 0 (position: relative)
    await page.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      const pickBtn = pill?.shadowRoot?.querySelector('button#pick') as HTMLButtonElement | null;
      if (!pickBtn) throw new Error('Missing #pick button');
      pickBtn.click();
    });
    await page.click('#sticky-bar');

    // 2. Scroll through the sticky threshold (0 -> 150 -> 420 -> 780)
    await page.evaluate(() => window.scrollTo(0, 150));
    await page.waitForTimeout(260);
    await page.evaluate(() => window.scrollTo(0, 420));
    await page.waitForTimeout(260);
    await page.evaluate(() => window.scrollTo(0, 780));
    await page.waitForTimeout(260);

    // Verify pill chip displays keyframe counter (> 1)
    const pinLabel = await page.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      return pill?.shadowRoot?.querySelector('#pin-label')?.textContent ?? '';
    });
    expect(pinLabel).toMatch(/^#sticky-bar \(\d+\)$/);

    // 3. Click Send to Agent and verify via axtape_wait_for_tape
    const waitPromise = mcp.callTool('axtape_wait_for_tape', { timeoutMs: 8000 });
    await page.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      const note = pill?.shadowRoot?.querySelector('#note') as HTMLInputElement | null;
      const send = pill?.shadowRoot?.querySelector('#send') as HTMLButtonElement | null;
      if (!note || !send) throw new Error('Missing #note or #send');
      note.value = 'sticky bar jumps at 260px';
      send.click();
    });

    const waited = await waitPromise;
    expect(waited.isError).toBe(false);
    const payload = waited.payload as WaitForTapeResult;
    expect(payload.timedOut).toBe(false);
    if (!payload.timedOut) {
      const tape = payload.tape;
      expect(tape.note).toBe('sticky bar jumps at 260px');

      // Scroll events recorded, viewport spam suppressed
      const scrollEvents = tape.events.filter(e => e.kind === 'scroll');
      expect(scrollEvents.length).toBeGreaterThanOrEqual(2);
      expect(scrollEvents[scrollEvents.length - 1]!.scrollTop).toBe(780);
      const viewportEvents = tape.events.filter(e => e.kind === 'viewport');
      expect(viewportEvents.length).toBeLessThanOrEqual(1);

      // Pinned scrollTrace captured relative -> fixed + .is-stuck transition + HTML comment
      expect(tape.pinnedTarget?.target.selector).toBe('#sticky-bar');
      expect(tape.pinnedTarget?.htmlComments).toContain('START {nodeName=tems:tp, id=901, name=StickySubNav}');
      const trace = tape.pinnedTarget?.scrollTrace ?? [];
      expect(trace.length).toBeGreaterThanOrEqual(3);
      expect(trace[0]!.scrollY).toBe(0);
      expect(trace[0]!.position).toBe('relative');
      expect(trace[0]!.className).toBe('sub-nav');

      const stuckFrame = trace.find(f => f.position === 'fixed' && f.className?.includes('is-stuck'));
      expect(stuckFrame).toBeDefined();
      expect(stuckFrame!.rect[1]).toBe(0);
      expect(trace[trace.length - 1]!.scrollY).toBe(780);
      // Refreshed final styles reflect the current fixed state at Send time
      expect(tape.pinnedTarget?.styles.boxModel.position).toBe('fixed');
    }

    await page.close();
  });
});
