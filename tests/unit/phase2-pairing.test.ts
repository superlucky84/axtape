import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  BugtapeBridge,
  PairingTokenManager,
  isAllowedOrigin,
  isLoopbackAddress,
} from '../../packages/bridge/dist/index.js';

function attemptWs(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; statusCode?: number; ws?: WebSocket }> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve({ ok: true, ws }));
    ws.once('unexpected-response', (_req, res) => {
      resolve({ ok: false, statusCode: res.statusCode });
    });
    ws.once('error', () => {
      // handled via unexpected-response or fallback
    });
  });
}

describe('Phase 2: PairingTokenManager & Bridge WS auth security', () => {
  let bridge: BugtapeBridge | null = null;

  afterEach(async () => {
    await bridge?.close();
    bridge = null;
  });

  it('issues 256-bit tokens, validates them, and rejects expired or revoked tokens', () => {
    const mgr = new PairingTokenManager(1000);
    const t0 = 1_000_000;
    const rec = mgr.issue(1000, t0);
    expect(rec.token).toMatch(/^[a-f0-9]{64}$/);
    expect(mgr.validate(rec.token, t0 + 500)).toBe(true);
    expect(mgr.validate('0'.repeat(64), t0 + 500)).toBe(false);
    expect(mgr.validate(rec.token, t0 + 1001)).toBe(false);

    const rec2 = mgr.issue(5000, t0);
    mgr.revoke(rec2.token);
    expect(mgr.validate(rec2.token, t0 + 100)).toBe(false);
  });

  it('enforces loopback and origin checks accurately', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.42')).toBe(false);

    const allowed = new Set(['192.168.1.10']);
    expect(isAllowedOrigin('http://localhost:5173', allowed)).toBe(true);
    expect(isAllowedOrigin('http://192.168.1.10:5173', allowed)).toBe(true);
    expect(isAllowedOrigin('https://evil.example.com', allowed)).toBe(false);
  });

  it('rejects missing/expired tokens (401) and untrusted origins (403), and accepts valid QR token', async () => {
    bridge = new BugtapeBridge({
      lan: true,
      lanHost: '127.0.0.1',
      requireTokenAlways: true,
      pairingTtlMs: 60_000,
    });
    const { port } = await bridge.listen(0, '127.0.0.1');
    const wsBase = `ws://127.0.0.1:${port}/__bugtape/ws`;

    // 1. Missing token -> 401
    const noToken = await attemptWs(wsBase, { Origin: `http://127.0.0.1:${port}` });
    expect(noToken.ok).toBe(false);
    expect(noToken.statusCode).toBe(401);

    // 2. Invalid token -> 401
    const badToken = await attemptWs(`${wsBase}?token=deadbeef`, { Origin: `http://127.0.0.1:${port}` });
    expect(badToken.ok).toBe(false);
    expect(badToken.statusCode).toBe(401);

    // 3. Issue real pairing info + QR ASCII
    const pairing = await bridge.issuePairing({ port });
    expect(pairing.url).toContain(`__bugtape_token=${pairing.token}`);
    expect(pairing.qrAscii.length).toBeGreaterThan(40);

    // 4. Valid token from untrusted origin -> 403
    const evilOrigin = await attemptWs(`${wsBase}?token=${pairing.token}`, {
      Origin: 'https://attacker.example.com',
    });
    expect(evilOrigin.ok).toBe(false);
    expect(evilOrigin.statusCode).toBe(403);

    // 5. Valid token from allowed origin -> 200 / connected with source='dev-remote-qr'
    const valid = await attemptWs(`${wsBase}?token=${pairing.token}`, {
      Origin: `http://127.0.0.1:${port}`,
    });
    expect(valid.ok).toBe(true);
    expect(bridge.listSessions().length).toBe(1);
    expect(bridge.listSessions()[0]!.source).toBe('dev-remote-qr');
    valid.ws?.close();
  });
});
