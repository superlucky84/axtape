import type { StructuredError } from '../core/index.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const AXTAPE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'axtape_list_sessions',
    description:
      'List all desktop Chrome and mobile WebView sessions currently connected to the local axtape bridge.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'axtape_get_latest_tape',
    description:
      'Fetch the latest human-sent or live axtape@1 flight tape (~2KB semantic events, viewport info, and layout/runtime anomalies).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional target session ID.' },
        live: {
          type: 'boolean',
          description: 'If true, pull a fresh snapshot directly from the live browser session.',
        },
      },
    },
  },
  {
    name: 'axtape_layout_audit',
    description:
      'Run layoutAudit() on a live browser session to detect sticky/fixed occlusion, horizontal overflow, clipped buttons, and keyboard-hidden inputs.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional target session ID.' },
      },
    },
  },
  {
    name: 'axtape_scroll_map',
    description:
      'Read the scroll position of the page and of nested scrollable containers, and list sticky/fixed overlays, on a live browser session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional target session ID.' },
      },
    },
  },
  {
    name: 'axtape_inspect_styles',
    description:
      'Run CSS X-ray on a selector: box model, flex/grid ancestor chain, stacking-context creators, clipping ancestors, and typography/contrast.',
    inputSchema: {
      type: 'object',
      required: ['selector'],
      properties: {
        selector: { type: 'string', description: 'CSS selector to inspect.' },
        sessionId: { type: 'string', description: 'Optional target session ID.' },
      },
    },
  },
  {
    name: 'axtape_act_and_trace',
    description:
      'Execute a targeted interaction (click, input, scroll, focus) in the live browser/WebView and return occlusion checks, DOM mutations, network count, and dead-click diagnostics.',
    inputSchema: {
      type: 'object',
      required: ['action', 'selector'],
      properties: {
        action: { type: 'string', enum: ['click', 'input', 'scroll', 'focus'] },
        selector: { type: 'string', description: 'CSS selector for the target element.' },
        value: { type: 'string', description: 'Input value (for action="input").' },
        scrollTop: { type: 'number', description: 'Scroll offset in px (for action="scroll").' },
        settleMs: { type: 'number', description: 'Settle wait in ms (default 120).' },
        sessionId: { type: 'string', description: 'Optional target session ID.' },
      },
    },
  },
  {
    name: 'axtape_save_tape',
    description:
      'Persist the latest axtape@1 tape to .axtape/tapes/<id>.json for deterministic local replay with axtape repro.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional target session ID.' },
        filename: { type: 'string', description: 'Optional output filename.' },
        dir: { type: 'string', description: 'Optional output directory.' },
        live: { type: 'boolean', description: 'If true, pull a fresh tape before saving.' },
      },
    },
  },
  {
    name: 'axtape_wait_for_tape',
    description:
      'Hands-free pair debugging: block until the human reproduces the bug in Chrome or a mobile WebView and clicks "Send to Agent" on <axtape-pill>, returning the fresh axtape@1 tape immediately or a structured timeout payload.',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutMs: {
          type: 'number',
          description: 'Max wait time in milliseconds (default 60000, range 100..240000).',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session ID filter. Omit to accept the next tape pushed from any connected tab or mobile WebView.',
        },
      },
    },
  },
];

export interface AxtapeMcpServerOptions {
  bridgeUrl?: string;
}

export class AxtapeMcpHandler {
  private readonly bridgeUrl: string;

  constructor(options: AxtapeMcpServerOptions = {}) {
    this.bridgeUrl = (options.bridgeUrl ?? process.env.AXTAPE_BRIDGE_URL ?? 'http://127.0.0.1:5173').replace(/\/$/, '');
  }

