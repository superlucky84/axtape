import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { computeContrastRatio, type BugTapeV1 } from '../../packages/core/dist/index.js';
import { BugtapeBridge } from '../../packages/bridge/dist/index.js';
import { BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';
import { generatePlaywrightTest } from '../../packages/repro/dist/index.js';
import { bugtapeVitePlugin } from '../../packages/vite/dist/index.js';

describe('Phase 7 Review Remediation: Unit & Security Regressions', () => {
  let bridge: BugtapeBridge | null = null;
  let dummyServer: http.Server | null = null;
  let tmpDir: string | null = null;

  afterEach(async () => {
    await bridge?.close();
    bridge = null;
    if (dummyServer) {
      await new Promise<void>(resolve => dummyServer!.close(() => resolve()));
      dummyServer = null;
    }
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('rejects path traversal in saveTape() and enforces maxBodyBytes', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugtape-sec-'));
    bridge = new BugtapeBridge({ tapesDir: tmpDir, maxBodyBytes: 128 });
    const { port, baseUrl } = await bridge.listen(0, '127.0.0.1');

    // Connect a dummy session and push a tape
    const ws = new WebSocket(`ws://127.0.0.1:${port}/__bugtape/ws`);
    await new Promise<void>(resolve => ws.once('open', () => resolve()));
    const sampleTape: BugTapeV1 = {
      schema: 'bugtape@1',
      id: 'bt_sec_1',
      createdAt: new Date().toISOString(),
      source: 'dev-live',
      env: { url: 'http://127.0.0.1:5173/', userAgentFamily: 'Chrome 130', viewport: { width: 1280, height: 720, dpr: 1 } },
      events: [],
      anomalies: [],
    };
    ws.send(JSON.stringify({ type: 'tape_push', tape: sampleTape }));
    await new Promise(r => setTimeout(r, 40));

    // Path traversal via dir -> rejected
    await expect(bridge.saveTape({ dir: '../../etc', filename: 'pwn.json' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(bridge.saveTape({ dir: os.tmpdir(), filename: 'pwn.json' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    // Path traversal via filename -> rejected
    await expect(bridge.saveTape({ filename: '../escape.json' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });

    // Valid relative subdir inside tapesDir succeeds
    const ok = await bridge.saveTape({ dir: 'sub', filename: 'ok.json' });
    expect(ok.filePath).toBe(path.join(tmpDir, 'sub', 'ok.json'));

    // Oversized HTTP JSON body -> rejected (400 INVALID_INPUT)
    const bigRes = await fetch(`${baseUrl}/__bugtape/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'x', padding: 'a'.repeat(500) }),
    });
    expect(bigRes.ok).toBe(false);

    ws.close();
  });

  it('immediately rejects pending RPCs and clears stale lastPushedTape when a WS session disconnects', async () => {
    bridge = new BugtapeBridge({ rpcTimeoutMs: 5000 });
    const { port } = await bridge.listen(0, '127.0.0.1');

    const ws = new WebSocket(`ws://127.0.0.1:${port}/__bugtape/ws`);
    await new Promise<void>(resolve => ws.once('open', () => resolve()));

    const sampleTape: BugTapeV1 = {
      schema: 'bugtape@1',
      id: 'bt_stale',
      createdAt: new Date().toISOString(),
      source: 'dev-live',
      env: { url: 'http://127.0.0.1:5173/', userAgentFamily: 'Chrome 130', viewport: { width: 1280, height: 720, dpr: 1 } },
      events: [],
      anomalies: [],
    };
    ws.send(JSON.stringify({ type: 'tape_push', tape: sampleTape }));
    await new Promise(r => setTimeout(r, 40));

    const t0 = Date.now();
    const pendingRpc = bridge.callSessionRpc('layout_audit');
    // Close WS immediately without replying
    setTimeout(() => ws.terminate(), 30);

    await expect(pendingRpc).rejects.toMatchObject({ code: 'SESSION_DISCONNECTED' });
    // Rejected far faster than 5000ms timeout
    expect(Date.now() - t0).toBeLessThan(1000);

    // Stale lastPushedTape cleared -> getLatestTape should reject with NO_CONNECTED_SESSION
    await expect(bridge.getLatestTape()).rejects.toMatchObject({ code: 'NO_CONNECTED_SESSION' });
  });

  it('computes alpha-composited WCAG contrast ratio accurately for translucent RGBA colors', () => {
    // rgba(0, 0, 0, 0.1) over white is light gray (~rgb(230,230,230)), contrast with white is ~1.25 (NOT 21!)
    const subtle = computeContrastRatio('rgb(255, 255, 255)', 'rgba(0, 0, 0, 0.1)');
    expect(subtle).not.toBeNull();
    expect(subtle!).toBeLessThan(1.5);

    // Opaque black on white remains 21
    expect(computeContrastRatio('rgb(0, 0, 0)', 'rgb(255, 255, 255)')).toBe(21);
  });

  it('generates unique variable identifiers in Playwright spec even when clicks share identical timestamps', () => {
    const tape: BugTapeV1 = {
      schema: 'bugtape@1',
      id: 'bt_dup_t',
      createdAt: '2026-12-18T00:00:00.000Z',
      source: 'dev-live',
      env: { url: 'http://127.0.0.1:5173/', userAgentFamily: 'Chrome 130', viewport: { width: 390, height: 844, dpr: 1 } },
      events: [
        { t: 100, kind: 'click', target: { selector: '#btn-a', tag: 'button' }, point: { x: 10, y: 10 } },
        { t: 100, kind: 'click', target: { selector: '#btn-b', tag: 'button' }, point: { x: 20, y: 20 } },
      ],
      anomalies: [],
    };
    const spec = generatePlaywrightTest(tape);
    expect(spec).toContain('const target_0 =');
    expect(spec).toContain('const target_1 =');
  });

  it('handles non-JSON HTML 404 responses gracefully in BugtapeMcpHandler', async () => {
    dummyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><body>Not Found</body></html>');
    });
    await new Promise<void>(resolve => dummyServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = dummyServer.address() as { port: number };

    const mcp = new BugtapeMcpHandler({ bridgeUrl: `http://127.0.0.1:${addr.port}` });
    const res = await mcp.callTool('bugtape_list_sessions');
    expect(res.isError).toBe(true);
    expect((res.payload as { error: { code: string } }).error.code).toBe('BRIDGE_UNREACHABLE');
  });

  it('auto-sets server.host = true in @bugtape/vite when remote: true and host is unset', () => {
    const plugin = bugtapeVitePlugin({ remote: true });
    const configHook = plugin.config as (c: { server?: { host?: unknown } }) => { server?: { host?: unknown } } | undefined;
    expect(configHook({})).toEqual({ server: { host: true } });
    expect(configHook({ server: { host: '127.0.0.1' } })).toBeUndefined();

    const localPlugin = bugtapeVitePlugin({ remote: false });
    const localHook = localPlugin.config as (c: Record<string, unknown>) => unknown;
    expect(localHook({})).toBeUndefined();
  });
});
