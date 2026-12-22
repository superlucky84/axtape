import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  AxTapeEnv,
  AxTapeSource,
  AxTapeV1,
  SessionInfo,
  StructuredError,
} from '../core/index.js';
import {
  PairingTokenManager,
  detectLanIp,
  isAllowedOrigin,
  isChromeExtensionOrigin,
  isLoopbackAddress,
  renderQrAscii,
  type PairingInfo,
} from './pairing.js';

export {
  PairingTokenManager,
  detectLanIp,
  isAllowedOrigin,
  isChromeExtensionOrigin,
  isLoopbackAddress,
  renderQrAscii,
  type PairingInfo,
  type PairingTokenRecord,
} from './pairing.js';

export {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_VITE_URL,
  resolveMcpBridge,
  type ResolvedMcpBridge,
  type ResolveMcpBridgeOptions,
} from './auto-bridge.js';

function loadPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // fallback
  }
  return '0.2.0';
}

const VALID_TAPE_SOURCES = new Set<AxTapeSource>([
  'dev-live',
  'dev-remote-qr',
  'dev-extension',
  'prod-recorder',
]);

export const AXTAPE_BRIDGE_VERSION = loadPackageVersion();

interface ConnectedSession {
  info: SessionInfo;
  ws: WebSocket;
  latestTape?: AxTapeV1;
}

interface PendingRpc {
  sessionId: string;
  resolve: (value: unknown) => void;
  reject: (err: StructuredError) => void;
  timer: NodeJS.Timeout;
}

export type WaitForTapeResult =
  | {
      timedOut: false;
      waitedMs: number;
      sessionId: string;
      tape: AxTapeV1;
    }
  | {
      timedOut: true;
      waitedMs: number;
      activeSessions: SessionInfo[];
      suggested_action: string;
    };

interface TapeWaiter {
  sessionId?: string;
  startedAt: number;
  timer: NodeJS.Timeout;
  resolve: (result: WaitForTapeResult) => void;
  cleanup: () => void;
}

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 240_000;

export interface AxtapeBridgeOptions {
  host?: string;
  port?: number;
  /** Enable LAN QR pairing with ephemeral 256-bit tokens (default: false, strictly 127.0.0.1). */
  lan?: boolean;
  /** Explicit LAN hostname/IP override (defaults to auto-detected IPv4). */
  lanHost?: string;
  /** Pairing token TTL in ms (default: 15 minutes). */
  pairingTtlMs?: number;
  /** Require ephemeral token even for loopback WS connections (used for strict testing). */
  requireTokenAlways?: boolean;
  rpcTimeoutMs?: number;
  /** Maximum HTTP JSON body size in bytes (default: 1 MiB). */
  maxBodyBytes?: number;
  tapesDir?: string;
  wsPath?: string;
  apiPrefix?: string;
}

export class AxtapeBridge {
  private readonly host: string;
  private readonly port: number;
  private readonly lan: boolean;
  private readonly lanHost: string;
  private readonly requireTokenAlways: boolean;
  private readonly rpcTimeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly tapesDir: string;
  private readonly wsPath: string;
  private readonly apiPrefix: string;
  private readonly tokenManager: PairingTokenManager;
  private readonly allowedOrigins: Set<string>;

  private readonly wss: WebSocketServer;
  private readonly sessions = new Map<string, ConnectedSession>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly tapeWaiters = new Set<TapeWaiter>();
  private lastPushedTape: { sessionId: string; tape: AxTapeV1 } | null = null;
  private server: http.Server | null = null;
  private activePort: number | null = null;

