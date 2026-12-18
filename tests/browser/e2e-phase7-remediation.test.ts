import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { bugtapeVitePlugin } from '../../packages/vite/dist/index.js';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { replayTape } from '../../packages/repro/dist/index.js';
import type { BugTapeV1, LayoutAuditResult, SessionInfo } from '../../packages/core/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';

const REMEDIATION_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>bugtape Phase 7 Remediation Fixture</title>
    <style>
      body { margin: 0; font-family: sans-serif; padding: 12px; }
      #scrollable-list {
        width: 260px;
        height: 100px;
        overflow-y: auto;
        border: 1px solid #cbd5e1;
      }
      .list-btn { display: block; width: 200px; height: 48px; margin: 4px 0; }
      #hard-clip-box {
        width: 100px;
        height: 44px;
        overflow: hidden;
        border: 1px solid #ef4444;
      }
      #hard-clipped-btn { width: 220px; height: 36px; }
    </style>
  </head>
  <body>
    <div id="scrollable-list">
      <button id="scroll-btn-1" class="list-btn" type="button">Item 1</button>
      <button id="scroll-btn-2" class="list-btn" type="button">Item 2</button>
      <button id="scroll-btn-3" class="list-btn" type="button">Item 3</button>
    </div>
    <div id="hard-clip-box">
      <button id="hard-clipped-btn" type="button">Hard Clipped Button</button>
    </div>
    <button id="concurrent-btn" type="button">Concurrent Click</button>
    <span id="click-count">0</span>
    <script>
      let n = 0;
      document.getElementById('concurrent-btn').addEventListener('click', () => {
        n++;
        document.getElementById('click-count').textContent = String(n);
      });
    </script>
  </body>
