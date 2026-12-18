import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { bugtapeVitePlugin } from '../../packages/vite/dist/index.js';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { resolveChromeExecutable } from './chrome-path.js';
import type { BugTapeV1, LayoutAuditResult, SessionInfo } from '../../packages/core/dist/index.js';

const MOBILE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>bugtape Mobile WebView Fixture</title>
    <style>
      body { margin: 0; font-family: sans-serif; height: 900px; }
      .spacer { height: 640px; padding: 16px; }
      #bottom-form { padding: 16px; }
      #card-input { width: 100%; height: 44px; font-size: 16px; }
    </style>
  </head>
  <body>
    <div class="spacer">Checkout Summary</div>
    <form id="bottom-form">
      <input id="card-input" type="text" placeholder="Card number" />
    </form>
  </body>
</html>`;

describe('Phase 2 E2E: QR token pairing + iOS WebView visualViewport keyboard occlusion', () => {
  let tmpDir: string;
  let viteServer: ViteDevServer;
  let browser: Browser;
  let baseUrl: string;
  let mcp: BugtapeMcpHandler;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-phase2-'));
    await writeFile(path.join(tmpDir, 'index.html'), MOBILE_HTML, 'utf8');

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

  it('connects via QR pairing token and detects FOCUSED_INPUT_HIDDEN_BY_KEYBOARD on visualViewport shrink', async () => {
    // 1. Fetch ephemeral QR pairing URL from local control endpoint
    const pairingRes = await fetch(`${baseUrl}/__bugtape/pairing`);
    expect(pairingRes.ok).toBe(true);
    const pairing = (await pairingRes.json()) as { url: string; token: string; qrAscii: string };
    expect(pairing.url).toContain('__bugtape_token=');
    expect(pairing.qrAscii.length).toBeGreaterThan(40);

    // 2. Launch simulated iOS In-App WebView mobile context
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 11.0',
    });
    const page = await context.newPage();

    // Inject a controllable mock visualViewport to simulate iOS soft keyboard opening
    await page.addInitScript(() => {
      const listeners = new Map<string, Set<EventListener>>();
      const mockVv = {
        width: 390,
        height: 844,
        offsetTop: 0,
        offsetLeft: 0,
        scale: 1,
        addEventListener(type: string, fn: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
        __shrinkForKeyboard(newHeight: number) {
          this.height = newHeight;
          for (const fn of listeners.get('resize') ?? []) {
            fn(new Event('resize'));
          }
        },
      };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        get: () => mockVv,
      });
    });

    await page.goto(pairing.url, { waitUntil: 'networkidle' });

    // Wait for QR-paired session to appear in MCP
    let sessions: SessionInfo[] = [];
    for (let i = 0; i < 30; i++) {
      const res = await mcp.callTool('bugtape_list_sessions');
      if (!res.isError) {
        sessions = (res.payload as { sessions: SessionInfo[] }).sessions;
        if (sessions.length > 0 && sessions[0]!.userAgentFamily.startsWith('iOS WebView')) break;
      }
      await new Promise(r => setTimeout(r, 100));
    }

    expect(sessions.length).toBe(1);
    expect(sessions[0]!.source).toBe('dev-remote-qr');
    expect(sessions[0]!.userAgentFamily).toBe('iOS WebView 18');

    const sessionId = sessions[0]!.sessionId;

    // 3. Focus bottom input and shrink visualViewport (simulating 344px iOS soft keyboard)
    await page.locator('#card-input').focus();
    await page.evaluate(() => {
      (window.visualViewport as unknown as { __shrinkForKeyboard: (h: number) => void }).__shrinkForKeyboard(500);
    });

    // 4. layoutAudit via MCP detects FOCUSED_INPUT_HIDDEN_BY_KEYBOARD
    const auditRes = await mcp.callTool('bugtape_layout_audit', { sessionId });
    expect(auditRes.isError).toBe(false);
    const audit = auditRes.payload as LayoutAuditResult;
    expect(audit.viewport.keyboardInsetPx).toBe(344);
    const kbAnomaly = audit.anomalies.find(
      a => a.code === 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD' && a.target?.selector === '#card-input',
    );
    expect(kbAnomaly).toBeDefined();

    // 5. Live tape also includes viewport event + anomaly with source='dev-remote-qr'
    const tapeRes = await mcp.callTool('bugtape_get_latest_tape', { sessionId, live: true });
    expect(tapeRes.isError).toBe(false);
    const tape = tapeRes.payload as BugTapeV1;
    expect(tape.source).toBe('dev-remote-qr');
    expect(tape.env.visualViewport?.keyboardInsetPx).toBe(344);
    expect(tape.events.some(e => e.kind === 'viewport' && e.focusedOccluded === true)).toBe(true);

    await context.close();
  });
});
