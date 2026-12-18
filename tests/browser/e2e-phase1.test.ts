import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { build as viteBuild, createServer as createViteServer, type ViteDevServer } from 'vite';
import { bugtapeVitePlugin } from '../../packages/vite/dist/index.js';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import type {
  ActAndTraceResult,
  BugTapeV1,
  InspectStylesResult,
  LayoutAuditResult,
  ScrollMapResult,
  SessionInfo,
} from '../../packages/core/dist/index.js';

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>bugtape Phase 1 Fixture</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; font-family: sans-serif; background: #ffffff; color: #111111; }
      #flex-row {
        display: flex;
        width: 240px;
        gap: 8px;
        padding: 12px;
        background: #f1f5f9;
      }
      #stack-trap {
        position: relative;
        z-index: 1;
        transform: translateZ(0);
        overflow: hidden;
        width: 140px;
        height: 44px;
        background: #ffffff;
      }
      #clipped-btn {
        width: 240px;
        height: 40px;
        color: #1e293b;
        background: #e2e8f0;
        border: 1px solid #94a3b8;
      }
      #order-list {
        width: 300px;
        height: 120px;
        overflow-y: auto;
        border: 1px solid #cbd5e1;
        margin: 12px;
      }
      .order-item { height: 48px; padding: 8px; border-bottom: 1px solid #e2e8f0; }
      #pay-btn {
        position: fixed;
        bottom: 0;
        left: 0;
        width: 220px;
        height: 52px;
        z-index: 5;
      }
      #sticky-banner {
        position: fixed;
        bottom: 0;
        left: 0;
        width: 100%;
        height: 60px;
        z-index: 20;
        background: rgba(15, 23, 42, 0.95);
        color: #ffffff;
      }
    </style>
  </head>
  <body>
    <main>
      <div id="flex-row">
        <div id="stack-trap">
          <button id="clipped-btn" data-testid="clipped-cta" type="button">Long Clipped Button Label</button>
        </div>
      </div>

      <div style="padding: 12px; display: flex; gap: 8px;">
        <button id="apply-coupon" type="button">Apply Coupon</button>
        <button id="dead-btn" type="button">Broken Button</button>
        <span id="coupon-status">none</span>
      </div>

      <section id="order-list" aria-label="Order items">
        <div class="order-item">Item 1</div>
        <div class="order-item">Item 2</div>
        <div class="order-item">Item 3</div>
        <div class="order-item">Item 4</div>
        <div class="order-item">Item 5</div>
      </section>

      <button id="pay-btn" type="button">Pay Now</button>
      <div id="sticky-banner">Promo Banner Occluding Pay Button</div>
    </main>
    <script type="module" src="/main.js"></script>
  </body>