  constructor(options: AxtapeBridgeOptions = {}) {
    this.lan = Boolean(options.lan);
    this.lanHost = options.lanHost ?? detectLanIp();
    this.host = options.host ?? (this.lan ? '0.0.0.0' : '127.0.0.1');
    this.port = options.port ?? 4848;
    this.requireTokenAlways = Boolean(options.requireTokenAlways);
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 5000;
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    this.tapesDir = path.resolve(options.tapesDir ?? path.join(process.cwd(), '.axtape', 'tapes'));
    this.wsPath = options.wsPath ?? '/__axtape/ws';
    this.apiPrefix = options.apiPrefix ?? '/__axtape';
    this.tokenManager = new PairingTokenManager(options.pairingTtlMs ?? 15 * 60 * 1000);
    this.allowedOrigins = new Set<string>(['127.0.0.1', 'localhost', '::1']);
    if (this.lan) {
      this.allowedOrigins.add(this.lanHost.toLowerCase());
    }
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws, req) => this.handleWsConnection(ws, req));
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const hasToken = Boolean(reqUrl.searchParams.get('token'));
    const fromExtension = isChromeExtensionOrigin(req.headers.origin);
    const initialSource: AxTapeSource = fromExtension
      ? 'dev-extension'
      : hasToken
        ? 'dev-remote-qr'
        : 'dev-live';
    const sessionId = `s_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: ConnectedSession = {
      ws,
      info: {
        sessionId,
        url: req.headers.origin || 'unknown',
        userAgentFamily: 'Browser',
        source: initialSource,
        connectedAt: now,
        lastSeenAt: now,
        viewport: { width: 0, height: 0, dpr: 1 },
        anomalyCount: 0,
        hasSentTape: false,
      },
    };
    this.sessions.set(sessionId, record);

    ws.on('message', raw => {
      record.info.lastSeenAt = new Date().toISOString();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        const env = msg.env as AxTapeEnv | undefined;
        if (env && typeof env === 'object') {
          if (typeof env.url === 'string') record.info.url = env.url;
          if (typeof env.userAgentFamily === 'string') record.info.userAgentFamily = env.userAgentFamily;
          if (env.viewport && typeof env.viewport === 'object') record.info.viewport = env.viewport;
        }
        if (typeof msg.source === 'string' && VALID_TAPE_SOURCES.has(msg.source as AxTapeSource)) {
          record.info.source = msg.source as AxTapeSource;
        }
        if (typeof msg.anomalyCount === 'number' && Number.isFinite(msg.anomalyCount)) {
          record.info.anomalyCount = msg.anomalyCount;
        }
        return;
      }

      if (msg.type === 'tape_push' && msg.tape && typeof msg.tape === 'object') {
        const tape = msg.tape as AxTapeV1;
        if (tape.schema !== 'axtape@1' || !Array.isArray(tape.anomalies) || typeof tape.env?.url !== 'string') {
          return;
        }
        record.latestTape = tape;
        record.info.hasSentTape = true;
        record.info.anomalyCount = tape.anomalies.length;
        record.info.url = tape.env.url;
        this.lastPushedTape = { sessionId, tape };
        this.notifyTapeWaiters(sessionId, tape);
        return;
      }

      if (msg.type === 'rpc_response' && typeof msg.requestId === 'string') {
        const pending = this.pendingRpcs.get(msg.requestId);
        if (!pending || pending.sessionId !== sessionId) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.requestId);
        if (msg.error) {
          pending.reject(msg.error as StructuredError);
        } else {
          pending.resolve(msg.result);
        }
      }
    });

    ws.on('close', () => {
      this.sessions.delete(sessionId);
      if (this.lastPushedTape?.sessionId === sessionId) {
        this.lastPushedTape = null;
      }
      const now = Date.now();
      for (const waiter of Array.from(this.tapeWaiters)) {
        if (waiter.sessionId === sessionId) {
          waiter.cleanup();
          waiter.resolve({
            timedOut: true,
            waitedMs: Math.max(0, now - waiter.startedAt),
            activeSessions: this.listSessions(),
            suggested_action: `Session "${sessionId}" disconnected while waiting. Call axtape_wait_for_tape without sessionId to accept the reloaded tab.`,
          });
        }
      }
      for (const [reqId, pending] of this.pendingRpcs) {
        if (pending.sessionId === sessionId) {
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(reqId);
          pending.reject({
            code: 'SESSION_DISCONNECTED',
            message: `Session "${sessionId}" disconnected before replying.`,
            suggested_action: 'Reload the browser tab or call axtape_list_sessions.',
          });
        }
      }
    });
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}\r\n`,
    );
    socket.destroy();
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== this.wsPath) {
      return false;
    }

    const remoteAddr = req.socket.remoteAddress;
    const fromLoopback = isLoopbackAddress(remoteAddr);
    const origin = req.headers.origin;

    if (!isAllowedOrigin(origin, this.allowedOrigins, { fromLoopback })) {
      this.rejectUpgrade(socket, 403, 'Forbidden origin');
      return true;
    }

    if (!this.lan && !fromLoopback) {
      this.rejectUpgrade(socket, 403, 'LAN pairing disabled');
      return true;
    }

    const token = reqUrl.searchParams.get('token');
    const needsToken = this.requireTokenAlways || !fromLoopback;
    if (needsToken && !this.tokenManager.validate(token)) {
      this.rejectUpgrade(socket, 401, 'Invalid or expired pairing token');
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, ws => {
      this.wss.emit('connection', ws, req);
    });
    return true;
  }

  async issuePairing(
    options: { port?: number; protocol?: 'http' | 'https'; path?: string; ttlMs?: number } = {},
  ): Promise<PairingInfo> {
    const rec = this.tokenManager.issue(options.ttlMs);
    const port = options.port ?? this.activePort ?? this.port;
    const protocol = options.protocol ?? 'http';
    const basePath = options.path ?? '/';
    const sep = basePath.includes('?') ? '&' : '?';
    const url = `${protocol}://${this.lanHost}:${port}${basePath}${sep}__axtape_token=${rec.token}`;
    const qrAscii = await renderQrAscii(url);
    return {
      url,
      token: rec.token,
      expiresAt: new Date(rec.expiresAt).toISOString(),
      lanIp: this.lanHost,
      qrAscii,
    };
  }

  validatePairingToken(token: string | null | undefined, now?: number): boolean {
    return this.tokenManager.validate(token, now);
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map(s => ({ ...s.info }));
  }

  private resolveSession(sessionId?: string): ConnectedSession {
    if (sessionId) {
      const found = this.sessions.get(sessionId);
      if (!found) {
        throw {
          code: 'SESSION_NOT_FOUND',
          message: `Session "${sessionId}" is not connected.`,
          suggested_action: 'Call axtape_list_sessions to inspect active browser sessions.',
        } satisfies StructuredError;
      }
      return found;
    }

    const list = Array.from(this.sessions.values());
    if (list.length === 0) {
      throw {
        code: 'NO_CONNECTED_SESSION',
        message: 'No browser session is currently connected to the axtape bridge.',
        suggested_action:
          'Open your Vite dev app in Chrome (with axtape/vite enabled) and ensure the axtape pill shows connected.',
      } satisfies StructuredError;
    }
    list.sort((a, b) => b.info.lastSeenAt.localeCompare(a.info.lastSeenAt));
    return list[0]!;
  }

  async callSessionRpc(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    const session = this.resolveSession(sessionId);
    if (session.ws.readyState !== WebSocket.OPEN) {
      throw {
        code: 'SESSION_DISCONNECTED',
        message: `Session "${session.info.sessionId}" disconnected before handling "${method}".`,
        suggested_action: 'Reload the browser tab or call axtape_list_sessions.',
      } satisfies StructuredError;
    }

    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject({
          code: 'RPC_TIMEOUT',
          message: `Browser session "${session.info.sessionId}" did not respond to "${method}" within ${this.rpcTimeoutMs}ms.`,
          suggested_action: 'Check if the browser tab is frozen or background-throttled, then retry.',
        } satisfies StructuredError);
      }, this.rpcTimeoutMs);

      this.pendingRpcs.set(requestId, { sessionId: session.info.sessionId, resolve, reject, timer });
      session.ws.send(JSON.stringify({ type: 'rpc_request', requestId, method, params }));
    });
  }

  private notifyTapeWaiters(sessionId: string, tape: AxTapeV1): void {
    const now = Date.now();
    for (const waiter of Array.from(this.tapeWaiters)) {
      if (waiter.sessionId && waiter.sessionId !== sessionId) continue;
      waiter.cleanup();
      waiter.resolve({
        timedOut: false,
        waitedMs: Math.max(0, now - waiter.startedAt),
        sessionId,
        tape,
      });
    }
  }

  async waitForTape(
    options: { timeoutMs?: number; sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<WaitForTapeResult> {
    const rawTimeout =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.round(options.timeoutMs)
        : DEFAULT_WAIT_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(rawTimeout, MIN_WAIT_TIMEOUT_MS), MAX_WAIT_TIMEOUT_MS);
    const startedAt = Date.now();

    if (options.signal?.aborted) {
      return {
        timedOut: true,
        waitedMs: 0,
        activeSessions: this.listSessions(),
        suggested_action: 'Wait aborted before a tape arrived.',
      };
    }

    return new Promise<WaitForTapeResult>(resolve => {
      const onAbort = () => {
        waiter.cleanup();
        resolve({
          timedOut: true,
          waitedMs: Math.max(0, Date.now() - startedAt),
          activeSessions: this.listSessions(),
          suggested_action: 'Wait cancelled before a tape arrived.',
        });
      };

      const timer = setTimeout(() => {
        waiter.cleanup();
        resolve({
          timedOut: true,
          waitedMs: Math.max(0, Date.now() - startedAt),
          activeSessions: this.listSessions(),
          suggested_action:
            'Reproduce the issue in your browser or mobile WebView and click "Send to Agent" on <axtape-pill>, then call axtape_wait_for_tape again.',
        });
      }, timeoutMs);

      const waiter: TapeWaiter = {
        sessionId: options.sessionId,
        startedAt,
        timer,
        resolve,
        cleanup: () => {
          clearTimeout(timer);
          this.tapeWaiters.delete(waiter);
          options.signal?.removeEventListener('abort', onAbort);
        },
      };

      this.tapeWaiters.add(waiter);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async getLatestTape(options: { sessionId?: string; live?: boolean } = {}): Promise<AxTapeV1> {
    if (!options.live) {
      if (options.sessionId) {
        const sess = this.sessions.get(options.sessionId);
        if (sess?.latestTape) return sess.latestTape;
      } else if (this.lastPushedTape) {
        return this.lastPushedTape.tape;
      }
    }
    const tape = (await this.callSessionRpc('get_tape', {}, options.sessionId)) as AxTapeV1;
    return tape;
  }

  async saveTape(options: {
    sessionId?: string;
    dir?: string;
    filename?: string;
    live?: boolean;
  } = {}): Promise<{ filePath: string; tapeId: string; byteLength: number }> {
    const tape = await this.getLatestTape({ sessionId: options.sessionId, live: options.live });

    const rootDir = this.tapesDir;
    const targetDir = options.dir ? path.resolve(rootDir, options.dir) : rootDir;
    const relDir = path.relative(rootDir, targetDir);
    if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
      throw {
        code: 'INVALID_INPUT',
        message: `Refusing to save tape outside configured tapes directory (${rootDir}).`,
        suggested_action: 'Omit "dir" or pass a relative subdirectory inside .axtape/tapes.',
      } satisfies StructuredError;
    }

    const rawName = options.filename || `${tape.id}.json`;
    if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
      throw {
        code: 'INVALID_INPUT',
        message: `Invalid tape filename "${rawName}".`,
        suggested_action: 'Pass a plain filename without path separators or ".." (e.g., "checkout.json").',
      } satisfies StructuredError;
    }

    await mkdir(targetDir, { recursive: true });
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(targetDir, safeName.endsWith('.json') ? safeName : `${safeName}.json`);
    const relFile = path.relative(rootDir, filePath);
    if (relFile.startsWith('..') || path.isAbsolute(relFile)) {
      throw {
        code: 'INVALID_INPUT',
        message: 'Resolved tape path escapes tapes directory.',
        suggested_action: 'Use a plain filename inside the default tapes directory.',
      } satisfies StructuredError;
    }

    const json = JSON.stringify(tape, null, 2);
    await writeFile(filePath, json, 'utf8');
    return {
      filePath,
      tapeId: tape.id,
      byteLength: Buffer.byteLength(json, 'utf8'),
    };
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > this.maxBodyBytes) {
        throw {
          code: 'INVALID_INPUT',
          message: `Request body exceeds maximum size of ${this.maxBodyBytes} bytes.`,
          suggested_action: 'Reduce payload size and retry.',
        } satisfies StructuredError;
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, unknown>;
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  }

  async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (!reqUrl.pathname.startsWith(this.apiPrefix)) {
      return false;
    }

    // All HTTP control/MCP endpoints are strictly loopback-only!
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      this.sendJson(res, 403, {
        error: {
          code: 'INVALID_INPUT',
          message: 'Control endpoints are accessible from localhost only.',
          suggested_action: 'Connect via 127.0.0.1 for MCP/control requests.',
        },
      });
      return true;
    }

    const sub = reqUrl.pathname.slice(this.apiPrefix.length);
    try {
      if (req.method === 'GET' && sub === '/health') {
        const origin = req.headers.origin;
        if (isChromeExtensionOrigin(origin)) {
          res.setHeader('Access-Control-Allow-Origin', origin!);
          res.setHeader('Vary', 'Origin');
        }
        const localPort = req.socket?.localPort;
        const port =
          this.activePort ?? (typeof localPort === 'number' && localPort > 0 ? localPort : this.port);
        this.sendJson(res, 200, {
          ok: true,
          service: 'axtape-bridge',
          version: AXTAPE_BRIDGE_VERSION,
          port,
          sessions: this.sessions.size,
          lan: this.lan,
        });
        return true;
      }

      if (req.method === 'GET' && sub === '/pairing') {
        if (!this.lan) {
          this.sendJson(res, 400, {
            error: {
              code: 'INVALID_INPUT',
              message: 'LAN QR pairing is disabled.',
              suggested_action: 'Enable remote: true in axtape/vite or lan: true in AxtapeBridge.',
            },
          });
          return true;
        }
        const hostHeader = req.headers.host || '';
        const headerPort = Number(hostHeader.split(':')[1]);
        const info = await this.issuePairing({
          port: Number.isFinite(headerPort) && headerPort > 0 ? headerPort : undefined,
        });
        this.sendJson(res, 200, info);
        return true;
      }

      if (req.method === 'GET' && sub === '/sessions') {
        this.sendJson(res, 200, { sessions: this.listSessions() });
        return true;
      }

      if (req.method === 'GET' && sub === '/tape/latest') {
        const sessionId = reqUrl.searchParams.get('sessionId') || undefined;
        const live = reqUrl.searchParams.get('live') === '1';
        const tape = await this.getLatestTape({ sessionId, live });
        this.sendJson(res, 200, tape);
        return true;
      }

      if (req.method === 'GET' && sub === '/tape/wait') {
        if (req.headers.origin && !isAllowedOrigin(req.headers.origin, this.allowedOrigins)) {
          this.sendJson(res, 403, {
            error: {
              code: 'INVALID_INPUT',
              message: 'Forbidden origin for wait endpoint.',
              suggested_action: 'Call /__axtape/tape/wait from localhost MCP tooling only.',
            },
          });
          return true;
        }
        if (res.destroyed || req.destroyed) {
          return true;
        }
        const sessionId = reqUrl.searchParams.get('sessionId') || undefined;
        const timeoutParam = reqUrl.searchParams.get('timeoutMs');
        const parsedTimeout =
          timeoutParam !== null && timeoutParam.trim() !== '' ? Number(timeoutParam) : undefined;
        const ac = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.once('close', onResClose);
        try {
          const result = await this.waitForTape({
            sessionId,
            timeoutMs:
              typeof parsedTimeout === 'number' && Number.isFinite(parsedTimeout)
                ? parsedTimeout
                : undefined,
            signal: ac.signal,
          });
          if (!res.writableEnded && !res.destroyed) {
            this.sendJson(res, 200, result);
          }
        } finally {
          res.off('close', onResClose);
        }
        return true;
      }

      if (req.method === 'POST' && sub === '/rpc') {
        const body = await this.readJsonBody(req);
        const method = String(body.method ?? '');
        const params = (body.params as Record<string, unknown> | undefined) ?? {};
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
        const result = await this.callSessionRpc(method, params, sessionId);
        this.sendJson(res, 200, { result });
        return true;
      }

      if (req.method === 'POST' && sub === '/tape/save') {
        const body = await this.readJsonBody(req);
        const saved = await this.saveTape({
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          dir: typeof body.dir === 'string' ? body.dir : undefined,
          filename: typeof body.filename === 'string' ? body.filename : undefined,
          live: Boolean(body.live),
        });
        this.sendJson(res, 200, saved);
        return true;
      }

      return false;
    } catch (err) {
      const structured =
        err && typeof err === 'object' && 'code' in err
          ? (err as StructuredError)
          : ({
              code: 'INVALID_INPUT',
              message: String(err),
              suggested_action: 'Inspect request payload and bridge logs.',
            } satisfies StructuredError);
      const status =
        structured.code === 'NO_CONNECTED_SESSION' || structured.code === 'SESSION_NOT_FOUND'
          ? 404
          : structured.code === 'RPC_TIMEOUT'
            ? 504
            : 400;
      this.sendJson(res, status, { error: structured });
      return true;
    }
  }

  attachToServer(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    const currentAddr = server.address();
    if (currentAddr && typeof currentAddr === 'object' && currentAddr.port > 0) {
      this.activePort = currentAddr.port;
    }
    server.once('listening', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        this.activePort = addr.port;
      }
    });
  }

  async listen(
    port = this.port,
    host = this.host,
  ): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      const addr = this.server.address();
      const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
      return { host, port: resolvedPort, baseUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${resolvedPort}` };
    }
    const server = http.createServer(async (req, res) => {
      const handled = await this.handleHttpRequest(req, res);
      if (!handled) {
        res.statusCode = 404;
        res.end('Not found');
      }
    });
    this.attachToServer(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });
    this.server = server;
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    this.activePort = actualPort;
    return {
      host,
      port: actualPort,
      baseUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`,
    };
  }

  async close(): Promise<void> {
    const now = Date.now();
    for (const waiter of Array.from(this.tapeWaiters)) {
      waiter.cleanup();
      waiter.resolve({
        timedOut: true,
        waitedMs: Math.max(0, now - waiter.startedAt),
        activeSessions: [],
        suggested_action: 'Bridge shut down while waiting for a tape. Restart the dev server and retry.',
      });
    }
    this.tapeWaiters.clear();
    for (const [, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject({
        code: 'SESSION_DISCONNECTED',
        message: 'Bridge is shutting down.',
        suggested_action: 'Restart the dev server and reconnect.',
      });
    }
    this.pendingRpcs.clear();
    for (const [, sess] of this.sessions) {
      sess.ws.terminate();
    }
    this.sessions.clear();
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
    if (this.server) {
      this.server.closeIdleConnections?.();
      this.server.closeAllConnections?.();
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}
