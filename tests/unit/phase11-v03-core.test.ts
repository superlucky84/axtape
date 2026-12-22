import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  AxtapeBridge,
  isAllowedOrigin,
  isChromeExtensionOrigin,
  resolveMcpBridge,
} from '../../dist/bridge/index.js';
import {
  LiveObserver,
  capturePinnedTarget,
  collectPageResources,
  createRelayEnvelope,
  extractSurroundingHtmlComments,
  formatClipboardPin,
  isValidRelayMessage,
  redactResourceUrl,
} from '../../dist/core/index.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(process.cwd(), 'dist/cli/cli.js');
const VALID_EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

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

async function getFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return port;
}

function makeFakeElement(opts: {
  id?: string;
  tag?: string;
  text?: string;
  parentElement?: Element | null;
  previousSibling?: ChildNode | null;
  childNodes?: ChildNode[];
}): Element {
  const tag = (opts.tag ?? 'div').toUpperCase();
  const attrs = new Map<string, string>();
  if (opts.id) attrs.set('id', opts.id);
  const el = {
    nodeType: 1,
    tagName: tag,
    id: opts.id ?? '',
    textContent: opts.text ?? '',
    classList: [],
    parentElement: opts.parentElement ?? null,
    previousSibling: opts.previousSibling ?? null,
    childNodes: opts.childNodes ?? [],
    children: [],
    scrollWidth: 120,
    clientWidth: 120,
    scrollHeight: 40,
    clientHeight: 40,
    getAttribute: (name: string) => attrs.get(name) ?? null,
    hasAttribute: (name: string) => attrs.has(name),
    getBoundingClientRect: () => ({
      x: 10,
      y: 20,
      width: 120,
      height: 40,
      top: 20,
      left: 10,
      right: 130,
      bottom: 60,
      toJSON: () => ({}),
    }),
  } as unknown as Element;
  return el;
}

function makeCommentNode(value: string, previousSibling: ChildNode | null = null): ChildNode {
  return {
    nodeType: 8,
    nodeValue: value,
    previousSibling,
  } as unknown as ChildNode;
}

