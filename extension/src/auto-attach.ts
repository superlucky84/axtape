export const DEFAULT_BRIDGE_PORT = 4848;

export interface AutoAttachScriptDescriptor {
  id: string;
  matches: string[];
  js: string[];
  runAt: 'document_start';
  world: 'ISOLATED' | 'MAIN';
  persistAcrossSessions: true;
}

export interface LoopbackBridgeUrls {
  port: number;
  baseUrl: string;
  healthUrl: string;
  wsUrl: string;
}

export function validateLoopbackBridgePort(input: unknown): number {
  if (input === undefined || input === null || input === '') {
    return DEFAULT_BRIDGE_PORT;
  }
  const num = typeof input === 'number' ? input : Number(String(input).trim());
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid bridge port "${String(input)}". Expected an integer between 1 and 65535.`);
  }
  return num;
}

export function buildLoopbackBridgeUrls(port: number = DEFAULT_BRIDGE_PORT): LoopbackBridgeUrls {
  const validPort = validateLoopbackBridgePort(port);
  const baseUrl = `http://127.0.0.1:${validPort}`;
  return {
    port: validPort,
    baseUrl,
    healthUrl: `${baseUrl}/__axtape/health`,
    wsUrl: `ws://127.0.0.1:${validPort}/__axtape/ws`,
  };
}

export function normalizeAttachableOrigin(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Convert an HTTP(S) origin to a valid Chrome MV3 match pattern.
 * Chrome match patterns forbid port numbers, so `http://localhost:5173` maps to `http://localhost/*`.
 */
export function toChromeMatchPattern(origin: string): string {
  const normalized = normalizeAttachableOrigin(origin);
  if (!normalized) {
    throw new Error(`Unsupported origin for Chrome match pattern: "${origin}"`);
  }
  const parsed = new URL(normalized);
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

function stableHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function deriveContentScriptIds(origin: string): { relayId: string; mainId: string } {
  const pattern = toChromeMatchPattern(origin);
  const hash = stableHashHex(pattern);
  return {
    relayId: `axtape-relay-${hash}`,
    mainId: `axtape-main-${hash}`,
  };
}

export function buildAutoAttachScripts(origin: string): AutoAttachScriptDescriptor[] {
  const match = toChromeMatchPattern(origin);
  const { relayId, mainId } = deriveContentScriptIds(origin);
  return [
    {
      id: relayId,
      matches: [match],
      js: ['content-relay.js'],
      runAt: 'document_start',
      world: 'ISOLATED',
      persistAcrossSessions: true,
    },
    {
      id: mainId,
      matches: [match],
      js: ['main-bootstrap.js', 'client-bundle.js'],
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    },
  ];
}

function isOriginCoveredByGrantedPatterns(origin: string, grantedPatterns: ReadonlySet<string>): boolean {
  const pattern = toChromeMatchPattern(origin);
  if (grantedPatterns.has(pattern) || grantedPatterns.has('<all_urls>')) {
    return true;
  }
  const parsed = new URL(origin);
  if (grantedPatterns.has(`${parsed.protocol}//*/*`) || grantedPatterns.has('*://*/*')) {
    return true;
  }
  return false;
}

export function reconcileAutoAttachOrigins(
  storedOrigins: string[],
  grantedPatterns: string[],
): {
  activeOrigins: string[];
  revokedOrigins: string[];
  scriptIdsToRemove: string[];
} {
  const grantedSet = new Set(grantedPatterns);
  const activeOrigins: string[] = [];
  const revokedOrigins: string[] = [];
  const scriptIdsToRemove: string[] = [];
  const seenPatterns = new Set<string>();

  for (const raw of storedOrigins) {
    const normalized = normalizeAttachableOrigin(raw);
    if (!normalized) continue;
    const matchPattern = toChromeMatchPattern(normalized);
    if (seenPatterns.has(matchPattern)) continue;
    seenPatterns.add(matchPattern);

    if (isOriginCoveredByGrantedPatterns(normalized, grantedSet)) {
      activeOrigins.push(normalized);
    } else {
      revokedOrigins.push(normalized);
      const { relayId, mainId } = deriveContentScriptIds(normalized);
      scriptIdsToRemove.push(relayId, mainId);
    }
  }

  return { activeOrigins, revokedOrigins, scriptIdsToRemove };
}

export function computeReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.min(Math.floor(attempt), 4));
  return Math.min(1000 * 2 ** safeAttempt, 15_000);
}
