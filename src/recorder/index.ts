// Zero-dependency, write-only, PII-redacted production flight recorder (<= 2.5 KB Brotli).
// Emits axtape@1 JSON tapes with zero WebSocket, eval, DOM HTML, or remote-control code.

export interface RecorderTarget {
  selector: string;
  tag: string;
  label?: string;
  rect?: [number, number, number, number];
}

export interface RecorderAnomaly {
  code:
    | 'CLICK_OCCLUDED'
    | 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD'
    | 'HORIZONTAL_OVERFLOW'
    | 'HTTP_ERROR'
    | 'HANGING_REQUEST'
    | 'UNCAUGHT_ERROR';
  severity: 'error' | 'warn';
  target?: RecorderTarget;
  blocker?: RecorderTarget;
  detail: string;
}

export type RecorderEvent =
  | { t: number; kind: 'nav'; to: string }
  | {
      t: number;
      kind: 'click';
      target: RecorderTarget;
      point: { x: number; y: number };
      occludedBy?: RecorderTarget;
    }
  | { t: number; kind: 'input'; target: RecorderTarget; length: number; redacted: true }
  | { t: number; kind: 'viewport'; visualHeight: number; keyboardInsetPx: number; focusedOccluded?: boolean }
  | { t: number; kind: 'network'; seq: number; method: string; path: string; status: number; durationMs: number; ok: boolean }
  | { t: number; kind: 'error'; message: string; source?: string };

export interface RecorderTapeV1 {
  schema: 'axtape@1';
  id: string;
  createdAt: string;
  source: 'prod-recorder';
  /** Wall-clock time (ISO-8601) that every event's `t` counts from. */
  startedAt: string;
  /** Redacted page URL a replay starts from: where the oldest event in `events` happened. */
  startUrl: string;
  /** How many older events the ring buffer or `clear()` discarded. Absent when `events` is complete. */
  droppedEvents?: number;
  note?: string;
  env: {
    url: string;
    userAgentFamily: string;
    viewport: { width: number; height: number; dpr: number };
    visualViewport?: {
      width: number;
      height: number;
      offsetTop: number;
      scale: number;
      keyboardInsetPx: number;
    };
  };
  events: RecorderEvent[];
  anomalies: RecorderAnomaly[];
  adapterTraces?: Record<string, unknown>;
}

export interface FlightRecorderOptions {
  maxEvents?: number;
  maxAnomalies?: number;
  captureFetch?: boolean;
  hangingRequestMs?: number;
  adapters?: Array<{ name: string; captureTurnTrace?: () => unknown }>;
}

export interface FlightRecorder {
  start(win?: Window, doc?: Document): void;
  stop(): void;
  exportTape(note?: string, win?: Window, doc?: Document): RecorderTapeV1;
  clear(): void;
}

const PII_REGEXES: RegExp[] = [
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, // email
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+\b/gi, // Auth tokens
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, // JWT
  /\b(?:\d[ -]*?){13,19}\b/g, // credit card runs
  /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)\d{3,4}[\s.-]?\d{4}\b/g, // phone numbers
];