function makeFakeWindow(opts: {
  href?: string;
  resourceEntries?: Array<{ name: string; initiatorType: string }>;
} = {}): Window {
  const fakeStyle = {
    margin: '0px',
    padding: '8px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'nowrap',
    minWidth: '0px',
    minHeight: 'auto',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    gridTemplateColumns: 'none',
    position: 'relative',
    zIndex: 'auto',
    visibility: 'visible',
    opacity: '1',
    transform: 'none',
    filter: 'none',
    isolation: 'auto',
    contain: 'none',
    willChange: 'auto',
    overflowX: 'visible',
    overflowY: 'visible',
    fontSize: '14px',
    lineHeight: '20px',
    fontWeight: '600',
    color: 'rgb(15, 23, 42)',
    backgroundColor: 'rgb(255, 255, 255)',
  } as unknown as CSSStyleDeclaration;

  return {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    location: { href: opts.href ?? 'https://local-www.example.com/article?cache=N&token=secret_q' },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/132.0.0.0 Safari/537.36' },
    getComputedStyle: () => fakeStyle,
    performance: {
      now: () => Date.now(),
      getEntriesByType: (type: string) => (type === 'resource' ? opts.resourceEntries ?? [] : []),
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window;
}

describe('Phase 11: Standalone/Auto-Start Bridge, Extension Packaging CLI & Element Pin Core', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  describe('1. Bridge health endpoint & chrome-extension:// loopback WS auth', () => {
    it('serves loopback GET /__axtape/health with service/version/port/sessions and rejects non-loopback with 403', async () => {
      const bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0 });
      cleanups.push(() => bridge.close());
      const { baseUrl, port } = await bridge.listen(0, '127.0.0.1');

      const res = await fetch(`${baseUrl}/__axtape/health`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        ok: boolean;
        service: string;
        version: string;
        port: number;
        sessions: number;
      };
      expect(data.ok).toBe(true);
      expect(data.service).toBe('axtape-bridge');
      expect(typeof data.version).toBe('string');
      expect(data.version.length).toBeGreaterThan(0);
      expect(data.port).toBe(port);
      expect(data.sessions).toBe(0);

      // Non-loopback health request must be rejected with 403
      let status = 0;
      const fakeReq = {
        url: '/__axtape/health',
        method: 'GET',
        headers: {},
        socket: { remoteAddress: '192.168.1.44' },
      } as unknown as http.IncomingMessage;
      const fakeRes = {
        statusCode: 200,
        setHeader() {},
        end() {
          status = this.statusCode;
        },
      } as unknown as http.ServerResponse;
      await bridge.handleHttpRequest(fakeReq, fakeRes);
      expect(status).toBe(403);
    });

    it('allows valid chrome-extension:// WS strictly from loopback and rejects non-loopback or malformed origins with 403', async () => {
      expect(isChromeExtensionOrigin(VALID_EXT_ORIGIN)).toBe(true);
      expect(isChromeExtensionOrigin('chrome-extension://short')).toBe(false);
      expect(isChromeExtensionOrigin(`${VALID_EXT_ORIGIN}/popup.html`)).toBe(false);
      expect(isChromeExtensionOrigin('chrome-extension://UPPERCASE12345678901234567890123')).toBe(false);
      expect(isChromeExtensionOrigin('https://example.com')).toBe(false);

      const allowed = new Set(['127.0.0.1']);
      expect(isAllowedOrigin(VALID_EXT_ORIGIN, allowed, { fromLoopback: true })).toBe(true);
      expect(isAllowedOrigin(VALID_EXT_ORIGIN, allowed, { fromLoopback: false })).toBe(false);
      expect(isAllowedOrigin(VALID_EXT_ORIGIN, allowed)).toBe(false);

      const bridge = new AxtapeBridge({ host: '127.0.0.1', port: 0, lan: true });
      cleanups.push(() => bridge.close());
      const { port } = await bridge.listen(0, '127.0.0.1');
      const wsUrl = `ws://127.0.0.1:${port}/__axtape/ws`;

      // Valid chrome-extension:// from loopback connects with source = 'dev-extension'
      const ok = await attemptWs(wsUrl, { Origin: VALID_EXT_ORIGIN });
      expect(ok.ok).toBe(true);
      expect(bridge.listSessions().length).toBe(1);
      expect(bridge.listSessions()[0]!.source).toBe('dev-extension');
      ok.ws?.close();

      // Malformed extension origin -> 403
      const malformed = await attemptWs(wsUrl, { Origin: 'chrome-extension://too-short' });
      expect(malformed.ok).toBe(false);
      expect(malformed.statusCode).toBe(403);

      // Untrusted web origin -> 403
      const evil = await attemptWs(wsUrl, { Origin: 'https://evil.example.com' });
      expect(evil.ok).toBe(false);
      expect(evil.statusCode).toBe(403);

      // Non-loopback remote address with valid chrome-extension:// -> 403
      let written = '';
      let destroyed = false;
      const fakeSocket = {
        write(chunk: string) {
          written += chunk;
        },
        destroy() {
          destroyed = true;
        },
      } as unknown as Duplex;
      const nonLoopbackReq = {
        url: '/__axtape/ws',
        headers: { origin: VALID_EXT_ORIGIN },
        socket: { remoteAddress: '192.168.1.99' },
      } as unknown as http.IncomingMessage;
      bridge.handleUpgrade(nonLoopbackReq, fakeSocket, Buffer.alloc(0));
      expect(destroyed).toBe(true);
      expect(written).toContain('403 Forbidden origin');
    });
  });

  describe('2. CLI commands: axtape bridge, axtape extension-path, and resolveMcpBridge auto-start/reuse', () => {
    it('outputs packaged dist/extension path for axtape extension-path [--json] and documents new commands in help', async () => {
      const plain = await execFileAsync(process.execPath, [CLI_PATH, 'extension-path']);
      expect(plain.stdout.trim()).toBe(path.resolve(process.cwd(), 'dist/extension'));

      const jsonOut = await execFileAsync(process.execPath, [CLI_PATH, 'extension-path', '--json']);
      const parsed = JSON.parse(jsonOut.stdout) as {
        ok: boolean;
        path: string;
        exists: boolean;
        instructions: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.path).toBe(path.resolve(process.cwd(), 'dist/extension'));
      expect(typeof parsed.exists).toBe('boolean');
      expect(parsed.instructions).toContain('chrome://extensions');

      const helpOut = await execFileAsync(process.execPath, [CLI_PATH, 'help', '--json']);
      const help = JSON.parse(helpOut.stdout) as { commands: Array<{ name: string }> };
      expect(help.commands.map(c => c.name)).toEqual(
        expect.arrayContaining(['bridge', 'extension-path', 'mcp', 'connect', 'init', 'repro', 'help']),
      );
    });

    it('starts standalone axtape bridge --port 0 --json, responds to /__axtape/health, and refuses non-loopback host without --lan', async () => {
      // Refuses non-loopback host without --lan
      let refusedOut = '';
      try {
        await execFileAsync(process.execPath, [CLI_PATH, 'bridge', '--host', '0.0.0.0', '--json']);
      } catch (err) {
        refusedOut = (err as { stdout?: string }).stdout ?? '';
      }
      const refusedJson = JSON.parse(refusedOut) as { ok: boolean; error: { code: string } };
      expect(refusedJson.ok).toBe(false);
      expect(refusedJson.error.code).toBe('INVALID_INPUT');

      // Spawns standalone bridge on ephemeral port
      const child = spawn(process.execPath, [CLI_PATH, 'bridge', '--port', '0', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      cleanups.push(async () => {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise(resolve => child.once('exit', resolve));
        }
      });

      const firstLine = await new Promise<string>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Timed out waiting for bridge startup JSON')), 5000);
        child.stdout.on('data', chunk => {
          buf += String(chunk);
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl));
          }
        });
        child.once('exit', code => {
          clearTimeout(timer);
          reject(new Error(`axtape bridge exited prematurely with code ${code}`));
        });
      });

      const startup = JSON.parse(firstLine) as {
        ok: boolean;
        service: string;
        port: number;
        healthUrl: string;
      };
      expect(startup.ok).toBe(true);
      expect(startup.service).toBe('axtape-bridge');
      expect(startup.port).toBeGreaterThan(0);

      const healthRes = await fetch(startup.healthUrl);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; service: string; port: number };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.service).toBe('axtape-bridge');
      expect(healthJson.port).toBe(startup.port);
    });

    it('resolves explicit URL, reuses standalone bridge, falls back to Vite bridge, auto-starts with EADDRINUSE reuse, and surfaces foreign port conflict', async () => {
      // 1. Explicit URL preserves exact v0.2 behavior
      const explicit = await resolveMcpBridge({ explicitBridgeUrl: 'http://127.0.0.1:59991/' });
      expect(explicit.mode).toBe('explicit');
      expect(explicit.bridgeUrl).toBe('http://127.0.0.1:59991');

      // 2. Auto-start when neither standalone nor Vite bridge is running
      const freePort = await getFreePort();
      const unusedVitePort = await getFreePort();
      const auto = await resolveMcpBridge({
        defaultPort: freePort,
        viteFallbackUrl: `http://127.0.0.1:${unusedVitePort}`,
        probeTimeoutMs: 250,
      });
      cleanups.push(() => auto.close());
      expect(auto.mode).toBe('auto-started');
      expect(auto.bridgeUrl).toBe(`http://127.0.0.1:${freePort}`);

      // 3. Second resolver on same port reuses the running axtape-bridge
      const reused = await resolveMcpBridge({
        defaultPort: freePort,
        viteFallbackUrl: `http://127.0.0.1:${unusedVitePort}`,
        probeTimeoutMs: 250,
      });
      expect(reused.mode).toBe('reused-bridge');
      expect(reused.bridgeUrl).toBe(`http://127.0.0.1:${freePort}`);
      await auto.close();

      // 4. Concurrent startup race: both resolve cleanly (one auto-started, one reused)
      const racePort = await getFreePort();
      const [r1, r2] = await Promise.all([
        resolveMcpBridge({ defaultPort: racePort, viteFallbackUrl: `http://127.0.0.1:${unusedVitePort}` }),
        resolveMcpBridge({ defaultPort: racePort, viteFallbackUrl: `http://127.0.0.1:${unusedVitePort}` }),
      ]);
      cleanups.push(() => r1.close());
      cleanups.push(() => r2.close());
      const modes = [r1.mode, r2.mode].sort();
      expect(modes).toEqual(['auto-started', 'reused-bridge']);

      // 5. Fallback to running Vite bridge when standalone port is unused
      const viteBridge = new AxtapeBridge({ host: '127.0.0.1', port: 0 });
      cleanups.push(() => viteBridge.close());
      const { baseUrl: viteBase } = await viteBridge.listen(0, '127.0.0.1');
      const freeStandalonePort = await getFreePort();
      const viaVite = await resolveMcpBridge({
        defaultPort: freeStandalonePort,
        viteFallbackUrl: viteBase,
        probeTimeoutMs: 300,
      });
      expect(viaVite.mode).toBe('reused-vite');
      expect(viaVite.bridgeUrl).toBe(viteBase);

      // 6. Foreign (non-axtape) process occupying standalone port surfaces clear error
      const foreignServer = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end('unrelated service');
      });
      await new Promise<void>(resolve => foreignServer.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => new Promise<void>(resolve => foreignServer.close(() => resolve())));
      const foreignPort = (foreignServer.address() as { port: number }).port;

      await expect(
        resolveMcpBridge({
          defaultPort: foreignPort,
          viteFallbackUrl: `http://127.0.0.1:${unusedVitePort}`,
          probeTimeoutMs: 250,
        }),
      ).rejects.toThrow(/already in use by another process/i);
    });
  });

  describe('3. Element Pin core: HTML comments, resource URLs, clipboard pin & relay envelope', () => {
    it('extracts up to 8 nearest redacted HTML comments within depth 6 and truncates each to <= 200 chars', () => {
      const longComment = `LONG_MARKER ${'x'.repeat(260)}`;
      const cSecret = makeCommentNode(
        'START {nodeName=tems:tp, id=750, name=Sample} user=alice@corp.io token=sk_live_secret99 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456',
      );
      const cLong = makeCommentNode(longComment, cSecret);
      const rootSection = makeFakeElement({ id: 'hero', tag: 'section', previousSibling: cLong });

      const cInner = makeCommentNode('START {nodeName=tems:cp, id=101, name=ArticleCard}');
      const card = makeFakeElement({
        id: 'card',
        tag: 'div',
        parentElement: rootSection,
        previousSibling: cInner,
      });

      const cDup = makeCommentNode('START {nodeName=tems:cp, id=101, name=ArticleCard}');
      const cChild = makeCommentNode('direct child hint');
      const btn = makeFakeElement({
        id: 'cta-btn',
        tag: 'button',
        text: 'Read more',
        parentElement: card,
        previousSibling: cDup,
        childNodes: [cChild],
      });

      const comments = extractSurroundingHtmlComments(btn);
      expect(comments[0]).toBe('START {nodeName=tems:cp, id=101, name=ArticleCard}');
      expect(comments).toContain('direct child hint');
      const tpComment = comments.find(c => c.includes('nodeName=tems:tp, id=750'));
      expect(tpComment).toBeDefined();
      expect(tpComment).not.toContain('alice@corp.io');
      expect(tpComment).not.toContain('sk_live_secret99');
      expect(tpComment).not.toContain('eyJhbGci');
      expect(tpComment).toContain('[REDACTED]');

      // Truncated to <= 200 chars
      const truncated = comments.find(c => c.startsWith('LONG_MARKER'));
      expect(truncated).toBeDefined();
      expect(truncated!.length).toBeLessThanOrEqual(200);

      // Cap at 8 comments even when more exist
      let chain: ChildNode | null = null;
      for (let i = 1; i <= 12; i++) {
        chain = makeCommentNode(`marker-${i}`, chain);
      }
      const noisy = makeFakeElement({ id: 'noisy', tag: 'div', previousSibling: chain });
      expect(extractSurroundingHtmlComments(noisy).length).toBe(8);
    });

    it('collects redacted script & stylesheet URLs preserving localhost origins while stripping query tokens', () => {
      expect(redactResourceUrl('http://localhost:8082/js/common.js?v=123&token=secret_abc')).toBe(
        'http://localhost:8082/js/common.js',
      );
      expect(redactResourceUrl('chrome-extension://abcdefghijklmnopabcdefghijklmnop/bundle.js')).toBeNull();
      expect(redactResourceUrl('http://127.0.0.1:4848/__axtape/client.js')).toBeNull();

      const fakeWin = makeFakeWindow({
        href: 'https://local-www.example.com/news/123?cache=N&token=secret_page',
        resourceEntries: [
          { name: 'http://localhost:8082/js/common.js?ver=2026&auth=top_secret', initiatorType: 'script' },
          { name: 'https://static.cdn.example.com/js/app.js?api_key=xyz', initiatorType: 'script' },
          { name: 'http://localhost:8082/css/main.css?v=99', initiatorType: 'link' },
          { name: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/content.js', initiatorType: 'script' },
        ],
      });
      const fakeDoc = {
        querySelectorAll: (sel: string) => {
          if (sel === 'script[src]') {
            return [{ getAttribute: () => '/assets/extra.js?sig=hidden' }];
          }
          if (sel === 'link[rel~="stylesheet"][href]') {
            return [{ getAttribute: () => 'https://static.cdn.example.com/css/theme.css?k=secret' }];
          }
          return [];
        },
      } as unknown as Document;

      const resources = collectPageResources(fakeDoc, fakeWin);
      expect(resources.scripts).toEqual([
        'http://localhost:8082/js/common.js',
        'https://static.cdn.example.com/js/app.js',
        'https://local-www.example.com/assets/extra.js',
      ]);
      expect(resources.stylesheets).toEqual([
        'http://localhost:8082/css/main.css',
        'https://static.cdn.example.com/css/theme.css',
      ]);

      // capturePinnedTarget + formatClipboardPin + LiveObserver.exportTape
      const cStart = makeCommentNode('START {nodeName=tems:tp, id=750, name=Header}');
      const targetEl = makeFakeElement({
        id: 'pay-cta',
        tag: 'button',
        text: 'Subscribe',
        previousSibling: cStart,
      });
      const pinned = capturePinnedTarget(targetEl, fakeDoc, fakeWin);
      expect(pinned.target.selector).toBe('#pay-cta');
      expect(pinned.styles.boxModel.display).toBe('flex');
      expect(pinned.htmlComments).toEqual(['START {nodeName=tems:tp, id=750, name=Header}']);
      expect(pinned.resources?.scripts).toContain('http://localhost:8082/js/common.js');

      const clip = formatClipboardPin(pinned, {
        url: 'https://local-www.example.com/news/123?token=secret_123',
        note: 'click ignored on mobile for alice@corp.io',
      });
      expect(clip).toContain('[axtape pin] #pay-cta (button, 120x40) "Subscribe"');
      expect(clip).toContain('URL: https://local-www.example.com/news/123?token=[REDACTED]');
      expect(clip).toContain('Note: click ignored on mobile for [REDACTED]');
      expect(clip).toContain('START {nodeName=tems:tp, id=750, name=Header}');
      expect(clip).toContain('http://localhost:8082/js/common.js');
      expect(clip).not.toContain('secret_123');
      expect(clip).not.toContain('alice@corp.io');

      // LiveObserver includes pinnedTarget & dev-extension source in exported tape
      const observer = new LiveObserver({ source: 'dev-extension' });
      observer.setPinnedTarget(pinned);
      const exportDoc = {
        documentElement: { scrollWidth: 1280, clientWidth: 1280 },
        activeElement: null,
        querySelectorAll: () => [],
      } as unknown as Document;
      const tape = observer.exportTape('check this button', fakeWin, exportDoc);
      expect(tape.source).toBe('dev-extension');
      expect(tape.pinnedTarget?.target.selector).toBe('#pay-cta');
      expect(tape.pinnedTarget?.htmlComments).toEqual(['START {nodeName=tems:tp, id=750, name=Header}']);
    });

    it('validates postMessage relay envelopes strictly by window source, channelId, and direction', () => {
      const win = {};
      const otherWin = {};
      const env = createRelayEnvelope('chan_abc123', 'relay-to-main', { type: 'bridge_status', connected: true });

      expect(isValidRelayMessage({ source: win, data: env }, win, 'chan_abc123', 'relay-to-main')).toBe(true);
      expect(isValidRelayMessage({ source: otherWin, data: env }, win, 'chan_abc123', 'relay-to-main')).toBe(false);
      expect(isValidRelayMessage({ source: win, data: env }, win, 'wrong_chan', 'relay-to-main')).toBe(false);
      expect(isValidRelayMessage({ source: win, data: env }, win, 'chan_abc123', 'main-to-relay')).toBe(false);
      expect(isValidRelayMessage({ source: win, data: { payload: {} } }, win, 'chan_abc123', 'relay-to-main')).toBe(false);
    });

    it('keeps production dist/recorder/recorder.min.js untouched and strictly <= 2.5 KB Brotli', async () => {
      const minPath = path.resolve(process.cwd(), 'dist/recorder/recorder.min.js');
      const code = await readFile(minPath, 'utf8');
      const brotli = brotliCompressSync(Buffer.from(code, 'utf8'), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      });
      expect(brotli.byteLength).toBeLessThanOrEqual(2560);
      expect(code).not.toContain('dev-extension');
      expect(code).not.toContain('pinnedTarget');
      expect(code).not.toContain('postMessage');
    });
  });
});
