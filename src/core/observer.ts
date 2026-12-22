import type {
  AxTapeAdapter,
  AxTapeEnv,
  AxTapeEvent,
  AxTapeSource,
  AxTapeV1,
  LayoutAnomaly,
} from './schema.js';
import {
  RingBuffer,
  makeTapeId,
  parseUserAgentFamily,
  redactPath,
  redactSensitiveText,
  redactUrl,
} from './ring-buffer.js';
import { buildSemanticTarget, isAxtapeInternalElement } from './selector.js';
import { checkElementOcclusion, layoutAudit } from './probes.js';

export interface LiveObserverOptions {
  source?: AxTapeSource;
  maxEvents?: number;
  /** Emit HANGING_REQUEST when a fetch remains unsettled past this threshold in ms (default: 10000; <= 0 disables). */
  hangingRequestMs?: number;
  adapters?: AxTapeAdapter[];
  onAnomaly?: (anomalies: LayoutAnomaly[]) => void;
}

export class LiveObserver {
  private readonly events: RingBuffer<AxTapeEvent>;
  private readonly runtimeAnomalies: RingBuffer<LayoutAnomaly>;
  private readonly source: AxTapeSource;
  private readonly hangingRequestMs: number;
  private readonly adapters: AxTapeAdapter[];
  private readonly onAnomaly?: (anomalies: LayoutAnomaly[]) => void;
  private readonly startTime = Date.now();
  private started = false;
  private cleanups: Array<() => void> = [];
  private readonly pendingFetchTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: LiveObserverOptions = {}) {
    this.source = options.source ?? 'dev-live';
    this.hangingRequestMs = options.hangingRequestMs ?? 10_000;
    this.events = new RingBuffer<AxTapeEvent>(options.maxEvents ?? 80);
    this.runtimeAnomalies = new RingBuffer<LayoutAnomaly>(20);
    this.adapters = options.adapters ?? [];
    this.onAnomaly = options.onAnomaly;
  }

  private nowOffset(): number {
    return Date.now() - this.startTime;
  }

  start(win: Window = window, doc: Document = document): void {
    if (this.started) return;
    this.started = true;

    let lastTouchTapTime = 0;

    const recordPointerOrClick = (event: MouseEvent | PointerEvent, kind: 'click' | 'tap') => {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl || isAxtapeInternalElement(targetEl)) return;
      if (kind === 'click' && Date.now() - lastTouchTapTime < 450) {
        return; // deduplicate synthetic click immediately following touch pointerdown
      }
      if (kind === 'tap') {
        lastTouchTapTime = Date.now();
      }
      const target = buildSemanticTarget(targetEl);
      const occ = checkElementOcclusion(targetEl, doc, win);
      this.events.push({
        t: this.nowOffset(),
        kind,
        target,
        point: { x: Math.round(event.clientX), y: Math.round(event.clientY) },
        ...(occ.occluded && occ.blocker ? { occludedBy: occ.blocker } : {}),
      });
      if (occ.occluded && occ.blocker) {
        this.pushRuntimeAnomaly({
          code: 'CLICK_OCCLUDED',
          severity: 'error',
          target,
          blocker: occ.blocker,
          detail: `${kind === 'tap' ? 'Tap' : 'Click'} on ${target.selector} was occluded by ${occ.blocker.selector}.`,
        });
      }
    };

    const handleClick = (event: MouseEvent) => recordPointerOrClick(event, 'click');
    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        recordPointerOrClick(event, 'tap');
      }
    };

    const handleInput = (event: Event) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl || isAxtapeInternalElement(targetEl)) return;
      const length =
        targetEl instanceof HTMLInputElement || targetEl instanceof HTMLTextAreaElement
          ? targetEl.value.length
          : (targetEl.textContent?.length ?? 0);
      this.events.push({
        t: this.nowOffset(),
        kind: 'input',
        target: buildSemanticTarget(targetEl),
        length,
        redacted: true,
      });
    };

    const handleError = (event: ErrorEvent) => {
      const msg = redactSensitiveText(event.message || 'Uncaught error', 200);
      this.events.push({
        t: this.nowOffset(),
        kind: 'error',
        message: msg,
        ...(event.filename ? { source: redactPath(event.filename) } : {}),
      });
      this.pushRuntimeAnomaly({
        code: 'UNCAUGHT_ERROR',
        severity: 'error',
        detail: msg,
      });
    };

    const handleRejection = (event: PromiseRejectionEvent) => {
      const msg = redactSensitiveText(String(event.reason ?? 'Unhandled rejection'), 200);
      this.events.push({
        t: this.nowOffset(),
        kind: 'error',
        message: msg,
      });
      this.pushRuntimeAnomaly({
        code: 'UNCAUGHT_ERROR',
        severity: 'error',
        detail: msg,
      });
    };

    const handlePopstate = () => {
      this.events.push({
        t: this.nowOffset(),
        kind: 'nav',
        to: redactPath(win.location.href),
      });
    };

    const handleVisualViewport = () => {
      const vv = win.visualViewport;
      if (!vv) return;
      const keyboardInsetPx = Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop));
      const active = doc.activeElement;
      let focusedOccluded = false;
      if (
        keyboardInsetPx > 80 &&
        active &&
        !isAxtapeInternalElement(active) &&
        /^(input|textarea|select)$/i.test(active.tagName)
      ) {
        const rect = active.getBoundingClientRect();
        const visibleBottom = vv.offsetTop + vv.height;
        focusedOccluded = rect.bottom > visibleBottom;
        if (focusedOccluded) {
          const target = buildSemanticTarget(active);
          this.pushRuntimeAnomaly({
            code: 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
            severity: 'error',
            target,
            detail: `Focused input ${target.selector} bottom (${Math.round(rect.bottom)}px) is hidden below visualViewport (${Math.round(visibleBottom)}px, keyboard inset ${keyboardInsetPx}px).`,
          });
        }
      }
      this.events.push({
        t: this.nowOffset(),
        kind: 'viewport',
        visualHeight: Math.round(vv.height),
        keyboardInsetPx,
        focusedOccluded,
      });
    };

    doc.addEventListener('click', handleClick, true);
    doc.addEventListener('pointerdown', handlePointerDown, true);
    doc.addEventListener('input', handleInput, true);
    doc.addEventListener('focusin', handleVisualViewport, true);
    win.addEventListener('error', handleError);
    win.addEventListener('unhandledrejection', handleRejection);
    win.addEventListener('popstate', handlePopstate);
    win.visualViewport?.addEventListener('resize', handleVisualViewport);
    win.visualViewport?.addEventListener('scroll', handleVisualViewport);

    // Wrap fetch safely to log metadata only (no headers or bodies)
    const origFetch = win.fetch.bind(win);
    const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Skip internal axtape bridge traffic
      if (urlStr.includes('/__axtape')) {
        return origFetch(input, init);
      }
      const method = (init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      const path = redactPath(urlStr);
      const t0 = performance.now();
      let hangTimer: ReturnType<typeof setTimeout> | null = null;
      if (Number.isFinite(this.hangingRequestMs) && this.hangingRequestMs > 0) {
        hangTimer = setTimeout(() => {
          if (hangTimer) this.pendingFetchTimers.delete(hangTimer);
          hangTimer = null;
          this.pushRuntimeAnomaly({
            code: 'HANGING_REQUEST',
            severity: 'error',
            detail: `${method} ${redactSensitiveText(path, 120)} still pending after ${this.hangingRequestMs}ms.`,
          });
        }, this.hangingRequestMs);
        this.pendingFetchTimers.add(hangTimer);
      }
      try {
        const res = await origFetch(input, init);
        const durationMs = Math.round(performance.now() - t0);
        this.events.push({
          t: this.nowOffset(),
          kind: 'network',
          method,
          path,
          status: res.status,
          durationMs,
          ok: res.ok,
        });
        if (!res.ok) {
          this.pushRuntimeAnomaly({
            code: 'HTTP_ERROR',
            severity: 'error',
            detail: `${method} ${path} returned HTTP ${res.status} (${durationMs}ms).`,
          });
        }
        return res;
      } catch (err) {
        const durationMs = Math.round(performance.now() - t0);
        this.events.push({
          t: this.nowOffset(),
          kind: 'network',
          method,
          path,
          status: 0,
          durationMs,
          ok: false,
        });
        this.pushRuntimeAnomaly({
          code: 'HTTP_ERROR',
          severity: 'error',
          detail: `${method} ${path} network failure (${redactSensitiveText(String(err), 120)}).`,
        });
        throw err;
      } finally {
        if (hangTimer) {
          clearTimeout(hangTimer);
          this.pendingFetchTimers.delete(hangTimer);
          hangTimer = null;
        }
      }
    };
    win.fetch = wrappedFetch as typeof fetch;

    this.cleanups.push(
      () => doc.removeEventListener('click', handleClick, true),
      () => doc.removeEventListener('pointerdown', handlePointerDown, true),
      () => doc.removeEventListener('input', handleInput, true),
      () => doc.removeEventListener('focusin', handleVisualViewport, true),
      () => win.removeEventListener('error', handleError),
      () => win.removeEventListener('unhandledrejection', handleRejection),
      () => win.removeEventListener('popstate', handlePopstate),
      () => win.visualViewport?.removeEventListener('resize', handleVisualViewport),
      () => win.visualViewport?.removeEventListener('scroll', handleVisualViewport),
      () => {
        win.fetch = origFetch;
      },
    );
  }

  registerAdapter(adapter: AxTapeAdapter): () => void {
    this.adapters.push(adapter);
    return () => {
      const idx = this.adapters.indexOf(adapter);
      if (idx >= 0) this.adapters.splice(idx, 1);
    };
  }

  async waitForStable(timeoutMs = 1500): Promise<{ settled: boolean; adapters: string[] }> {
    const names: string[] = [];
    for (const adapter of this.adapters) {
      if (adapter.waitForStable) {
        names.push(adapter.name);
        const res = await adapter.waitForStable(timeoutMs);
        if (!res.settled) return { settled: false, adapters: names };
      }
    }
    return { settled: true, adapters: names };
  }

  stop(): void {
    for (const timer of this.pendingFetchTimers) clearTimeout(timer);
    this.pendingFetchTimers.clear();
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    this.started = false;
  }

  private pushRuntimeAnomaly(anomaly: LayoutAnomaly): void {
    this.runtimeAnomalies.push(anomaly);
    this.onAnomaly?.(this.runtimeAnomalies.toArray());
  }

  snapshotEnv(win: Window = window): AxTapeEnv {
    const vv = win.visualViewport;
    return {
      url: redactUrl(win.location.href),
      userAgentFamily: parseUserAgentFamily(win.navigator.userAgent || ''),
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
    };
  }

  exportTape(note?: string, win: Window = window, doc: Document = document): AxTapeV1 {
    const audit = layoutAudit(doc, win);
    const seen = new Set<string>();
    const mergedAnomalies: LayoutAnomaly[] = [];
    for (const an of [...audit.anomalies, ...this.runtimeAnomalies.toArray()]) {
      const hasLocator = Boolean(an.target?.selector || an.blocker?.selector);
      const key = hasLocator
        ? `${an.code}|${an.target?.selector ?? ''}|${an.blocker?.selector ?? ''}`
        : `${an.code}|${an.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      mergedAnomalies.push(an);
      if (mergedAnomalies.length >= 30) break;
    }

    let adapterTraces: Record<string, unknown> | undefined;
    if (this.adapters.length > 0) {
      adapterTraces = {};
      for (const adapter of this.adapters) {
        if (adapter.captureTurnTrace) {
          adapterTraces[adapter.name] = adapter.captureTurnTrace();
        }
      }
    }

    return {
      schema: 'axtape@1',
      id: makeTapeId(),
      createdAt: new Date().toISOString(),
      source: this.source,
      ...(note ? { note: redactSensitiveText(note, 200) } : {}),
      env: this.snapshotEnv(win),
      events: this.events.toArray(),
      anomalies: mergedAnomalies,
      ...(adapterTraces ? { adapterTraces } : {}),
    };
  }
}