</html>`;

describe('Phase 7 E2E Remediation: QR token scrubbing, scrollable false-positive fix, concurrent actAndTrace, and repro clipping/keyboard verification', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let reproServer: http.Server;
  let browser: Browser;
  let viteUrl: string;
  let reproUrl: string;
  let mcp: BugtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase7-'));
    await writeFile(path.join(tmpDir, 'index.html'), REMEDIATION_HTML, 'utf8');

    viteServer = await createViteServer({
      root: tmpDir,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        bugtapeVitePlugin({
          remote: true,
          lanHost: '127.0.0.1',
          requireTokenAlways: true,
          printQr: false,
        }),
      ],
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind Vite port');
    viteUrl = `http://127.0.0.1:${addr.port}`;
    mcp = new BugtapeMcpHandler({ bridgeUrl: viteUrl });

    // Standalone HTTP server for repro clipping & keyboard tests
    reproServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/clip-fixed') {
        res.end(
          `<!doctype html><html><body style="margin:0"><div style="width:260px;overflow:visible"><button id="hard-clipped-btn" style="width:220px;height:36px">OK</button></div></body></html>`,
        );
        return;
      }
      if (req.url === '/kb-buggy') {
        res.end(
          `<!doctype html><html><body style="margin:0"><div style="height:620px"></div><input id="kb-input" style="height:44px;width:240px" /></body></html>`,
        );
        return;
      }
      res.end(REMEDIATION_HTML);
    });
    await new Promise<void>(resolve => reproServer.listen(0, '127.0.0.1', () => resolve()));
    const rAddr = reproServer.address() as { port: number };
    reproUrl = `http://127.0.0.1:${rAddr.port}`;

    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    await new Promise<void>(resolve => reproServer?.close(() => resolve()));
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it('scrubs QR token from window.location, preserves pairing across reload, ignores scrollable-list clipping, and survives concurrent actAndTrace', async () => {
    const pairing = (await (await fetch(`${viteUrl}/__bugtape/pairing`)).json()) as {
      url: string;
      token: string;
    };

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(pairing.url, { waitUntil: 'networkidle' });

    // 1. Token scrubbed from URL address bar and stored in sessionStorage
    const urlAfterInit = page.url();
    expect(urlAfterInit).not.toContain('__bugtape_token');
    const storedToken = await page.evaluate(() => window.sessionStorage.getItem('__bugtape_token'));
    expect(storedToken).toBe(pairing.token);

    // Wait for session registration
    let sessionId = '';
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('bugtape_list_sessions');
      const list = (res.payload as { sessions: SessionInfo[] }).sessions ?? [];
      if (list.length > 0 && list[0]!.viewport.width === 390) {
        sessionId = list[0]!.sessionId;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    expect(sessionId).toBeTruthy();

    // 2. Reload without query param -> still reconnects using sessionStorage token!
    await page.reload({ waitUntil: 'networkidle' });
    let reconnectedId = '';
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('bugtape_list_sessions');
      const list = (res.payload as { sessions: SessionInfo[] }).sessions ?? [];
      if (list.length > 0 && list[0]!.viewport.width === 390) {
        reconnectedId = list[0]!.sessionId;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    expect(reconnectedId).toBeTruthy();

    // 3. layoutAudit flags #hard-clipped-btn (overflow:hidden) but NOT #scroll-btn-2 (scrollable list)
    const audit = (await mcp.callTool('bugtape_layout_audit', { sessionId: reconnectedId }))
      .payload as LayoutAuditResult;
    expect(
      audit.anomalies.some(a => a.code === 'CLIPPED_INTERACTIVE' && a.target?.selector === '#hard-clipped-btn'),
    ).toBe(true);
    expect(
      audit.anomalies.some(a => a.code === 'CLIPPED_INTERACTIVE' && a.target?.selector === '#scroll-btn-2'),
    ).toBe(false);

    // 4. Overlapping concurrent actAndTrace calls leave window.fetch intact (no clobbering)
    const fetchBefore = await page.evaluate(() => {
      (window as unknown as { __origFetchRef: unknown }).__origFetchRef = window.fetch;
      return typeof window.fetch;
    });
    expect(fetchBefore).toBe('function');

    await Promise.all([
      mcp.callTool('bugtape_act_and_trace', { sessionId: reconnectedId, action: 'click', selector: '#concurrent-btn', settleMs: 120 }),
      mcp.callTool('bugtape_act_and_trace', { sessionId: reconnectedId, action: 'click', selector: '#concurrent-btn', settleMs: 60 }),
    ]);

    const fetchRestored = await page.evaluate(
      () => window.fetch === (window as unknown as { __origFetchRef: unknown }).__origFetchRef,
    );
    expect(fetchRestored).toBe(true);

    await context.close();
  });

  it('repro accurately verifies CLIPPED_INTERACTIVE and FOCUSED_INPUT_HIDDEN_BY_KEYBOARD without false-negative FIXED', async () => {
    const clipTape: BugTapeV1 = {
      schema: 'bugtape@1',
      id: 'bt_clip_only',
      createdAt: '2026-12-18T00:00:00.000Z',
      source: 'dev-live',
      env: { url: reproUrl, userAgentFamily: 'Chrome 130', viewport: { width: 390, height: 844, dpr: 1 } },
      events: [],
      anomalies: [
        {
          code: 'CLIPPED_INTERACTIVE',
          severity: 'warn',
          target: { selector: '#hard-clipped-btn', tag: 'button' },
          detail: '#hard-clipped-btn clipped by #hard-clip-box',
        },
      ],
    };

    const buggyClip = await replayTape(clipTape, { url: reproUrl });
    expect(buggyClip.status).toBe('REPRODUCED');
    expect(buggyClip.observedAnomalyCodes).toContain('CLIPPED_INTERACTIVE');

    const fixedClip = await replayTape(clipTape, { url: `${reproUrl}/clip-fixed` });
    expect(fixedClip.status).toBe('FIXED');

    const kbTape: BugTapeV1 = {
      schema: 'bugtape@1',
      id: 'bt_kb_only',
      createdAt: '2026-12-18T00:00:00.000Z',
      source: 'dev-remote-qr',
      env: {
        url: `${reproUrl}/kb-buggy`,
        userAgentFamily: 'iOS WebView 18',
        viewport: { width: 390, height: 844, dpr: 3 },
        visualViewport: { width: 390, height: 500, offsetTop: 0, scale: 1, keyboardInsetPx: 344 },
      },
      events: [{ t: 50, kind: 'viewport', visualHeight: 500, keyboardInsetPx: 344, focusedOccluded: true }],
      anomalies: [
        {
          code: 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
          severity: 'error',
          target: { selector: '#kb-input', tag: 'input' },
          detail: '#kb-input hidden below keyboard',
        },
      ],
    };

    const buggyKb = await replayTape(kbTape, { url: `${reproUrl}/kb-buggy` });
    expect(buggyKb.status).toBe('REPRODUCED');
    expect(buggyKb.observedAnomalyCodes).toContain('FOCUSED_INPUT_HIDDEN_BY_KEYBOARD');
  });
});
