import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Worker } from 'playwright-core';
import { AxtapeBridge, type WaitForTapeResult } from '../../dist/bridge/index.js';
import type { AxTapeV1, InspectStylesResult, LayoutAuditResult } from '../../dist/core/index.js';
import { AxtapeMcpHandler } from '../../dist/mcp/index.js';
import { resolveExtensionBrowserExecutable } from './chrome-path.js';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Zero-Install Strict CSP Test Page</title>
    <link rel="stylesheet" href="/assets/app.css?v=2026&token=secret_css_tok" />
  </head>
  <body>
    <header id="sticky-bar" style="position:fixed;top:0;left:0;right:0;height:60px;z-index:20;background:#111;color:#fff;">
      Sticky Header
    </header>
    <main style="padding-top:12px;">
      <button id="occluded-btn" type="button" style="position:relative;z-index:1;height:40px;">Hidden Under Header</button>
      <!-- START {nodeName=tems:tp, id=750, name=Sample} -->
      <section id="hero-section" style="margin-top:80px;display:flex;gap:12px;padding:16px;">
        <!-- START {nodeName=tems:cp, id=101, name=HeroCard} -->
        <div id="hero-card" style="padding:12px;background:#f8fafc;">
          <button id="hero-cta" type="button" style="padding:8px 16px;color:rgb(15,23,42);background:rgb(255,255,255);">
            Subscribe Now
          </button>
        </div>
        <!-- END {nodeName=tems:cp, id=101} -->
      </section>
      <!-- END {nodeName=tems:tp, id=750} -->
    </main>
    <script src="/assets/app.js?v=2026&token=secret_js_tok"></script>
  </body>
