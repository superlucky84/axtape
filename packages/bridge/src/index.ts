import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  BugTapeEnv,
  BugTapeSource,
  BugTapeV1,
  SessionInfo,
  StructuredError,
} from '@bugtape/core';

interface ConnectedSession {
  info: SessionInfo;
  ws: WebSocket;
  latestTape?: BugTapeV1;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: StructuredError) => void;
  timer: NodeJS.Timeout;
}

export interface BugtapeBridgeOptions {
  host?: string;
  port?: number;
  rpcTimeoutMs?: number;
  tapesDir?: string;
  wsPath?: string;
  apiPrefix?: string;
}

export class BugtapeBridge {
  private readonly host: string;
  private readonly port: number;
  private readonly rpcTimeoutMs: number;
  private readonly tapesDir: string;
  private readonly wsPath: string;
  private readonly apiPrefix: string;

  private readonly wss: WebSocketServer;
  private readonly sessions = new Map<string, ConnectedSession>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private lastPushedTape: { sessionId: string; tape: BugTapeV1 } | null = null;
  private server: http.Server | null = null;

  constructor(options: BugtapeBridgeOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 4848;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 5000;
    this.tapesDir = options.tapesDir ?? path.resolve(process.cwd(), '.bugtape', 'tapes');
    this.wsPath = options.wsPath ?? '/__bugtape/ws';
    this.apiPrefix = options.apiPrefix ?? '/__bugtape';
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws, req) => this.handleWsConnection(ws, req));
  }

  private handleWsConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const sessionId = `s_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: ConnectedSession = {
      ws,
      info: {
        sessionId,
        url: req.headers.origin || 'unknown',
        userAgentFamily: 'Browser',
        source: 'dev-live',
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
        const env = msg.env as BugTapeEnv | undefined;
        if (env) {
          record.info.url = env.url;
          record.info.userAgentFamily = env.userAgentFamily;
          record.info.viewport = env.viewport;
        }
        if (typeof msg.source === 'string') {
          record.info.source = msg.source as BugTapeSource;
        }
        if (typeof msg.anomalyCount === 'number') {
          record.info.anomalyCount = msg.anomalyCount;
        }
        return;
      }

      if (msg.type === 'tape_push' && msg.tape) {
        const tape = msg.tape as BugTapeV1;
        record.latestTape = tape;
        record.info.hasSentTape = true;
        record.info.anomalyCount = tape.anomalies.length;
        record.info.url = tape.env.url;
        this.lastPushedTape = { sessionId, tape };
        return;
      }

      if (msg.type === 'rpc_response' && typeof msg.requestId === 'string') {
        const pending = this.pendingRpcs.get(msg.requestId);
        if (!pending) return;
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
    });
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== this.wsPath) {
      return false;
    }
    this.wss.handleUpgrade(req, socket, head, ws => {
      this.wss.emit('connection', ws, req);
    });
    return true;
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
          suggested_action: 'Call bugtape_list_sessions to inspect active browser sessions.',
        } satisfies StructuredError;
      }
      return found;
    }

    const list = Array.from(this.sessions.values());
    if (list.length === 0) {
      throw {
        code: 'NO_CONNECTED_SESSION',
        message: 'No browser session is currently connected to the bugtape bridge.',
        suggested_action:
          'Open your Vite dev app in Chrome (with @bugtape/vite enabled) and ensure the bugtape pill shows connected.',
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
        suggested_action: 'Reload the browser tab or call bugtape_list_sessions.',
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

      this.pendingRpcs.set(requestId, { resolve, reject, timer });
      session.ws.send(JSON.stringify({ type: 'rpc_request', requestId, method, params }));
    });
  }

  async getLatestTape(options: { sessionId?: string; live?: boolean } = {}): Promise<BugTapeV1> {
    if (!options.live) {
      if (options.sessionId) {
        const sess = this.sessions.get(options.sessionId);
        if (sess?.latestTape) return sess.latestTape;
      } else if (this.lastPushedTape) {
        return this.lastPushedTape.tape;
      }
    }
    const tape = (await this.callSessionRpc('get_tape', {}, options.sessionId)) as BugTapeV1;
    return tape;
  }

  async saveTape(options: {
    sessionId?: string;
    dir?: string;
    filename?: string;
    live?: boolean;
  } = {}): Promise<{ filePath: string; tapeId: string; byteLength: number }> {
    const tape = await this.getLatestTape({ sessionId: options.sessionId, live: options.live });
    const dir = options.dir ? path.resolve(options.dir) : this.tapesDir;
    await mkdir(dir, { recursive: true });
    const safeName = (options.filename || `${tape.id}.json`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(dir, safeName.endsWith('.json') ? safeName : `${safeName}.json`);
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
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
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

    const sub = reqUrl.pathname.slice(this.apiPrefix.length);
    try {
      if (req.method === 'GET' && sub === '/health') {
        this.sendJson(res, 200, { ok: true, sessions: this.sessions.size });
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
  }

  async listen(port = this.port, host = this.host): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      const addr = this.server.address();
      const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
      return { host, port: resolvedPort, baseUrl: `http://${host}:${resolvedPort}` };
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
    return { host, port: actualPort, baseUrl: `http://${host}:${actualPort}` };
  }

  async close(): Promise<void> {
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
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}
