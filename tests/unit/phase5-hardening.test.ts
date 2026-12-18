import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { redactSensitiveText, redactUrl } from '../../packages/core/dist/index.js';
import { redactPii, redactProdUrl } from '../../packages/recorder/dist/index.js';
import { BugtapeBridge } from '../../packages/bridge/dist/index.js';

function attemptWs(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ ok: boolean; statusCode?: number; ws?: WebSocket }> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve({ ok: true, ws }));
    ws.once('unexpected-response', (_req, res) => {
      resolve({ ok: false, statusCode: res.statusCode });
    });
    ws.once('error', () => {
      // handled above
    });
  });
}

describe('Phase 5 Hardening: 100+ adversarial PII redaction payloads', () => {
  const emailSamples = Array.from({ length: 25 }, (_, i) => `user.test+${i}@sub${i}.corp-example.co.kr`);
  const cardSamples = Array.from(
    { length: 25 },
    (_, i) => `4532-${String(1000 + i)}-${String(2000 + i)}-${String(3000 + i)}`,
  );
  const jwtSamples = Array.from(
    { length: 25 },
    (_, i) => `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2Vy_${i}In0.sig_${i}_abcdef1234`,
  );
  const bearerSamples = Array.from({ length: 25 }, (_, i) => `Bearer sk_live_secret_token_${i}_xyz987`);
  const phoneSamples = Array.from({ length: 15 }, (_, i) => `010-${String(1000 + i)}-${String(5000 + i)}`);

  it('scrubs 115+ adversarial payloads across both @bugtape/core and @bugtape/recorder with zero leaks', () => {
    for (const email of emailSamples) {
      const payload = JSON.stringify({ error: 'auth_failed', account: email });
      expect(redactSensitiveText(payload)).not.toContain(email);
      expect(redactPii(payload)).not.toContain(email);
    }

    for (const card of cardSamples) {
      const payload = `Payment declined for card ${card} at checkout`;
      expect(redactSensitiveText(payload)).not.toContain(card);
      expect(redactPii(payload)).not.toContain(card);
    }

    for (const jwt of jwtSamples) {
      const payload = `Token rejected: ${jwt}`;
      expect(redactSensitiveText(payload)).not.toContain(jwt);
      expect(redactPii(payload)).not.toContain(jwt);
    }

    for (const bearer of bearerSamples) {
      const payload = `Header ${bearer} expired`;
      expect(redactSensitiveText(payload)).not.toContain('sk_live_secret_token_');
      expect(redactPii(payload)).not.toContain('sk_live_secret_token_');
    }

    for (const phone of phoneSamples) {
      const payload = `SMS failed for ${phone}`;
      expect(redactPii(payload)).not.toContain(phone);
    }
  });

  it('safely redacts malformed and query-heavy URLs without throwing', () => {
    const urls = [
      'https://app.test/callback?code=secret_oauth_code&state=xyz',
      '/relative/path?password=hunter2&email=a@b.com',
      'http://[::1]:5173/?__bugtape_token=abcdef123456',
      'not a valid url ?secret=12345',
    ];
    for (const u of urls) {
      expect(redactUrl(u)).not.toContain('secret_oauth_code');
      expect(redactUrl(u)).not.toContain('hunter2');
      expect(redactUrl(u)).not.toContain('abcdef123456');
      expect(redactProdUrl(u)).not.toContain('secret_oauth_code');
      expect(redactProdUrl(u)).not.toContain('hunter2');
      expect(redactProdUrl(u)).not.toContain('abcdef123456');
    }
  });
});

describe('Phase 5 Hardening: Bridge security & expired token replay rejection', () => {
  let bridge: BugtapeBridge | null = null;

  afterEach(async () => {
    await bridge?.close();
    bridge = null;
  });

  it('rejects expired token replay, malformed origins, and /__bugtape/pairing when lan is disabled', async () => {
    // 1. Default loopback-only bridge rejects /__bugtape/pairing
    bridge = new BugtapeBridge({ lan: false });
    const { baseUrl } = await bridge.listen(0, '127.0.0.1');
    const pairingDenied = await fetch(`${baseUrl}/__bugtape/pairing`);
    expect(pairingDenied.status).toBe(400);
    await bridge.close();

    // 2. Short-TTL LAN bridge rejects expired token replay & malformed origins
    bridge = new BugtapeBridge({
      lan: true,
      lanHost: '127.0.0.1',
      requireTokenAlways: true,
      pairingTtlMs: 50,
    });
    const { port } = await bridge.listen(0, '127.0.0.1');
    const wsBase = `ws://127.0.0.1:${port}/__bugtape/ws`;

    const pairing = await bridge.issuePairing({ port, ttlMs: 50 });

    // Malformed origin rejected with 403
    const badOrigin = await attemptWs(`${wsBase}?token=${pairing.token}`, { Origin: 'not-a-url' });
    expect(badOrigin.ok).toBe(false);
    expect(badOrigin.statusCode).toBe(403);

    // Wait for token expiry -> replay rejected with 401
    await new Promise(r => setTimeout(r, 80));
    const expired = await attemptWs(`${wsBase}?token=${pairing.token}`, {
      Origin: `http://127.0.0.1:${port}`,
    });
    expect(expired.ok).toBe(false);
    expect(expired.statusCode).toBe(401);
  });
});
