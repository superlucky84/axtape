import type { ActAndTraceInput, AxTapeAdapter, AxTapeV1 } from './schema.js';
import { LiveObserver } from './observer.js';
import { mountAxtapePill } from './pill.js';
import { actAndTrace, inspectStyles, layoutAudit, scrollMap } from './probes.js';

interface RpcRequest {
  type: 'rpc_request';
  requestId: string;
  method: string;
  params?: Record<string, unknown>;
}

declare global {
  interface Window {
    __AXTAPE_CONFIG__?: {
      wsUrl?: string;
      showPill?: boolean;
      hangingRequestMs?: number;
    };
    __AXTAPE__?: {
      observer: LiveObserver;
      registerAdapter: (adapter: AxTapeAdapter) => () => void;
      layoutAudit: typeof layoutAudit;
      scrollMap: typeof scrollMap;
      inspectStyles: typeof inspectStyles;
      actAndTrace: typeof actAndTrace;
      sendToAgent: (note?: string) => AxTapeV1;
    };
  }
}

const TOKEN_STORAGE_KEY = '__axtape_token';

function extractAndScrubPairingToken(): string | null {
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get(TOKEN_STORAGE_KEY);
    if (fromQuery) {
      try {
        window.sessionStorage?.setItem(TOKEN_STORAGE_KEY, fromQuery);
      } catch {
        // ignore storage restrictions (private browsing)
      }
      url.searchParams.delete(TOKEN_STORAGE_KEY);
      const cleanPath = `${url.pathname}${url.search}${url.hash}`;
      try {
        window.history?.replaceState(window.history.state, '', cleanPath);
      } catch {
        // ignore history restrictions
      }
      return fromQuery;
    }
    try {
      return window.sessionStorage?.getItem(TOKEN_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

export function initAxtapeClient(): void {
  if (typeof window === 'undefined' || window.__AXTAPE__) return;

  const cfg = window.__AXTAPE_CONFIG__ ?? {};
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = extractAndScrubPairingToken();
  const defaultWs = `${protocol}//${window.location.host}/__axtape/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const wsUrl = cfg.wsUrl ?? defaultWs;

  const observer = new LiveObserver({
    source: token ? 'dev-remote-qr' : 'dev-live',
    ...(typeof cfg.hangingRequestMs === 'number' ? { hangingRequestMs: cfg.hangingRequestMs } : {}),
    onAnomaly(anomalies) {
      pill?.setAnomalyCount(anomalies.length);
    },
  });
  observer.start();

  let ws: WebSocket | null = null;
  let pill: ReturnType<typeof mountAxtapePill> | null = null;
  let everOpened = false;
  let consecutiveFailures = 0;
  const maxInitialFailures = 5;

  const sendJson = (payload: unknown) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const sendToAgent = (note?: string): AxTapeV1 => {
    const tape = observer.exportTape(note);
    pill?.setAnomalyCount(tape.anomalies.length);
    sendJson({ type: 'tape_push', tape });
    pill?.flashSent();
    return tape;
  };

  if (cfg.showPill !== false) {
    const mount = () => {
      pill = mountAxtapePill({
        onSendToAgent: note => {
          sendToAgent(note);
        },
      });
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
    } else {
      mount();
    }
  }

  const connect = () => {
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      return;
    }

    let openedThisAttempt = false;

    ws.addEventListener('open', () => {
      openedThisAttempt = true;
      everOpened = true;
      consecutiveFailures = 0;
      pill?.setStatus(true, token ? 'QR paired' : 'axtape');
      const env = observer.snapshotEnv();
      const audit = layoutAudit();
      pill?.setAnomalyCount(audit.anomalies.length);
      sendJson({
        type: 'hello',
        source: token ? 'dev-remote-qr' : 'dev-live',
        env,
        anomalyCount: audit.anomalies.length,
      });
    });

    ws.addEventListener('close', () => {
      if (!openedThisAttempt) {
        consecutiveFailures++;
        if (!everOpened && consecutiveFailures >= maxInitialFailures) {
          pill?.setStatus(false, token ? 'auth failed' : 'offline');
          return;
        }
      }
      pill?.setStatus(false, 'offline');
      const delayMs = Math.min(1500 * 2 ** Math.min(consecutiveFailures, 4), 15_000);
      setTimeout(connect, delayMs);
    });

    ws.addEventListener('message', async ev => {
      let msg: RpcRequest;
      try {
        msg = JSON.parse(String(ev.data)) as RpcRequest;
      } catch {
        return;
      }
      if (msg.type !== 'rpc_request') return;

      try {
        let result: unknown;
        switch (msg.method) {
          case 'get_tape': {
            result = observer.exportTape(
              typeof msg.params?.note === 'string' ? msg.params.note : undefined,
            );
            break;
          }
          case 'layout_audit': {
            result = layoutAudit();
            break;
          }
          case 'scroll_map': {
            result = scrollMap();
            break;
          }
          case 'inspect_styles': {
            const selector = String(msg.params?.selector ?? '');
            const inspected = inspectStyles(selector);
            if (!inspected.ok) {
              sendJson({
                type: 'rpc_response',
                requestId: msg.requestId,
                error: {
                  code: 'TARGET_NOT_FOUND',
                  message: `Element matching "${selector}" was not found.`,
                  suggested_action:
                    inspected.candidates.length > 0
                      ? `Try one of these visible selectors: ${inspected.candidates.join(', ')}`
                      : 'Call axtape_layout_audit to inspect visible elements.',
                  candidates: inspected.candidates,
                },
              });
              return;
            }
            result = inspected.result;
            break;
          }
          case 'act_and_trace': {
            const traced = await actAndTrace(msg.params as unknown as ActAndTraceInput);
            await observer.waitForStable(500);
            result = traced;
            break;
          }
          default:
            sendJson({
              type: 'rpc_response',
              requestId: msg.requestId,
              error: {
                code: 'INVALID_INPUT',
                message: `Unknown RPC method: ${msg.method}`,
                suggested_action: 'Use a supported axtape MCP tool.',
              },
            });
            return;
        }
        sendJson({ type: 'rpc_response', requestId: msg.requestId, result });
      } catch (err) {
        sendJson({
          type: 'rpc_response',
          requestId: msg.requestId,
          error: {
            code: 'INVALID_INPUT',
            message: String(err),
            suggested_action: 'Check selector and action parameters and retry.',
          },
        });
      }
    });
  };

  connect();

  window.__AXTAPE__ = {
    observer,
    registerAdapter: adapter => observer.registerAdapter(adapter),
    layoutAudit,
    scrollMap,
    inspectStyles,
    actAndTrace,
    sendToAgent,
  };
}

initAxtapeClient();