</html>`;

const APP_JS = `
window.__APP_LOADED__ = true;
window.__HERO_POINTERDOWN_COUNT__ = 0;
document.getElementById('hero-cta')?.addEventListener('pointerdown', () => {
  window.__HERO_POINTERDOWN_COUNT__++;
});
if (new URLSearchParams(window.location.search).get('earlyError') === '1') {
  window.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      throw new Error('early_startup_boom_v03');
    }, 10);
  });
}
`;

const APP_CSS = `body { margin: 0; font-family: sans-serif; }`;

describe('Phase 14 E2E: Zero-install MV3 Chrome Extension under strict CSP, Element Pin & document_start Auto-Attach', () => {
  let tmpRoot: string;
  let extCopyDir: string;
  let userDataDir: string;
  let appServer: http.Server;
  let appBaseUrl: string;
  let bridge: AxtapeBridge;
  let bridgePort: number;
  let mcp: AxtapeMcpHandler;
  let context: BrowserContext;
  let serviceWorker: Worker;

  beforeAll(async () => {
    tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'axtape-ext-e2e-')));
    extCopyDir = path.join(tmpRoot, 'extension');
    userDataDir = path.join(tmpRoot, 'chrome-profile');

    // Copy built dist/extension/ and grant loopback test host permission ONLY in the temporary copy
    // so headless Chrome can execute scripting APIs without a native OS permission dialog.
    const distExtDir = path.resolve(process.cwd(), 'dist/extension');
    await cp(distExtDir, extCopyDir, { recursive: true });
    const manifestPath = path.join(extCopyDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      host_permissions?: string[];
      optional_host_permissions?: string[];
    };
    // Verify real dist/extension has zero install-time host_permissions
    expect(manifest.host_permissions).toBeUndefined();
    manifest.host_permissions = ['http://127.0.0.1/*'];
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // Start standalone AxtapeBridge on ephemeral loopback port
    bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0, lan: false });
    const bound = await bridge.listen(0, '127.0.0.1');
    bridgePort = bound.port;
    mcp = new AxtapeMcpHandler({ bridgeUrl: bound.baseUrl });

    // Start strict-CSP target page server (ZERO @axtape/core code or dependencies)
    appServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/assets/app.js') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.end(APP_JS);
        return;
      }
      if (reqUrl.pathname === '/assets/app.css') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.end(APP_CSS);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      // Strict CSP completely blocks page-level WebSocket / fetch connections!
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
      );
      res.end(PAGE_HTML);
    });
    await new Promise<void>(resolve => appServer.listen(0, '127.0.0.1', () => resolve()));
    const appAddr = appServer.address() as { port: number };
    appBaseUrl = `http://127.0.0.1:${appAddr.port}`;

    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath: resolveExtensionBrowserExecutable(),
      headless: false,
      args: [
        '--headless=new',
        `--disable-extensions-except=${extCopyDir}`,
        `--load-extension=${extCopyDir}`,
        '--no-sandbox',
        '--disable-gpu',
      ],
    });

    const existingWorkers = context.serviceWorkers();
    serviceWorker = existingWorkers[0] ?? (await context.waitForEvent('serviceworker'));
  });

  afterAll(async () => {
    await context?.close();
    await bridge?.close();
    await new Promise<void>(resolve => appServer?.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('attaches under strict CSP (connect-src none), runs MCP probes, pins element with HTML comments/resources, and auto-attaches at document_start across reloads', async () => {
    const extId = new URL(serviceWorker.url()).host;
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/popup.html`);

    // Helper to invoke extension background RPC via popupPage (real chrome.runtime.sendMessage!)
    const callBg = <T = Record<string, unknown>>(message: Record<string, unknown>): Promise<T> =>
      popupPage.evaluate(msg => chrome.runtime.sendMessage(msg), message) as Promise<T>;

    // 1. Point extension to our ephemeral loopback bridge port
    const portRes = await callBg<{ ok: boolean; health: { ok: boolean; port: number } }>({
      type: 'set_bridge_port',
      port: bridgePort,
    });
    expect(portRes.ok).toBe(true);
    expect(portRes.health.ok).toBe(true);
    expect(portRes.health.port).toBe(bridgePort);

    // 2. Open strict-CSP page with ZERO @axtape/core installed
    const targetPage = await context.newPage();
    await targetPage.setViewportSize({ width: 1024, height: 700 });
    await targetPage.goto(appBaseUrl, { waitUntil: 'networkidle' });

    const tabId = await popupPage.evaluate(async urlPrefix => {
      const tabs = await chrome.tabs.query({});
      const found = tabs.find(t => t.url?.startsWith(urlPrefix));
      return found?.id ?? null;
    }, appBaseUrl);
    expect(typeof tabId).toBe('number');

    // 3. On-demand attach via background (bypasses strict CSP connect-src 'none')
    const attachRes = await callBg<{ ok: boolean }>({ type: 'attach_tab', tabId });
    expect(attachRes.ok).toBe(true);

    // Wait for session to register on bridge with source = 'dev-extension'
    let sessionId = '';
    for (let i = 0; i < 40; i++) {
      const listRes = await mcp.callTool('axtape_list_sessions');
      const sessions = (listRes.payload as { sessions?: Array<{ sessionId: string; source: string }> }).sessions ?? [];
      if (sessions.length > 0) {
        expect(sessions[0]!.source).toBe('dev-extension');
        sessionId = sessions[0]!.sessionId;
        break;
      }
      await targetPage.waitForTimeout(100);
    }
    expect(sessionId).toBeTruthy();

    // 4. Full MCP roundtrip: layout_audit & inspect_styles across extension relay
    const auditRes = await mcp.callTool('axtape_layout_audit', { sessionId });
    expect(auditRes.isError).toBe(false);
    const audit = auditRes.payload as LayoutAuditResult;
    expect(audit.anomalies.some(a => a.code === 'CLICK_OCCLUDED' && a.target?.selector === '#occluded-btn')).toBe(true);

    const stylesRes = await mcp.callTool('axtape_inspect_styles', { sessionId, selector: '#hero-cta' });
    expect(stylesRes.isError).toBe(false);
    const styles = stylesRes.payload as InspectStylesResult;
    expect(styles.target.selector).toBe('#hero-cta');
    expect(styles.flexGridChain.some(f => f.selector === '#hero-section' && f.display === 'flex')).toBe(true);

    // 5. Interactive Pick mode -> pin #hero-cta -> add 1-line note -> Send to Agent -> axtape_wait_for_tape
    const waitPromise = mcp.callTool('axtape_wait_for_tape', { timeoutMs: 8000 });

    // Enter Pick mode via <axtape-pill> #pick button
    await targetPage.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      const pickBtn = pill?.shadowRoot?.querySelector('button#pick') as HTMLButtonElement | null;
      if (!pickBtn) throw new Error('Expected #pick button in <axtape-pill>');
      pickBtn.click();
    });

    // Click #hero-cta on the page while in Pick mode (W-3: must not leak pointerdown or LiveObserver click)
    await targetPage.click('#hero-cta');
    const leakedPointerDown = await targetPage.evaluate(
      () => (window as unknown as { __HERO_POINTERDOWN_COUNT__?: number }).__HERO_POINTERDOWN_COUNT__ ?? 0,
    );
    expect(leakedPointerDown).toBe(0);

    // Verify pin chip & Copy Pin appeared, enter note, and click Send to Agent
    const chipText = await targetPage.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      const root = pill?.shadowRoot;
      const chip = root?.querySelector('#pin-chip');
      const label = root?.querySelector('#pin-label')?.textContent ?? '';
      const copyBtn = root?.querySelector('#copy-pin');
      const noteInput = root?.querySelector('#note') as HTMLInputElement | null;
      const sendBtn = root?.querySelector('#send') as HTMLButtonElement | null;
      if (!chip?.classList.contains('visible')) throw new Error('Expected #pin-chip visible');
      if (!copyBtn?.classList.contains('visible')) throw new Error('Expected #copy-pin visible');
      if (!noteInput || !sendBtn) throw new Error('Missing #note or #send');
      noteInput.value = 'hero CTA alignment broken';
      sendBtn.click();
      return label;
    });
    expect(chipText).toBe('#hero-cta');

    const waited = await waitPromise;
    expect(waited.isError).toBe(false);
    const waitPayload = waited.payload as WaitForTapeResult;
    expect(waitPayload.timedOut).toBe(false);
    if (!waitPayload.timedOut) {
      const tape = waitPayload.tape;
      expect(tape.source).toBe('dev-extension');
      expect(tape.note).toBe('hero CTA alignment broken');
      expect(tape.pinnedTarget?.target.selector).toBe('#hero-cta');
      expect(tape.pinnedTarget?.styles.target.selector).toBe('#hero-cta');
      expect(tape.pinnedTarget?.htmlComments).toEqual(
        expect.arrayContaining([
          'START {nodeName=tems:cp, id=101, name=HeroCard}',
          'START {nodeName=tems:tp, id=750, name=Sample}',
        ]),
      );
      expect(tape.pinnedTarget?.resources?.scripts).toContain(`${appBaseUrl}/assets/app.js`);
      expect(tape.pinnedTarget?.resources?.stylesheets).toContain(`${appBaseUrl}/assets/app.css`);
      // Query secrets must be stripped from resources
      const serialized = JSON.stringify(tape.pinnedTarget);
      expect(serialized).not.toContain('secret_js_tok');
      expect(serialized).not.toContain('secret_css_tok');
      // W-3: Picking #hero-cta must not have recorded a spurious click event in LiveObserver
      expect(tape.events.some(e => e.kind === 'click' && e.target.selector === '#hero-cta')).toBe(false);
    }

    // 6. C-3: Explicit detach removes <axtape-pill> WITHOUT reload, and re-attaching works end-to-end
    await callBg<{ ok: boolean }>({ type: 'detach_tab', tabId });
    await targetPage.waitForFunction(() => !document.querySelector('axtape-pill'), null, { timeout: 3000 });
    const hasGlobalAfterDetach = await targetPage.evaluate(
      () => Boolean((window as unknown as { __AXTAPE__?: unknown }).__AXTAPE__),
    );
    expect(hasGlobalAfterDetach).toBe(false);

    // Re-attach same tab without reload and confirm MCP RPC succeeds
    const reattachRes = await callBg<{ ok: boolean }>({ type: 'attach_tab', tabId });
    expect(reattachRes.ok).toBe(true);
    let reattachedSessionId = '';
    for (let i = 0; i < 40; i++) {
      const listRes = await mcp.callTool('axtape_list_sessions');
      const sessions = (listRes.payload as { sessions?: Array<{ sessionId: string }> }).sessions ?? [];
      if (sessions.length > 0 && sessions[0]!.sessionId !== sessionId) {
        reattachedSessionId = sessions[0]!.sessionId;
        break;
      }
      await targetPage.waitForTimeout(100);
    }
    expect(reattachedSessionId).toBeTruthy();
    const reattachedAudit = await mcp.callTool('axtape_layout_audit', { sessionId: reattachedSessionId });
    expect(reattachedAudit.isError).toBe(false);

    // 7. Per-origin document_start auto-attach across reload captures early load-time error & syncs pill dot (W-2)
    const enableAuto = await callBg<{ ok: boolean }>({
      type: 'enable_auto_attach',
      origin: appBaseUrl,
      tabId,
    });
    expect(enableAuto.ok).toBe(true);

    // Reload to ?earlyError=1 WITHOUT calling attach_tab — document_start script must auto-attach!
    await targetPage.goto(`${appBaseUrl}/?earlyError=1`, { waitUntil: 'networkidle' });
    await targetPage.waitForTimeout(300);

    let reloadedSessionId = '';
    for (let i = 0; i < 40; i++) {
      const listRes = await mcp.callTool('axtape_list_sessions');
      const sessions = (listRes.payload as { sessions?: Array<{ sessionId: string }> }).sessions ?? [];
      if (sessions.length > 0 && sessions[0]!.sessionId !== reattachedSessionId) {
        reloadedSessionId = sessions[0]!.sessionId;
        break;
      }
      await targetPage.waitForTimeout(100);
    }
    expect(reloadedSessionId).toBeTruthy();

    // W-2: Pill dot must show connected (green 'on' class) after document_start auto-attach
    const dotConnected = await targetPage.evaluate(() => {
      const pill = document.querySelector('axtape-pill');
      return Boolean(pill?.shadowRoot?.querySelector('#dot')?.classList.contains('on'));
    });
    expect(dotConnected).toBe(true);

    const earlyTapeRes = await mcp.callTool('axtape_get_latest_tape', {
      sessionId: reloadedSessionId,
      live: true,
    });
    expect(earlyTapeRes.isError).toBe(false);
    const earlyTape = earlyTapeRes.payload as AxTapeV1;
    expect(earlyTape.source).toBe('dev-extension');
    expect(
      earlyTape.anomalies.some(
        a => a.code === 'UNCAUGHT_ERROR' && a.detail.includes('early_startup_boom_v03'),
      ),
    ).toBe(true);

    // 8. Disable auto-attach & detach -> subsequent reload stays completely untouched
    const disableAuto = await callBg<{ ok: boolean }>({
      type: 'disable_auto_attach',
      origin: appBaseUrl,
    });
    expect(disableAuto.ok).toBe(true);
    await callBg<{ ok: boolean }>({ type: 'detach_tab', tabId });

    await targetPage.goto(appBaseUrl, { waitUntil: 'networkidle' });
    await targetPage.waitForTimeout(400);

    const hasPillAfterDisable = await targetPage.evaluate(() => Boolean(document.querySelector('axtape-pill')));
    expect(hasPillAfterDisable).toBe(false);

    const sessionsAfterDisable = await mcp.callTool('axtape_list_sessions');
    expect((sessionsAfterDisable.payload as { sessions?: unknown[] }).sessions ?? []).toHaveLength(0);

    await targetPage.close();
    await popupPage.close();
  }, 30_000);
});
