import { AxtapeBridge } from './index.js';
import { isLoopbackAddress } from './pairing.js';

export const DEFAULT_BRIDGE_PORT = 4848;
export const DEFAULT_VITE_URL = 'http://127.0.0.1:5173';
const DEFAULT_PROBE_TIMEOUT_MS = 400;

export interface ResolveMcpBridgeOptions {
  /** Explicit bridge URL from --bridge-url or AXTAPE_BRIDGE_URL. */
  explicitBridgeUrl?: string;
  /** Opt-in auto-bridge even when an explicit loopback --bridge-url is provided. */
  autoBridge?: boolean;
  /** Default standalone bridge port (default: 4848). */
  defaultPort?: number;
  /** Default Vite fallback bridge URL (default: http://127.0.0.1:5173). */
  viteFallbackUrl?: string;
  /** Probe timeout in ms (default: 400). */
  probeTimeoutMs?: number;
}

export interface ResolvedMcpBridge {
  bridgeUrl: string;
  mode: 'explicit' | 'reused-bridge' | 'reused-vite' | 'auto-started';
  bridge?: AxtapeBridge;
  close: () => Promise<void>;
}

async function probeBridgeHealth(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const clean = baseUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${clean}/__axtape/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: unknown; service?: unknown };
    return data?.ok === true && data?.service === 'axtape-bridge';
  } catch {
    return false;
  }
}

async function probeViteSessions(baseUrl: string, timeoutMs: number): Promise<boolean> {
  const clean = baseUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${clean}/__axtape/sessions`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return false;
    const data = (await res.json()) as unknown;
    if (Array.isArray(data)) return true;
    if (data && typeof data === 'object' && Array.isArray((data as { sessions?: unknown }).sessions)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function startOrReuseLoopbackBridge(
  host: string,
  port: number,
  probeTimeoutMs: number,
): Promise<ResolvedMcpBridge> {
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const targetUrl = `http://${probeHost === '::1' ? '[::1]' : probeHost}:${port}`;
  const bridge = new AxtapeBridge({ host, port, lan: false });
  try {
    const bound = await bridge.listen(port, host);
    return {
      bridgeUrl: bound.baseUrl,
      mode: 'auto-started',
      bridge,
      close: () => bridge.close(),
    };
  } catch (err) {
    await bridge.close().catch(() => {});
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE') {
      // Another axtape process may have started the bridge concurrently; probe once to reuse.
      if (await probeBridgeHealth(targetUrl, probeTimeoutMs)) {
        return {
          bridgeUrl: targetUrl,
          mode: 'reused-bridge',
          close: async () => {},
        };
      }
      throw new Error(
        `Port ${port} on ${host} is already in use by another process (not axtape-bridge). Stop the conflicting process, run \`axtape bridge --port <other-port>\`, or pass \`--bridge-url <url>\`.`,
      );
    }
    throw err;
  }
}

export async function resolveMcpBridge(
  options: ResolveMcpBridgeOptions = {},
): Promise<ResolvedMcpBridge> {
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const explicit = options.explicitBridgeUrl?.trim();

  if (explicit) {
    const cleanExplicit = explicit.replace(/\/$/, '');
    if (!options.autoBridge) {
      return {
        bridgeUrl: cleanExplicit,
        mode: 'explicit',
        close: async () => {},
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(cleanExplicit);
    } catch {
      return {
        bridgeUrl: cleanExplicit,
        mode: 'explicit',
        close: async () => {},
      };
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!isLoopbackAddress(hostname) || parsed.protocol !== 'http:') {
      return {
        bridgeUrl: cleanExplicit,
        mode: 'explicit',
        close: async () => {},
      };
    }

    if (await probeBridgeHealth(cleanExplicit, probeTimeoutMs)) {
      return {
        bridgeUrl: cleanExplicit,
        mode: 'reused-bridge',
        close: async () => {},
      };
    }

    const explicitPort = parsed.port ? Number(parsed.port) : 80;
    return startOrReuseLoopbackBridge(
      hostname === 'localhost' ? '127.0.0.1' : hostname,
      explicitPort,
      probeTimeoutMs,
    );
  }

  const defaultPort = options.defaultPort ?? DEFAULT_BRIDGE_PORT;
  const standaloneUrl = `http://127.0.0.1:${defaultPort}`;

  // 1. Reuse existing standalone axtape bridge on 127.0.0.1:4848
  if (await probeBridgeHealth(standaloneUrl, probeTimeoutMs)) {
    return {
      bridgeUrl: standaloneUrl,
      mode: 'reused-bridge',
      close: async () => {},
    };
  }

  // 2. Reuse running Vite plugin bridge on 127.0.0.1:5173
  const viteUrl = (options.viteFallbackUrl ?? DEFAULT_VITE_URL).replace(/\/$/, '');
  if (await probeViteSessions(viteUrl, probeTimeoutMs)) {
    return {
      bridgeUrl: viteUrl,
      mode: 'reused-vite',
      close: async () => {},
    };
  }

  // 3. Auto-start embedded loopback bridge on 127.0.0.1:4848 (with EADDRINUSE reuse fallback)
  return startOrReuseLoopbackBridge('127.0.0.1', defaultPort, probeTimeoutMs);
}
