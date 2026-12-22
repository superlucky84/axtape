import type {
  ActAndTraceInput,
  AxTapeAdapter,
  AxTapeSource,
  AxTapeV1,
  PinnedTargetContext,
} from './schema.js';
import { LiveObserver } from './observer.js';
import { mountAxtapePill } from './pill.js';
import {
  actAndTrace,
  capturePinnedTarget,
  formatClipboardPin,
  inspectStyles,
  layoutAudit,
  scrollMap,
} from './probes.js';
import { createRelayEnvelope, isValidRelayMessage } from './relay.js';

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
      transport?: 'ws' | 'extension';
      channelId?: string;
      source?: AxTapeSource;
    };
    __AXTAPE__?: {
      observer: LiveObserver;
      registerAdapter: (adapter: AxTapeAdapter) => () => void;
      layoutAudit: typeof layoutAudit;
      scrollMap: typeof scrollMap;
      inspectStyles: typeof inspectStyles;
      actAndTrace: typeof actAndTrace;
      capturePinnedTarget: typeof capturePinnedTarget;
      formatClipboardPin: typeof formatClipboardPin;
      pinElement: (el: Element | null) => PinnedTargetContext | null;
      getPinnedTarget: () => PinnedTargetContext | null;
      sendToAgent: (note?: string) => AxTapeV1;
      detach: () => void;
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

interface ClientTransport {
  send(payload: Record<string, unknown>): void;
  close(): void;
}

function getPostMessageTargetOrigin(): string {
  try {
    const origin = window.location?.origin;
    return origin && origin !== 'null' ? origin : '*';
  } catch {
    return '*';
  }
}

export function initAxtapeClient(): void {
  if (typeof window === 'undefined' || window.__AXTAPE__) return;

  const cfg = window.__AXTAPE_CONFIG__ ?? {};
  const isExtension = cfg.transport === 'extension';
  const token = isExtension ? null : extractAndScrubPairingToken();
  const source: AxTapeSource =
    cfg.source ?? (isExtension ? 'dev-extension' : token ? 'dev-remote-qr' : 'dev-live');

  let pill: ReturnType<typeof mountAxtapePill> | null = null;
  let transport: ClientTransport | null = null;
  let isDetached = false;
  let lastStatus: { connected: boolean; label?: string } | null = null;
  let lastAnomalyCount = 0;

  const updateStatus = (connected: boolean, label?: string) => {
    lastStatus = { connected, label };
    pill?.setStatus(connected, label);
  };

  const updateAnomalyCount = (count: number) => {
    lastAnomalyCount = count;
    pill?.setAnomalyCount(count);
  };

  const observer = new LiveObserver({
    source,
    ...(typeof cfg.hangingRequestMs === 'number' ? { hangingRequestMs: cfg.hangingRequestMs } : {}),
    onAnomaly(anomalies) {
      updateAnomalyCount(anomalies.length);
    },
    onPinTraceUpdate(sampleCount) {
      const currentPin = observer.getPinnedTarget();
      if (currentPin) {
        pill?.setPinnedTarget(currentPin.target.selector, sampleCount);
      }
    },
  });
  observer.start();

  const sendJson = (payload: Record<string, unknown>) => {
    transport?.send(payload);
  };

  const sendHello = () => {
    const env = observer.snapshotEnv();
    const anomalyCount = document.documentElement ? layoutAudit().anomalies.length : 0;
    updateAnomalyCount(anomalyCount);
    sendJson({
      type: 'hello',
      source,
      env,
      anomalyCount,
    });
  };

  const pinElement = (el: Element | null): PinnedTargetContext | null => {
    const pinned = observer.pinElement(el, document, window);
    pill?.setPinnedTarget(pinned ? pinned.target.selector : null, pinned?.scrollTrace?.length);
    return pinned;
  };

  const sendToAgent = (note?: string): AxTapeV1 => {
    const tape = observer.exportTape(note);
    updateAnomalyCount(tape.anomalies.length);
    sendJson({ type: 'tape_push', tape });
    pill?.flashSent();
    return tape;
  };

  const handleRpcRequest = async (msg: RpcRequest) => {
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
  };

  const mountPill = () => {
    if (isDetached) return;
    pill = mountAxtapePill({
      onSendToAgent: note => {
        sendToAgent(note);
      },
      onPickElement: el => pinElement(el),
      onClearPin: () => {
        observer.pinElement(null);
      },
      onCopyPin: note => {
        const pinned = observer.getPinnedTarget();
        if (!pinned) return null;
        return formatClipboardPin(pinned, {
          url: window.location.href,
          note,
        });
      },
    });
    if (lastStatus) {
      pill.setStatus(lastStatus.connected, lastStatus.label);
    }
    if (lastAnomalyCount > 0) {
      pill.setAnomalyCount(lastAnomalyCount);
    }
    const existingPin = observer.getPinnedTarget();
    if (existingPin) {
      pill.setPinnedTarget(existingPin.target.selector, existingPin.scrollTrace?.length);
    }
  };

  const onDomContentLoaded = () => {
    mountPill();
  };

  const detach = () => {
    if (isDetached) return;
    isDetached = true;
    document.removeEventListener('DOMContentLoaded', onDomContentLoaded);
    transport?.close();
    transport = null;
    observer.stop();
    pill?.destroy();
    pill = null;
    delete window.__AXTAPE__;
  };

  if (cfg.showPill !== false) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true });
    } else {
      mountPill();
    }
  }

  if (isExtension) {
    const channelId = typeof cfg.channelId === 'string' && cfg.channelId.length > 0 ? cfg.channelId : '';
    const onMessage = (event: MessageEvent) => {
      if (!isValidRelayMessage(event, window, channelId, 'relay-to-main')) {
        return;
      }
      const msg = event.data.payload;
      if (msg.type === 'bridge_status') {
        const connected = Boolean(msg.connected);
        const label = typeof msg.label === 'string' ? msg.label : connected ? 'axtape' : 'offline';
        updateStatus(connected, label);
        if (connected) {
          sendHello();
        }
        return;
      }
      if (msg.type === 'detach') {
        detach();
        return;
      }
      if (msg.type === 'rpc_request' && typeof msg.requestId === 'string' && typeof msg.method === 'string') {
        void handleRpcRequest(msg as unknown as RpcRequest);
      }
    };

    window.addEventListener('message', onMessage);
    transport = {
      send(payload: Record<string, unknown>) {
        if (!channelId) return;
        window.postMessage(
          createRelayEnvelope(channelId, 'main-to-relay', payload),
          getPostMessageTargetOrigin(),
        );
      },
      close() {
        window.removeEventListener('message', onMessage);
      },
    };

    // Announce readiness to the isolated-world content relay so it can sync bridge status & forward hello.
    const env = observer.snapshotEnv();
    const audit = document.documentElement ? layoutAudit() : null;
    transport.send({
      type: 'client_ready',
      source,
      env,
      anomalyCount: audit?.anomalies.length ?? 0,
    });
  } else {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const defaultWs = `${protocol}//${window.location.host}/__axtape/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    const wsUrl = cfg.wsUrl ?? defaultWs;

    let ws: WebSocket | null = null;
    let closedByDetach = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let everOpened = false;
    let consecutiveFailures = 0;
    const maxInitialFailures = 5;

    const connect = () => {
      if (closedByDetach) return;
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
        updateStatus(true, token ? 'QR paired' : 'axtape');
        sendHello();
      });

      ws.addEventListener('close', () => {
        if (closedByDetach) return;
        if (!openedThisAttempt) {
          consecutiveFailures++;
          if (!everOpened && consecutiveFailures >= maxInitialFailures) {
            updateStatus(false, token ? 'auth failed' : 'offline');
            return;
          }
        }
        updateStatus(false, 'offline');
        const delayMs = Math.min(1500 * 2 ** Math.min(consecutiveFailures, 4), 15_000);
        reconnectTimer = setTimeout(connect, delayMs);
      });

      ws.addEventListener('message', ev => {
        let msg: RpcRequest;
        try {
          msg = JSON.parse(String(ev.data)) as RpcRequest;
        } catch {
          return;
        }
        if (msg.type !== 'rpc_request') return;
        void handleRpcRequest(msg);
      });
    };

    transport = {
      send(payload: Record<string, unknown>) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      },
      close() {
        closedByDetach = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        ws?.close();
        ws = null;
      },
    };

    connect();
  }

  window.__AXTAPE__ = {
    observer,
    registerAdapter: adapter => observer.registerAdapter(adapter),
    layoutAudit,
    scrollMap,
    inspectStyles,
    actAndTrace,
    capturePinnedTarget,
    formatClipboardPin,
    pinElement,
    getPinnedTarget: () => observer.getPinnedTarget(),
    sendToAgent,
    detach,
  };
}

initAxtapeClient();
