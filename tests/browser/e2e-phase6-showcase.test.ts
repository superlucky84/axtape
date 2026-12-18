import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { replayTape } from '../../packages/repro/dist/index.js';
import type {
  ActAndTraceResult,
  BugTapeV1,
  InspectStylesResult,
  LayoutAuditResult,
  SessionInfo,
} from '../../packages/core/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

describe('Phase 6 E2E: Flagship React 19 Checkout Demo — full loop + token-efficiency proof', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: BugtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase6-'));
    const demoRoot = path.resolve(process.cwd(), 'examples/react-checkout-demo');

    viteServer = await createViteServer({
      root: demoRoot,
      configFile: path.join(demoRoot, 'vite.config.ts'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind React demo Vite port');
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

  it('diagnoses all 3 bugs in the React 19 demo, proves compact token budget, and passes repro REPRODUCED -> FIXED + exported spec', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for React render + bugtape WS session
    await page.waitForSelector('[data-testid="checkout-submit"]');
    let sessionId = '';
    for (let i = 0; i < 40; i++) {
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

    // Bug 1 + Bug 2 detected in 1 layoutAudit call
    const audit = (await mcp.callTool('bugtape_layout_audit', { sessionId })).payload as LayoutAuditResult;
    expect(
      audit.anomalies.some(
        a =>
          a.code === 'CLICK_OCCLUDED' &&
          a.target?.selector === '[data-testid="checkout-submit"]' &&
          a.blocker?.selector === '#sticky-promo',
      ),
    ).toBe(true);
    expect(
      audit.anomalies.some(
        a => a.code === 'CLIPPED_INTERACTIVE' && a.target?.selector === '[data-testid="apply-discount"]',
      ),
    ).toBe(true);

    // CSS X-ray pinpoints #coupon-card transform + overflow:hidden clipping
    const styles = (
      await mcp.callTool('bugtape_inspect_styles', {
        sessionId,
        selector: '[data-testid="apply-discount"]',
      })
    ).payload as InspectStylesResult;
    expect(styles.clippingAncestors.some(c => c.selector === '#coupon-card')).toBe(true);
    expect(styles.stackingContexts.some(s => s.selector === '#coupon-card' && s.reasons.includes('transform'))).toBe(
      true,
    );

    // Bug 3: Express Pay dead click
    const dead = (
      await mcp.callTool('bugtape_act_and_trace', {
        sessionId,
        action: 'click',
        selector: '#express-pay',
      })
    ).payload as ActAndTraceResult;
    expect(dead.deadClick).toBe(true);

    // Human clicks "Send to Agent" inside <bugtape-pill>
    await page.locator('bugtape-pill >> #send').click();
    await new Promise(r => setTimeout(r, 150));

    const tape = (await mcp.callTool('bugtape_get_latest_tape', { sessionId })).payload as BugTapeV1;
    expect(tape.schema).toBe('bugtape@1');

    // Token efficiency comparison vs raw HTML + inline styles dump
    const rawHtmlLen = await page.evaluate(() => document.documentElement.outerHTML.length);
    const auditJsonLen = JSON.stringify(audit).length;
    const tapeJsonLen = JSON.stringify(tape).length;
    const estAuditTokens = Math.ceil(auditJsonLen / 4);
    const estTapeTokens = Math.ceil(tapeJsonLen / 4);
    const estRawDomTokens = Math.ceil(rawHtmlLen / 4);
    console.log(
      `[bugtape benchmark] rawDOM=${estRawDomTokens} tok | layoutAudit=${estAuditTokens} tok | fullTape=${estTapeTokens} tok`,
    );
    expect(estAuditTokens).toBeLessThan(600);
    expect(estTapeTokens).toBeLessThan(900);

    // Verify path traversal outside .bugtape/tapes is rejected
    const escapeAttempt = await mcp.callTool('bugtape_save_tape', {
      sessionId,
      dir: tmpDir,
      filename: 'escape.json',
    });
    expect(escapeAttempt.isError).toBe(true);

    // Persist tape via MCP inside default .bugtape/tapes -> replay against buggy vs fixed React demo
    const saved = (
      await mcp.callTool('bugtape_save_tape', {
        sessionId,
        filename: 'react-checkout-e2e.json',
      })
    ).payload as { filePath: string };

    await context.close();

    try {
      const screenshotPath = path.join(tmpDir, 'react-buggy.png');
      const reproBuggy = await replayTape(saved.filePath, {
        url: baseUrl,
        screenshotPath,
      });
      expect(reproBuggy.status).toBe('REPRODUCED');
      const png = await readFile(screenshotPath);
      expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');

      const exportTestPath = path.join(tmpDir, 'react-checkout.spec.ts');
      const reproFixed = await replayTape(saved.filePath, {
        url: `${baseUrl}/?mode=fixed`,
        exportTestPath,
      });
      expect(reproFixed.status).toBe('FIXED');
      const spec = await readFile(exportTestPath, 'utf8');
      expect(spec).toContain('[data-testid="checkout-submit"]');
    } finally {
      await rm(saved.filePath, { force: true });
    }
  });
});
