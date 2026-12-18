import type { StructuredError } from '@bugtape/core';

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

export const BUGTAPE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'bugtape_list_sessions',
    description:
      'List all desktop Chrome and mobile WebView sessions currently connected to the local bugtape bridge.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'bugtape_get_latest_tape',
    description:
      'Fetch the latest human-sent or live bugtape@1 flight tape (~2KB semantic events, viewport info, and layout/runtime anomalies).',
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
    name: 'bugtape_layout_audit',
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
    name: 'bugtape_scroll_map',
    description:
      'Inspect nested scrollable containers and sticky/fixed overlays on a live browser session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional target session ID.' },
      },
    },
  },
  {
    name: 'bugtape_inspect_styles',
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
    name: 'bugtape_act_and_trace',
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
    name: 'bugtape_save_tape',
    description:
      'Persist the latest bugtape@1 tape to .bugtape/tapes/<id>.json for deterministic local replay with bugtape repro.',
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
];

export interface BugtapeMcpServerOptions {
  bridgeUrl?: string;
}

export class BugtapeMcpHandler {
  private readonly bridgeUrl: string;

  constructor(options: BugtapeMcpServerOptions = {}) {
    this.bridgeUrl = (options.bridgeUrl ?? process.env.BUGTAPE_BRIDGE_URL ?? 'http://127.0.0.1:5173').replace(/\/$/, '');
  }

  private async bridgeFetch(path: string, init?: RequestInit): Promise<{ ok: boolean; data: unknown }> {
    try {
      const res = await fetch(`${this.bridgeUrl}/__bugtape${path}`, {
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
          message: `Unexpected non-JSON response (HTTP ${res.status}, content-type: ${contentType || 'none'}) from ${this.bridgeUrl}/__bugtape${path}.`,
          suggested_action:
            'Verify @bugtape/vite is added to your Vite plugins and BUGTAPE_BRIDGE_URL points to the running dev server.',
        };
        return { ok: false, data: { error: structured } };
      }
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      const structured: StructuredError = {
        code: 'BRIDGE_UNREACHABLE',
        message: `Could not reach bugtape bridge at ${this.bridgeUrl}: ${String(err)}`,
        suggested_action:
          'Start your Vite dev server with @bugtape/vite enabled (or set BUGTAPE_BRIDGE_URL to the running dev server URL).',
      };
      return { ok: false, data: { error: structured } };
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; payload: unknown }> {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;

    switch (name) {
      case 'bugtape_list_sessions': {
        const res = await this.bridgeFetch('/sessions');
        return { isError: !res.ok, payload: res.data };
      }
      case 'bugtape_get_latest_tape': {
        const qs = new URLSearchParams();
        if (sessionId) qs.set('sessionId', sessionId);
        if (args.live) qs.set('live', '1');
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await this.bridgeFetch(`/tape/latest${suffix}`);
        return { isError: !res.ok, payload: res.data };
      }
      case 'bugtape_layout_audit': {
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          body: JSON.stringify({ sessionId, method: 'layout_audit', params: {} }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'bugtape_scroll_map': {
        const res = await this.bridgeFetch('/rpc', {
          method: 'POST',
          body: JSON.stringify({ sessionId, method: 'scroll_map', params: {} }),
        });
        return {
          isError: !res.ok,
          payload: res.ok ? (res.data as { result: unknown }).result : res.data,
        };
      }
      case 'bugtape_inspect_styles': {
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
      case 'bugtape_act_and_trace': {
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
      case 'bugtape_save_tape': {
        const res = await this.bridgeFetch('/tape/save', {
          method: 'POST',
          body: JSON.stringify({
            sessionId,
            filename: args.filename,
            dir: args.dir,
            live: Boolean(args.live),
          }),
        });
        return { isError: !res.ok, payload: res.data };
      }
      default:
        return {
          isError: true,
          payload: {
            error: {
              code: 'INVALID_INPUT',
              message: `Unknown MCP tool: "${name}"`,
              suggested_action: `Use one of: ${BUGTAPE_MCP_TOOLS.map(t => t.name).join(', ')}`,
            } satisfies StructuredError,
          },
        };
    }
  }

  async handleJsonRpc(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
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
          serverInfo: { name: 'bugtape-mcp', version: '0.1.0' },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: BUGTAPE_MCP_TOOLS } };
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const { isError, payload } = await this.callTool(name, args);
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
