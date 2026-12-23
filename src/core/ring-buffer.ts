export class RingBuffer<T> {
  private readonly items: T[] = [];
  private readonly capacity: number;
  private droppedCount = 0;

  constructor(capacity = 80) {
    this.capacity = Math.max(1, capacity);
  }

  push(item: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift();
      this.droppedCount++;
    }
    this.items.push(item);
  }

  toArray(): T[] {
    return this.items.slice();
  }

  clear(): void {
    this.items.length = 0;
    this.droppedCount = 0;
  }

  /** How many items were discarded to make room since creation or `clear()`. */
  get dropped(): number {
    return this.droppedCount;
  }

  get size(): number {
    return this.items.length;
  }
}

export function truncateText(input: string, maxLen: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, // email
  /\b(?:\d[ -]*?){13,19}\b/g, // credit card-like digit runs
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, // JWT
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+\b/gi, // Authorization tokens
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g, // API secret keys
];

const SENSITIVE_KV_PATTERN =
  /(["']?)\b(access_?token|auth_?token|session_?token|api_?key|secret|password|passwd|token|authorization|cookie|email)\1\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s&;,"')\]}]+)/gi;

export function redactSensitiveText(input: string, maxLen = 200): string {
  // The patterns take seconds on a long data URL. Whole words only, so that no token is cut in two.
  let out = input.length > 5000 ? input.slice(0, 5000).replace(/\S*$/, '') : input;
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  out = out.replace(SENSITIVE_KV_PATTERN, '$1$2$1$3[REDACTED]');
  return truncateText(out, maxLen);
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const safePath = redactSensitiveText(parsed.pathname, 240);
    const redactedQuery = Array.from(
      parsed.searchParams.keys(),
      k => `${encodeURIComponent(k)}=[REDACTED]`,
    ).join('&');
    // `#/users/1` is the page of a hash router. Any other hash may hold a token.
    const route = redactSensitiveText(parsed.hash.match(/^#!?\/[^#?=]*/)?.[0] ?? '', 240);
    return `${parsed.origin}${safePath}${redactedQuery && `?${redactedQuery}`}${route}`;
  } catch {
    return redactSensitiveText(rawUrl.split('?')[0] ?? rawUrl, 240);
  }
}

export function redactPath(rawUrl: string, base = 'http://localhost'): string {
  try {
    const parsed = new URL(rawUrl, base);
    return parsed.pathname;
  } catch {
    return rawUrl.split('?')[0] ?? rawUrl;
  }
}

export function parseUserAgentFamily(ua: string): string {
  if (/iPhone|iPad|iPod/i.test(ua)) {
    const iosMatch = ua.match(/OS (\d+)_/);
    const ver = iosMatch?.[1] ? ` ${iosMatch[1]}` : '';
    if (!/Safari/i.test(ua) || /CriOS|FxiOS|KAKAOTALK|Instagram|Line|FBAN|FBAV/i.test(ua)) {
      return `iOS WebView${ver}`;
    }
    return `iOS Safari${ver}`;
  }
  if (/Android/i.test(ua)) {
    if (/; wv\)/i.test(ua)) return 'Android WebView';
    const chromeMatch = ua.match(/Chrome\/(\d+)/);
    return `Android Chrome${chromeMatch?.[1] ? ` ${chromeMatch[1]}` : ''}`;
  }
  const chromeMatch = ua.match(/Chrome\/(\d+)/);
  if (chromeMatch?.[1]) return `Chrome ${chromeMatch[1]}`;
  const firefoxMatch = ua.match(/Firefox\/(\d+)/);
  if (firefoxMatch?.[1]) return `Firefox ${firefoxMatch[1]}`;
  const safariMatch = ua.match(/Version\/(\d+).*Safari/);
  if (safariMatch?.[1]) return `Safari ${safariMatch[1]}`;
  return 'Browser';
}

export function makeTapeId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `bt_${Date.now().toString(36)}_${rand}`;
}
