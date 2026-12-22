import { randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import QRCode from 'qrcode';

export interface PairingTokenRecord {
  token: string;
  issuedAt: number;
  expiresAt: number;
}

export interface PairingInfo {
  url: string;
  token: string;
  expiresAt: string;
  lanIp: string;
  qrAscii: string;
}

export class PairingTokenManager {
  private readonly tokens = new Map<string, PairingTokenRecord>();
  private readonly defaultTtlMs: number;

  constructor(defaultTtlMs = 15 * 60 * 1000) {
    this.defaultTtlMs = defaultTtlMs;
  }

  issue(ttlMs = this.defaultTtlMs, now = Date.now()): PairingTokenRecord {
    this.prune(now);
    const token = randomBytes(32).toString('hex'); // 256-bit
    const record: PairingTokenRecord = {
      token,
      issuedAt: now,
      expiresAt: now + ttlMs,
    };
    this.tokens.set(token, record);
    return record;
  }

  validate(candidate: string | null | undefined, now = Date.now()): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    this.prune(now);
    const candBuf = Buffer.from(candidate, 'utf8');
    for (const [, rec] of this.tokens) {
      if (rec.expiresAt <= now) continue;
      const recBuf = Buffer.from(rec.token, 'utf8');
      if (candBuf.length === recBuf.length && timingSafeEqual(candBuf, recBuf)) {
        return true;
      }
    }
    return false;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  prune(now = Date.now()): void {
    for (const [k, rec] of this.tokens) {
      if (rec.expiresAt <= now) {
        this.tokens.delete(k);
      }
    }
  }

  get activeCount(): number {
    this.prune();
    return this.tokens.size;
  }
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr === 'localhost'
  );
}

export function isChromeExtensionOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'chrome-extension:') return false;
    if (!/^[a-z]{32}$/.test(parsed.hostname)) return false;
    return origin === `chrome-extension://${parsed.hostname}`;
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  allowedHosts: Set<string>,
  options: { fromLoopback?: boolean } = {},
): boolean {
  if (!origin) return true; // non-browser clients (CLI/tests) may omit Origin
  if (isChromeExtensionOrigin(origin)) {
    return Boolean(options.fromLoopback);
  }
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true;
    }
    return allowedHosts.has(host);
  } catch {
    return false;
  }
}

export function detectLanIp(): string {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return '127.0.0.1';
}

export async function renderQrAscii(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'terminal', small: true });
}
