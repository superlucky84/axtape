import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import vm from 'node:vm';
import { brotliCompressSync, constants } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AxtapeBridge, resolveMcpBridge } from '../../dist/bridge/index.js';
import {
  collectPageResources,
  createRelayEnvelope,
  extractSurroundingHtmlComments,
  redactResourceUrl,
  redactUrl,
} from '../../dist/core/index.js';

const VALID_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

async function getFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return port;
}

describe('Phase 13 Hardening: Extension security, relay nonce isolation, auto-bridge races & adversarial PII redaction', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('rejects non-loopback chrome-extension://, malformed extension origins, untrusted web origins, and non-loopback /__axtape/health with 403', async () => {
    const bridge = new AxtapeBridge({ lan: true, lanHost: '192.168.1.10' });
    cleanups.push(() => bridge.close());

    const badOrigins: Array<{ origin: string; remote: string }> = [
      { origin: VALID_EXT_ORIGIN, remote: '192.168.1.99' },
      { origin: VALID_EXT_ORIGIN, remote: '10.0.0.5' },
      { origin: 'chrome-extension://shortid', remote: '127.0.0.1' },
      { origin: 'chrome-extension://12345678901234567890123456789012', remote: '127.0.0.1' },
      { origin: `${VALID_EXT_ORIGIN}/injected`, remote: '127.0.0.1' },
      { origin: `${VALID_EXT_ORIGIN}:443`, remote: '127.0.0.1' },
      { origin: 'moz-extension://abcdefghijklmnopabcdefghijklmnop', remote: '127.0.0.1' },
      { origin: 'file://localhost', remote: '127.0.0.1' },
      { origin: 'https://evil.example.com', remote: '127.0.0.1' },
      { origin: 'http://localhost.evil.com', remote: '127.0.0.1' },
    ];

    for (const tc of badOrigins) {
      let rawResp = '';
      let destroyed = false;
      const fakeSocket = {
        write(chunk: string) {
          rawResp += chunk;
        },
        destroy() {
          destroyed = true;
        },
      } as unknown as Duplex;
      const fakeReq = {
        url: '/__axtape/ws',
        headers: { origin: tc.origin },
        socket: { remoteAddress: tc.remote },
      } as unknown as http.IncomingMessage;

      bridge.handleUpgrade(fakeReq, fakeSocket, Buffer.alloc(0));
      expect(destroyed, `expected reject for ${tc.origin} from ${tc.remote}`).toBe(true);
      expect(rawResp, `expected 403 for ${tc.origin} from ${tc.remote}`).toContain('403');
    }

    // Non-loopback GET /__axtape/health -> 403
    for (const remote of ['192.168.1.10', '10.0.0.2', '::ffff:192.168.1.10', undefined]) {
      let status = 0;
      const fakeReq = {
        url: '/__axtape/health',
        method: 'GET',
        headers: {},
        socket: { remoteAddress: remote },
      } as unknown as http.IncomingMessage;
      const fakeRes = {
        statusCode: 200,
        setHeader() {},
        end() {
          status = this.statusCode;
        },
      } as unknown as http.ServerResponse;
      await bridge.handleHttpRequest(fakeReq, fakeRes);
      expect(status, `expected 403 for remote=${String(remote)}`).toBe(403);
    }

    // C-1: Loopback GET /__axtape/health emits CORS ACAO only for valid chrome-extension:// origins
    const { baseUrl } = await bridge.listen(0, '127.0.0.1');
    const extHealth = await fetch(`${baseUrl}/__axtape/health`, {
      headers: { Origin: VALID_EXT_ORIGIN },
    });
    expect(extHealth.status).toBe(200);
    expect(extHealth.headers.get('access-control-allow-origin')).toBe(VALID_EXT_ORIGIN);
    expect(extHealth.headers.get('vary')).toBe('Origin');

    const webHealth = await fetch(`${baseUrl}/__axtape/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(webHealth.status).toBe(200);
    expect(webHealth.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('isolates content-relay postMessage by channelId & event.source and prevents duplicate attach', async () => {
    const relayCode = await readFile(path.resolve(process.cwd(), 'dist/extension/content-relay.js'), 'utf8');
    const bootstrapCode = await readFile(path.resolve(process.cwd(), 'dist/extension/main-bootstrap.js'), 'utf8');

    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const postedToPort: unknown[] = [];
    const postedToWindow: unknown[] = [];
    let connectCount = 0;

    const fakePort = {
      name: 'axtape-tab',
      postMessage(msg: unknown) {
        postedToPort.push(msg);
      },
      disconnect() {},
      onMessage: { addListener() {} },
      onDisconnect: { addListener() {} },
    };

    const docEl = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
    };

    const fakeWin: Record<string, unknown> = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      postMessage(msg: unknown) {
        postedToWindow.push(msg);
      },
    };

    const sandbox: Record<string, unknown> = {
      window: fakeWin,
      document: { documentElement: docEl },
      chrome: {
        runtime: {
          connect() {
            connectCount++;
            return fakePort;
          },
        },
      },
      crypto: globalThis.crypto,
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    sandbox.globalThis = sandbox;

    // 1. Run content-relay twice (simulating repeated Attach clicks) -> connects only once
    vm.runInNewContext(relayCode, sandbox);
    vm.runInNewContext(relayCode, sandbox);
    expect(connectCount).toBe(1);

    // Channel attribute was created by relay, then consumed & removed by main-bootstrap
    const generatedChannel = attrs.get('data-axtape-ch');
    expect(generatedChannel).toBeTruthy();

    vm.runInNewContext(bootstrapCode, sandbox);
    expect(attrs.has('data-axtape-ch')).toBe(false);
    const cfg = fakeWin.__AXTAPE_CONFIG__ as { channelId: string; transport: string; source: string };
    expect(cfg.channelId).toBe(generatedChannel);
    expect(cfg.transport).toBe('extension');
    expect(cfg.source).toBe('dev-extension');

    // Duplicate main-bootstrap once __AXTAPE__ exists is a no-op
    fakeWin.__AXTAPE__ = { active: true };
    vm.runInNewContext(bootstrapCode, sandbox);
    expect(attrs.has('data-axtape-ch')).toBe(false);

    // 2. Spoofed messages (wrong channel, foreign source, wrong direction) must be ignored
    const msgListeners = Array.from(listeners.get('message') ?? []);
    expect(msgListeners.length).toBe(1);
    const dispatch = (ev: unknown) => {
      for (const fn of msgListeners) fn(ev);
    };

    dispatch({
      source: fakeWin,
      data: createRelayEnvelope('wrong-channel', 'main-to-relay', { type: 'tape_push' }),
    });
    dispatch({
      source: {}, // foreign iframe/window
      data: createRelayEnvelope(generatedChannel!, 'main-to-relay', { type: 'tape_push' }),
    });
    dispatch({
      source: fakeWin,
      data: createRelayEnvelope(generatedChannel!, 'relay-to-main', { type: 'tape_push' }),
    });
    expect(postedToPort.length).toBe(0);

    // Valid message with matching channelId + source === window forwards cleanly
    dispatch({
      source: fakeWin,
      data: createRelayEnvelope(generatedChannel!, 'main-to-relay', { type: 'hello', source: 'dev-extension' }),
    });
    expect(postedToPort).toEqual([
      { type: 'from_page', payload: { type: 'hello', source: 'dev-extension' } },
    ]);
    expect(postedToWindow.length).toBe(0);
  });

  it('survives 5-way concurrent resolveMcpBridge startup races and rejects unrelated port occupants cleanly', async () => {
    const racePort = await getFreePort();
    const deadVitePort = await getFreePort();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        resolveMcpBridge({
          defaultPort: racePort,
          viteFallbackUrl: `http://127.0.0.1:${deadVitePort}`,
          probeTimeoutMs: 500,
        }),
      ),
    );
    for (const r of results) cleanups.push(() => r.close());

    const autoStarted = results.filter(r => r.mode === 'auto-started');
    const reused = results.filter(r => r.mode === 'reused-bridge');
    expect(autoStarted.length).toBe(1);
    expect(reused.length).toBe(4);
    for (const r of results) {
      expect(r.bridgeUrl).toBe(`http://127.0.0.1:${racePort}`);
    }

    // Foreign HTTP server returning spoofed non-axtape JSON must NOT be hijacked
    const spoofServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, service: 'other-service' }));
    });
    await new Promise<void>(resolve => spoofServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>(resolve => spoofServer.close(() => resolve())));
    const spoofPort = (spoofServer.address() as { port: number }).port;

    await expect(
      resolveMcpBridge({
        defaultPort: spoofPort,
        viteFallbackUrl: `http://127.0.0.1:${deadVitePort}`,
        probeTimeoutMs: 300,
      }),
    ).rejects.toThrow(/already in use by another process/i);

    // W-4: Explicit https:// loopback URL with --auto-bridge must stay explicit (never start plain HTTP)
    const httpsExplicit = await resolveMcpBridge({
      explicitBridgeUrl: `https://127.0.0.1:${racePort}`,
      autoBridge: true,
    });
    expect(httpsExplicit.mode).toBe('explicit');
    expect(httpsExplicit.bridgeUrl).toBe(`https://127.0.0.1:${racePort}`);
  });

  it('redacts 40+ adversarial PII payloads in HTML comments and resource URLs while preserving localhost:8082 origins', () => {
    const secrets = [
      ...Array.from({ length: 10 }, (_, i) => `dev.user+${i}@corp-secret.co.kr`),
      ...Array.from({ length: 10 }, (_, i) => `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2Vy_${i}In0.sig_${i}_abcdef999`),
      ...Array.from({ length: 10 }, (_, i) => `4532-${1000 + i}-${2000 + i}-${3000 + i}`),
      ...Array.from({ length: 10 }, (_, i) => `sk_live_secret_tok_${i}_xyz`),
    ];

    for (const secret of secrets) {
      const comment = {
        nodeType: 8,
        nodeValue: `START {nodeName=tems:tp, id=750} Bearer ${secret} token=${secret} email=${secret}`,
        previousSibling: null,
      } as unknown as ChildNode;
      const el = {
        nodeType: 1,
        tagName: 'DIV',
        parentElement: null,
        previousSibling: comment,
        childNodes: [],
      } as unknown as Element;

      const out = extractSurroundingHtmlComments(el);
      expect(out.length).toBe(1);
      expect(out[0]).toContain('nodeName=tems:tp, id=750');
      expect(out[0]).not.toContain(secret);
      expect(out[0]).toContain('[REDACTED]');
    }

    // Resource URL redaction preserves localhost:8082 origin + path and strips sensitive query params
    expect(
      redactResourceUrl('http://localhost:8082/js/common.js?token=sk_secret_123&email=a@b.com'),
    ).toBe('http://localhost:8082/js/common.js');
    expect(
      redactResourceUrl('http://127.0.0.1:8082/css/article.css?api_key=xyz987#v2'),
    ).toBe('http://127.0.0.1:8082/css/article.css');
    expect(
      redactResourceUrl('https://cdn.example.com/u/alice@corp.io/bundle.js?auth=Bearer_secret'),
    ).toBe('https://cdn.example.com/u/[REDACTED]/bundle.js');
    expect(redactResourceUrl('javascript:alert(1)')).toBeNull();
    expect(redactResourceUrl('data:text/javascript,alert(1)')).toBeNull();

    // W-1: Quoted attributes, JSON-formatted comments, and PII inside redactUrl paths
    const quotedComment = {
      nodeType: 8,
      nodeValue:
        'START {nodeName=tems:tp, id=750} {"password": "hunter2", "apiKey": "abc987654"} token="mySecret123" secret=\'s3cr3tVal\'',
      previousSibling: null,
    } as unknown as ChildNode;
    const quotedEl = {
      nodeType: 1,
      tagName: 'DIV',
      parentElement: null,
      previousSibling: quotedComment,
      childNodes: [],
    } as unknown as Element;
    const [redactedQuoted] = extractSurroundingHtmlComments(quotedEl);
    expect(redactedQuoted).toContain('nodeName=tems:tp, id=750');
    expect(redactedQuoted).not.toContain('hunter2');
    expect(redactedQuoted).not.toContain('abc987654');
    expect(redactedQuoted).not.toContain('mySecret123');
    expect(redactedQuoted).not.toContain('s3cr3tVal');

    expect(redactUrl('https://app.example.com/?a=1#/users/bob@corp.io?token=t')).toBe(
      'https://app.example.com/?a=[REDACTED]#/users/[REDACTED]',
    );
    expect(redactUrl('https://app.example.com/#access_token=abc')).toBe('https://app.example.com/');
    const redactedPathUrl = redactUrl('https://app.example.com/users/alice@corp.io/profile?token=tok123');
    expect(redactedPathUrl).toBe('https://app.example.com/users/[REDACTED]/profile?token=[REDACTED]');

    // S-3: Non-CSS initiatorType='link' resources (favicon, fonts) must not pollute stylesheets
    const fakeWin = {
      location: { href: 'https://app.example.com/' },
      performance: {
        getEntriesByType: () => [
          { name: 'https://app.example.com/favicon.ico', initiatorType: 'link' },
          { name: 'https://app.example.com/fonts/inter.woff2', initiatorType: 'link' },
          { name: 'https://app.example.com/styles/main.css?v=1', initiatorType: 'link' },
        ],
      },
    } as unknown as Window;
    const fakeDoc = { querySelectorAll: () => [] } as unknown as Document;
    const res = collectPageResources(fakeDoc, fakeWin);
    expect(res.stylesheets).toEqual(['https://app.example.com/styles/main.css']);
  });

  it('keeps production dist/recorder/recorder.min.js <= 2.5 KB Brotli with zero extension or WebSocket symbols', async () => {
    const code = await readFile(path.resolve(process.cwd(), 'dist/recorder/recorder.min.js'), 'utf8');
    const brotli = brotliCompressSync(Buffer.from(code, 'utf8'), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    expect(brotli.byteLength).toBeLessThanOrEqual(2560);
    for (const forbidden of ['WebSocket', 'chrome-extension', 'dev-extension', 'pinnedTarget', 'postMessage', 'axtape-pill']) {
      expect(code, `forbidden symbol ${forbidden} found in prod recorder`).not.toContain(forbidden);
    }
  });
});