  private async bridgeFetch(path: string, init?: RequestInit): Promise<{ ok: boolean; data: unknown }> {
    try {
      const res = await fetch(`${this.bridgeUrl}/__axtape${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(init?.headers ?? {}),
        },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        const structured: StructuredError = {
          code: 'BRIDGE_UNREACHABLE',
          message: `Unexpected non-JSON response (HTTP ${res.status}, content-type: ${contentType || 'none'}) from ${this.bridgeUrl}/__axtape${path}.`,
          suggested_action:
            'Verify axtape/vite is added to your Vite plugins and AXTAPE_BRIDGE_URL points to the running dev server.',
        };
        return { ok: false, data: { error: structured } };
      }
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      const structured: StructuredError = {
        code: 'BRIDGE_UNREACHABLE',
        message: `Could not reach axtape bridge at ${this.bridgeUrl}: ${String(err)}`,
        suggested_action:
          'Start `axtape bridge` or your Vite dev server with axtape/vite enabled (or set AXTAPE_BRIDGE_URL to the running bridge URL).',
      };
      return { ok: false, data: { error: structured } };
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; payload: unknown }> {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;

    switch (name) {
      case 'axtape_list_sessions': {
        const res = await this.bridgeFetch('/sessions', { signal });
        return { isError: !res.ok, payload: res.data };
      }
      case 'axtape_get_latest_tape': {
        const qs = new URLSearchParams();
        if (sessionId) qs.set('sessionId', sessionId);
        if (args.live) qs.set('live', '1');
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await this.bridgeFetch(`/tape/latest${suffix}`, { signal });
        return { isError: !res.ok, payload: res.data };
      }
      case 'axtape_layout_audit': {
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          signal,
          body: JSON.stringify({ sessionId, method: 'layout_audit', params: {} }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'axtape_scroll_map': {
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          signal,
          body: JSON.stringify({ sessionId, method: 'scroll_map', params: {} }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'axtape_inspect_styles': {
        if (typeof args.selector !== 'string' || !args.selector.trim()) {
          return {
            isError: true,
            payload: {
              error: {
                code: 'INVALID_INPUT',
                message: 'Missing required parameter: selector',
                suggested_action: 'Pass a CSS selector, e.g., { "selector": "#checkout-btn" }.',
              } satisfies StructuredError,
            },
          };
        }
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          signal,
          body: JSON.stringify({
            sessionId,
            method: 'inspect_styles',
            params: { selector: args.selector },
          }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'axtape_act_and_trace': {
        if (typeof args.selector !== 'string' || typeof args.action !== 'string') {
          return {
            isError: true,
            payload: {
              error: {
                code: 'INVALID_INPUT',
                message: 'Missing required parameters: action and selector.',
                suggested_action: 'Pass { "action": "click", "selector": "#pay-btn" }.',
              } satisfies StructuredError,
            },
          };
        }
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          signal,
          body: JSON.stringify({
            sessionId,
            method: 'act_and_trace',
            params: {
              action: args.action,
              selector: args.selector,
              value: args.value,
              scrollTop: args.scrollTop,
              settleMs: args.settleMs,
            },
          }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'axtape_save_tape': {
        const res = await this.bridgeFetch('/tape/save', {
          method: 'POST',
          signal,
          body: JSON.stringify({
            sessionId,
            filename: args.filename,
            dir: args.dir,
            live: Boolean(args.live),
          }),
        });
        return { isError: !res.ok, payload: res.data };
      }
      case 'axtape_wait_for_tape': {
        const qs = new URLSearchParams();
        if (sessionId) qs.set('sessionId', sessionId);
        if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
          qs.set('timeoutMs', String(Math.round(args.timeoutMs)));
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await this.bridgeFetch(`/tape/wait${suffix}`, { signal });
        return { isError: !res.ok, payload: res.data };
      }
      default:
        return {
          isError: true,
          payload: {
            error: {
              code: 'INVALID_INPUT',
              message: `Unknown MCP tool: "${name}"`,
              suggested_action: `Use one of: ${AXTAPE_MCP_TOOLS.map(t => t.name).join(', ')}`,
            } satisfies StructuredError,
          },
        };
    }
  }

  async handleJsonRpc(req: JsonRpcRequest, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    if (req.method === 'notifications/initialized') {
      return null;
    }

    const id = req.id ?? null;

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'axtape-mcp', version: '0.5.0' },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: AXTAPE_MCP_TOOLS } };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const { isError, payload } = await this.callTool(name, args, signal);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }
}