export function redactPii(text: string, maxLen = 160): string {
  // Whole words up to 5,000 characters: the patterns take seconds on a long data URL.
  // The patterns take seconds on a long data URL. Whole words only, so that no token is cut in two.
  let s = text[5e3] ? text.slice(0, 5e3).replace(/\S*$/, '') : text;
  for (const re of PII_REGEXES) s = s.replace(re, '[REDACTED]');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function redactProdUrl(raw: string): string {
  try {
    const u = new URL(raw, 'http://localhost');
    const query = [...u.searchParams.keys()].map(k => `${encodeURIComponent(k)}=[REDACTED]`).join('&');
    // `#/users/1` is the page of a hash router. Any other hash may hold a token.
    return u.origin + u.pathname + (query && `?${query}`) + (u.hash.match(/^#!?\/[^#?=]*/) ?? '');
  } catch {
    return raw.split('?')[0] || raw;
  }
}

function escId(id: string): string {
  return typeof CSS !== 'undefined' && CSS.escape
    ? CSS.escape(id)
    : id.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}

function safePath(raw: string, base: string): string {
  try {
    return new URL(raw, base).pathname;
  } catch {
    return raw.split('?')[0] || '/';
  }
}

function sel(el: Element): string {
  const tid = el.getAttribute('data-testid');
  if (tid) return `[data-testid="${tid.replace(/"/g, '\\"')}"]`;
  if (el.id) return `#${escId(el.id)}`;
  const tag = el.tagName.toLowerCase();
  const aria = el.getAttribute('aria-label');
  if (aria) return `${tag}[aria-label="${aria.slice(0, 32).replace(/"/g, '\\"')}"]`;
  const cls = [...el.classList].filter(c => c.length <= 24).slice(0, 2);
  return cls.length ? `${tag}.${cls.join('.')}` : tag;
}

function toTarget(el: Element): RecorderTarget {
  const tag = el.tagName.toLowerCase();
  const r = el.getBoundingClientRect();
  const isInput = tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable;
  const rawLabel = isInput
    ? el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || ''
    : el.getAttribute('aria-label') || el.textContent || '';
  const label = rawLabel ? redactPii(rawLabel, 40) : undefined;
  return {
    selector: sel(el),
    tag,
    ...(label ? { label } : {}),
    rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
  };
}

function uaFamily(ua: string): string {
  if (/iPhone|iPad|iPod/i.test(ua)) {
    const v = ua.match(/OS (\d+)_/)?.[1] || '';
    const isWv = !/Safari/i.test(ua) || /KAKAOTALK|Instagram|Line|FBAN|FBAV|CriOS/i.test(ua);
    return `${isWv ? 'iOS WebView' : 'iOS Safari'}${v ? ` ${v}` : ''}`;
  }
  if (/Android/i.test(ua)) return /; wv\)/.test(ua) ? 'Android WebView' : 'Android Chrome';
  const c = ua.match(/Chrome\/(\d+)/)?.[1];
  return c ? `Chrome ${c}` : 'Browser';
}

export function createFlightRecorder(options: FlightRecorderOptions = {}): FlightRecorder {
  const maxEvents = options.maxEvents ?? 60;
  const maxAnomalies = options.maxAnomalies ?? 20;
  const events: RecorderEvent[] = [];
  const anomalies: RecorderAnomaly[] = [];
  const urls: string[] = [];
  const startTs = Date.now();
  let dropped = 0;
  let sent = 0;
  let startUrl: string | undefined;
  let here = () => '';
  let cleanups: Array<() => void> = [];
  let running = false;

  const pushEv = (ev: RecorderEvent) => {
    urls.push(here());
    if (events.length >= maxEvents) {
      events.shift();
      urls.shift();
      startUrl = urls[0];
      dropped++;
    }
    events.push(ev);
  };
  const pushAn = (an: RecorderAnomaly) => {
    if (anomalies.length >= maxAnomalies) anomalies.shift();
    anomalies.push(an);
  };
  const t = () => Date.now() - startTs;

  return {
    start(win: Window = window, doc: Document = document) {
      if (running) return;
      running = true;
      here = () => redactProdUrl(win.location.href);
      startUrl ??= here();

      const onClick = (e: MouseEvent) => {
        const el = e.target instanceof Element ? e.target : null;
        if (!el) return;
        const target = toTarget(el);
        const top = doc.elementsFromPoint(e.clientX, e.clientY)[0];
        const occluded = top && top !== el && !el.contains(top) && !top.contains(el);
        const blocker = occluded ? toTarget(top) : undefined;
        pushEv({
          t: t(),
          kind: 'click',
          target,
          point: { x: Math.round(e.clientX), y: Math.round(e.clientY) },
          ...(blocker ? { occludedBy: blocker } : {}),
        });
        if (blocker) {
          pushAn({
            code: 'CLICK_OCCLUDED',
            severity: 'error',
            target,
            blocker,
            detail: `${target.selector} occluded by ${blocker.selector}`,
          });
        }
      };

      const onInput = (e: Event) => {
        const el = e.target instanceof Element ? e.target : null;
        if (!el) return;
        const len =
          el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
            ? el.value.length
            : (el.textContent?.length ?? 0);
        pushEv({ t: t(), kind: 'input', target: toTarget(el), length: len, redacted: true });
      };

      const onErr = (e: ErrorEvent) => {
        const msg = redactPii(e.message || 'Error');
        pushEv({ t: t(), kind: 'error', message: msg });
        pushAn({ code: 'UNCAUGHT_ERROR', severity: 'error', detail: msg });
      };

      const onRej = (e: PromiseRejectionEvent) => {
        const msg = redactPii(String(e.reason ?? 'Rejection'));
        pushEv({ t: t(), kind: 'error', message: msg });
        pushAn({ code: 'UNCAUGHT_ERROR', severity: 'error', detail: msg });
      };

      const onPop = () => pushEv({ t: t(), kind: 'nav', to: here() });

      const onVv = () => {
        const vv = win.visualViewport;
        if (!vv) return;
        const inset = Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop));
        const act = doc.activeElement;
        let hidden = false;
        if (inset > 80 && act && /^(input|textarea|select)$/i.test(act.tagName)) {
          hidden = act.getBoundingClientRect().bottom > vv.offsetTop + vv.height;
          if (hidden) {
            const target = toTarget(act);
            pushAn({
              code: 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
              severity: 'error',
              target,
              detail: `${target.selector} hidden by ${inset}px keyboard`,
            });
          }
        }
        pushEv({ t: t(), kind: 'viewport', visualHeight: Math.round(vv.height), keyboardInsetPx: inset, focusedOccluded: hidden });
      };

      const listen = (to: EventTarget | null | undefined, type: string, fn: (e: never) => void, capture?: boolean) => {
        to?.addEventListener(type, fn as EventListener, capture);
        cleanups.push(() => to?.removeEventListener(type, fn as EventListener, capture));
      };
      listen(doc, 'click', onClick, true);
      listen(doc, 'input', onInput, true);
      listen(win, 'error', onErr);
      listen(win, 'unhandledrejection', onRej);
      listen(win, 'popstate', onPop);
      listen(win.visualViewport, 'resize', onVv);

      if (options.captureFetch !== false && typeof win.fetch === 'function') {
        const origFetch = win.fetch.bind(win);
        const hangMs = options.hangingRequestMs ?? 10_000;
        win.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          // A string or a `URL` has neither of the two.
          const { url, method: given } = input as Request;
          const method = (init?.method || given || 'GET').toUpperCase();
          const path = safePath(url || `${input}`, doc.baseURI);
          // `data:` and `blob:` URLs hold values and never reach the network.
          if (path[0] !== '/') return origFetch(input, init);
          const seq = sent++;
          const t0 = t();
          const timer =
            hangMs > 0 && hangMs < Infinity
              ? setTimeout(() => {
                  if (running) {
                    pushAn({ code: 'HANGING_REQUEST', severity: 'error', detail: redactPii(`${method} ${path} pending >${hangMs}ms`) });
                  }
                }, hangMs)
              : undefined;
          try {
            const res = await origFetch(input, init);
            pushEv({ t: t(), kind: 'network', seq, method, path, status: res.status, durationMs: t() - t0, ok: res.ok });
            if (!res.ok) {
              pushAn({ code: 'HTTP_ERROR', severity: 'error', detail: `${method} ${path} -> ${res.status}` });
            }
            return res;
          } catch (err) {
            pushEv({ t: t(), kind: 'network', seq, method, path, status: 0, durationMs: t() - t0, ok: false });
            pushAn({ code: 'HTTP_ERROR', severity: 'error', detail: redactPii(`${method} ${path}: ${String(err)}`) });
            throw err;
          } finally {
            clearTimeout(timer);
          }
        }) as typeof fetch;
        cleanups.push(() => {
          win.fetch = origFetch;
        });
      }
    },

    stop() {
      for (const fn of cleanups) fn();
      cleanups = [];
      running = false;
    },

    clear() {
      dropped += events.length;
      events.length = urls.length = anomalies.length = 0;
      startUrl = here() || undefined;
    },

    exportTape(note?: string, win: Window = window, doc: Document = document): RecorderTapeV1 {
      const vv = win.visualViewport;
      const outAnomalies = anomalies.slice();
      const overflowPx = Math.max(0, Math.round(doc.documentElement.scrollWidth - win.innerWidth));
      if (overflowPx > 1) {
        outAnomalies.push({
          code: 'HORIZONTAL_OVERFLOW',
          severity: 'warn',
          detail: `Horizontal overflow ${overflowPx}px`,
        });
      }

      let adapterTraces: Record<string, unknown> | undefined;
      if (options.adapters?.length) {
        adapterTraces = {};
        for (const a of options.adapters) {
          if (a.captureTurnTrace) adapterTraces[a.name] = a.captureTurnTrace();
        }
      }

      return {
        schema: 'axtape@1',
        id: `bt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        createdAt: new Date().toISOString(),
        source: 'prod-recorder',
        startedAt: new Date(startTs).toISOString(),
        startUrl: startUrl ?? redactProdUrl(win.location.href),
        ...(dropped ? { droppedEvents: dropped } : {}),
        ...(note ? { note: redactPii(note, 160) } : {}),
        env: {
          url: redactProdUrl(win.location.href),
          userAgentFamily: uaFamily(win.navigator.userAgent || ''),
          viewport: {
            width: win.innerWidth,
            height: win.innerHeight,
            dpr: Math.round((win.devicePixelRatio || 1) * 100) / 100,
          },
          ...(vv
            ? {
                visualViewport: {
                  width: Math.round(vv.width),
                  height: Math.round(vv.height),
                  offsetTop: Math.round(vv.offsetTop),
                  scale: Math.round(vv.scale * 100) / 100,
                  keyboardInsetPx: Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop)),
                },
              }
            : {}),
        },
        events: events.slice(),
        anomalies: outAnomalies,
        ...(adapterTraces ? { adapterTraces } : {}),
      };
    },
  };
}