</html>`;

const FIXTURE_JS = `
document.getElementById('apply-coupon')?.addEventListener('click', () => {
  const status = document.getElementById('coupon-status');
  if (status) status.textContent = 'APPLIED_20';
});
`;

describe('Phase 1 E2E: Vite dev bridge + real Chrome + MCP tools + 0B prod build', () => {
  let tmpDir: string;
  let tapesDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: BugtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase1-'));
    tapesDir = path.join(tmpDir, '.bugtape', 'tapes');
    await writeFile(path.join(tmpDir, 'index.html'), FIXTURE_HTML, 'utf8');
    await writeFile(path.join(tmpDir, 'main.js'), FIXTURE_JS, 'utf8');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [bugtapeVitePlugin({ tapesDir })],
    });
    await viteServer.listen();

    const address = viteServer.httpServer?.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind Vite dev server port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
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
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('connects live Chrome session and runs all 7 MCP tools end-to-end', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // Wait for browser WebSocket hello to register session in bridge
    let sessions: SessionInfo[] = [];
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('bugtape_list_sessions');
      if (!res.isError) {
        sessions = (res.payload as { sessions: SessionInfo[] }).sessions;
        if (sessions.length > 0 && sessions[0]!.viewport.width === 390) break;
      }
      await new Promise(r => setTimeout(r, 100));
    }

    expect(sessions.length).toBe(1);
    expect(sessions[0]!.viewport.width).toBe(390);
    const sessionId = sessions[0]!.sessionId;

    // 1. layoutAudit: detects CLICK_OCCLUDED (#pay-btn covered by #sticky-banner) & CLIPPED_INTERACTIVE
    const auditRes = await mcp.callTool('bugtape_layout_audit', { sessionId });
    expect(auditRes.isError).toBe(false);
    const audit = auditRes.payload as LayoutAuditResult;
    const occluded = audit.anomalies.find(
      a => a.code === 'CLICK_OCCLUDED' && a.target?.selector === '#pay-btn',
    );
    expect(occluded).toBeDefined();
    expect(occluded?.blocker?.selector).toBe('#sticky-banner');

    const clipped = audit.anomalies.find(
      a => a.code === 'CLIPPED_INTERACTIVE' && a.target?.selector === '[data-testid="clipped-cta"]',
    );
    expect(clipped).toBeDefined();

    // 2. scrollMap: detects nested #order-list container and #sticky-banner fixed overlay
    const scrollRes = await mcp.callTool('bugtape_scroll_map', { sessionId });
    expect(scrollRes.isError).toBe(false);
    const sMap = scrollRes.payload as ScrollMapResult;
    expect(sMap.containers.some(c => c.target.selector === '#order-list')).toBe(true);
    expect(sMap.stickyOverlays.some(o => o.target.selector === '#sticky-banner')).toBe(true);

    // 3. inspectStyles (CSS X-ray): detects flex ancestor, stacking context creator, clipping, and contrast
    const styleRes = await mcp.callTool('bugtape_inspect_styles', {
      sessionId,
      selector: '[data-testid="clipped-cta"]',
    });
    expect(styleRes.isError).toBe(false);
    const styles = styleRes.payload as InspectStylesResult;
    expect(styles.flexGridChain.some(f => f.selector === '#flex-row' && f.display === 'flex')).toBe(true);
    const trap = styles.stackingContexts.find(s => s.selector === '#stack-trap');
    expect(trap).toBeDefined();
    expect(trap!.reasons.some(r => r.includes('transform'))).toBe(true);
    expect(trap!.reasons.some(r => r.includes('z-index:1'))).toBe(true);
    expect(styles.clippingAncestors.some(c => c.selector === '#stack-trap' && c.clippedPx.right > 50)).toBe(
      true,
    );
    expect(styles.typography.contrastRatio).toBeGreaterThan(7);

    // Self-repairable error on missing selector
    const missingStyleRes = await mcp.callTool('bugtape_inspect_styles', {
      sessionId,
      selector: '#nonexistent-btn',
    });
    expect(missingStyleRes.isError).toBe(true);
    const missingErr = (missingStyleRes.payload as { error: { code: string; candidates?: string[] } }).error;
    expect(missingErr.code).toBe('TARGET_NOT_FOUND');
    expect(missingErr.candidates?.length).toBeGreaterThan(0);

    // 4. actAndTrace: occluded click vs dead click vs working click
    const occludedClick = (
      await mcp.callTool('bugtape_act_and_trace', {
        sessionId,
        action: 'click',
        selector: '#pay-btn',
      })
    ).payload as ActAndTraceResult;
    expect(occludedClick.ok).toBe(false);
    expect(occludedClick.occludedBy?.selector).toBe('#sticky-banner');

    const deadClick = (
      await mcp.callTool('bugtape_act_and_trace', {
        sessionId,
        action: 'click',
        selector: '#dead-btn',
      })
    ).payload as ActAndTraceResult;
    expect(deadClick.deadClick).toBe(true);
    expect(deadClick.anomalies.some(a => a.code === 'DEAD_CLICK')).toBe(true);

    const goodClick = (
      await mcp.callTool('bugtape_act_and_trace', {
        sessionId,
        action: 'click',
        selector: '#apply-coupon',
      })
    ).payload as ActAndTraceResult;
    expect(goodClick.ok).toBe(true);
    expect(goodClick.deadClick).toBe(false);
    expect(goodClick.effect.domMutations).toBeGreaterThan(0);

    // 5. Human clicks "Send to Agent" inside <bugtape-pill> Shadow DOM -> MCP fetches pushed tape
    await page.locator('bugtape-pill >> #send').click();
    await new Promise(r => setTimeout(r, 150));

    const tapeRes = await mcp.callTool('bugtape_get_latest_tape', { sessionId });
    expect(tapeRes.isError).toBe(false);
    const tape = tapeRes.payload as BugTapeV1;
    expect(tape.schema).toBe('bugtape@1');
    expect(tape.anomalies.some(a => a.code === 'CLICK_OCCLUDED')).toBe(true);

    // 6. Save tape via MCP and verify on-disk bugtape@1 JSON
    const saveRes = await mcp.callTool('bugtape_save_tape', {
      sessionId,
      filename: 'phase1-check.json',
    });
    expect(saveRes.isError).toBe(false);
    const saved = saveRes.payload as { filePath: string; tapeId: string; byteLength: number };
    const diskTape = JSON.parse(await readFile(saved.filePath, 'utf8')) as BugTapeV1;
    expect(diskTape.schema).toBe('bugtape@1');
    expect(diskTape.id).toBe(saved.tapeId);

    await context.close();
  });

  it('emits 0 bytes of bugtape dev runtime in production vite build', async () => {
    const outDir = path.join(tmpDir, 'dist-prod');
    await viteBuild({
      root: tmpDir,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
      plugins: [bugtapeVitePlugin({ tapesDir })],
    });

    const walk = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) files.push(...(await walk(full)));
        else files.push(full);
      }
      return files;
    };

    const builtFiles = await walk(outDir);
    expect(builtFiles.length).toBeGreaterThan(0);
    for (const file of builtFiles) {
      const content = await readFile(file, 'utf8');
      expect(content).not.toContain('__BUGTAPE');
      expect(content).not.toContain('bugtape-pill');
      expect(content).not.toContain('/__bugtape');
    }
  });
});
