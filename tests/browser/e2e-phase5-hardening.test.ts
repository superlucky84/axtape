import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { bugtapeVitePlugin } from '../../packages/vite/dist/index.js';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import type {
  InspectStylesResult,
  LayoutAuditResult,
  ScrollMapResult,
  SessionInfo,
} from '../../packages/core/dist/index.js';

const STRESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>bugtape Phase 5 Hardening Stress</title>
    <style>
      body { margin: 0; font-family: sans-serif; }
      #wide-banner { width: 520px; height: 24px; background: #fee2e2; }
      #outer-scroll {
        width: 340px;
        height: 160px;
        overflow-y: auto;
        border: 1px solid #cbd5e1;
      }
      #inner-sticky {
        position: sticky;
        top: 0;
        height: 36px;
        background: #0f172a;
        color: #fff;
        z-index: 10;
      }
      .row { height: 50px; padding: 8px; }
      #iso-wrapper {
        isolation: isolate;
        opacity: 0.95;
        transform: translateY(0px);
        padding: 8px;
      }
      #target-card {
        position: relative;
        z-index: 999;
        color: #cbd5e1;
        background: #ffffff;
        padding: 6px;
      }
    </style>
  </head>
  <body>
    <div id="wide-banner">Overflows 390px viewport horizontally</div>
    <div id="outer-scroll">
      <div id="inner-sticky">Nested Sticky Header</div>
      <div class="row">Row 1</div>
      <div class="row">Row 2</div>
      <div class="row">Row 3</div>
      <div class="row">Row 4</div>
      <div class="row">Row 5</div>
    </div>
    <div id="iso-wrapper">
      <button id="target-card" type="button">Low Contrast Card</button>
    </div>
    <div id="shadow-host"></div>
    <script>
      const host = document.getElementById('shadow-host');
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<button>Inside Shadow DOM</button>';
    </script>
  </body>
</html>`;

describe('Phase 5 Hardening E2E: complex DOM (Shadow DOM, nested sticky, transforms, horizontal overflow, SPA nav)', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: BugtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase5-'));
    await writeFile(path.join(tmpDir, 'index.html'), STRESS_HTML, 'utf8');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [bugtapeVitePlugin()],
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    mcp = new BugtapeMcpHandler({ bridgeUrl: baseUrl });

    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('detects horizontal overflow, nested sticky containers, multi-reason stacking contexts, and low contrast without crashing on Shadow DOM or rapid SPA nav', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    let sessionId = '';
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('bugtape_list_sessions');
      if (!res.isError) {
        const list = (res.payload as { sessions: SessionInfo[] }).sessions;
        if (list.length > 0 && list[0]!.viewport.width === 390) {
          sessionId = list[0]!.sessionId;
          break;
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    expect(sessionId).toBeTruthy();

    // Rapid SPA transitions
    await page.evaluate(() => {
      history.pushState({}, '', '/step-1');
      history.pushState({}, '', '/step-2');
      history.pushState({}, '', '/checkout');
    });

    const audit = (await mcp.callTool('bugtape_layout_audit', { sessionId })).payload as LayoutAuditResult;
    expect(audit.horizontalOverflowPx).toBeGreaterThan(100);
    expect(audit.anomalies.some(a => a.code === 'HORIZONTAL_OVERFLOW')).toBe(true);

    const sMap = (await mcp.callTool('bugtape_scroll_map', { sessionId })).payload as ScrollMapResult;
    expect(sMap.containers.some(c => c.target.selector === '#outer-scroll')).toBe(true);
    expect(
      sMap.stickyOverlays.some(o => o.target.selector === '#inner-sticky' && o.position === 'sticky'),
    ).toBe(true);

    const styles = (
      await mcp.callTool('bugtape_inspect_styles', { sessionId, selector: '#target-card' })
    ).payload as InspectStylesResult;
    const iso = styles.stackingContexts.find(s => s.selector === '#iso-wrapper');
    expect(iso).toBeDefined();
    expect(iso!.reasons).toContain('isolation:isolate');
    expect(iso!.reasons).toContain('transform');
    expect(iso!.reasons.some(r => r.startsWith('opacity:'))).toBe(true);
    // Low contrast gray-on-white button
    expect(styles.typography.contrastRatio).not.toBeNull();
    expect(styles.typography.contrastRatio!).toBeLessThan(2.5);

    await context.close();
  });
});
