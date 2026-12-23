import type {
  AxTapeAdapter,
  AxTapeEnv,
  AxTapeEvent,
  AxTapeSource,
  AxTapeV1,
  LayoutAnomaly,
  PinnedScrollSample,
  PinnedTargetContext,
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
import {
  appendPinnedScrollSample,
  capturePinnedTarget,
  checkElementOcclusion,
  inspectElementStyles,
  layoutAudit,
  samplePinnedElementState,
  shouldRecordScrollSample,
} from './probes.js';

export interface LiveObserverOptions {
  source?: AxTapeSource;
  maxEvents?: number;
  /** Emit HANGING_REQUEST when a fetch remains unsettled past this threshold in ms (default: 10000; <= 0 disables). */
  hangingRequestMs?: number;
  /** Debounce window in ms for passive scroll timeline events (default: 200). */
  scrollDebounceMs?: number;
  /** Max keyframes retained in pinnedTarget.scrollTrace (default: 20). */
  maxPinScrollSamples?: number;
  adapters?: AxTapeAdapter[];
  onAnomaly?: (anomalies: LayoutAnomaly[]) => void;
  onPinTraceUpdate?: (sampleCount: number) => void;
}

export class LiveObserver {
  private readonly events: RingBuffer<{ event: AxTapeEvent; url: string }>;
  private readonly runtimeAnomalies: RingBuffer<LayoutAnomaly>;
  private readonly source: AxTapeSource;
  private readonly hangingRequestMs: number;
  private readonly scrollDebounceMs: number;
  private readonly maxPinScrollSamples: number;
  private readonly adapters: AxTapeAdapter[];
  private readonly onAnomaly?: (anomalies: LayoutAnomaly[]) => void;
  private readonly onPinTraceUpdate?: (sampleCount: number) => void;
  private readonly startTime = Date.now();
  private startUrl?: string;
  private sentRequests = 0;
  private started = false;
  private cleanups: Array<() => void> = [];
  private readonly pendingFetchTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pendingScrollTimers = new Map<Element, ReturnType<typeof setTimeout>>();
  private readonly pendingScrollFlushes = new Map<Element, () => void>();
  private readonly lastScrollTopByEl = new WeakMap<Element, number>();
  private lastViewportSig: string | null = null;

  private pinnedTarget: PinnedTargetContext | null = null;
  private pinnedEl: Element | null = null;
  private pinnedDoc: Document | null = null;
  private pinnedWin: Window | null = null;
  private pinnedScrollTrace: PinnedScrollSample[] = [];
  private pinWatcherCleanups: Array<() => void> = [];

  constructor(options: LiveObserverOptions = {}) {
    this.source = options.source ?? 'dev-live';
    this.hangingRequestMs = options.hangingRequestMs ?? 10_000;
    this.scrollDebounceMs = options.scrollDebounceMs ?? 200;
    this.maxPinScrollSamples = options.maxPinScrollSamples ?? 20;
    this.events = new RingBuffer(options.maxEvents ?? 80);
    this.runtimeAnomalies = new RingBuffer<LayoutAnomaly>(20);
    this.adapters = options.adapters ?? [];
    this.onAnomaly = options.onAnomaly;
    this.onPinTraceUpdate = options.onPinTraceUpdate;
  }

  private nowOffset(): number {
    return Date.now() - this.startTime;
  }

  start(win: Window = window, doc: Document = document): void {
    if (this.started) return;
    this.started = true;
    this.startUrl ??= redactUrl(win.location.href);
    const record = (event: AxTapeEvent) =>
      this.events.push({ event, url: redactUrl(win.location.href) });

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
      record({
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
      record({
        t: this.nowOffset(),
        kind: 'input',
        target: buildSemanticTarget(targetEl),
        length,
        redacted: true,
      });
    };

    const handleError = (event: ErrorEvent) => {
      const msg = redactSensitiveText(event.message || 'Uncaught error', 200);
      record({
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
      record({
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
      record({
        t: this.nowOffset(),
        kind: 'nav',
        to: redactUrl(win.location.href),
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
      const visualHeight = Math.round(vv.height);
      const sig = `${visualHeight}|${keyboardInsetPx}|${focusedOccluded}`;
      if (sig === this.lastViewportSig) {
        return;
      }
      this.lastViewportSig = sig;
      record({
        t: this.nowOffset(),
        kind: 'viewport',
        visualHeight,
        keyboardInsetPx,
        focusedOccluded,
      });
    };

    const recordScrollFor = (targetEl: Element) => {
      if (isAxtapeInternalElement(targetEl)) return;
      const isRootScroller =
        targetEl === doc.documentElement ||
        targetEl === doc.body ||
        targetEl === doc.scrollingElement;
      const scrollTop = Math.round(
        isRootScroller && typeof win.scrollY === 'number' ? win.scrollY : (targetEl.scrollTop ?? 0),
      );
      const scrollHeight = Math.round(targetEl.scrollHeight ?? 0);
      const prev = this.lastScrollTopByEl.get(targetEl);
      if (prev !== undefined && Math.abs(scrollTop - prev) < 4) {
        return;
      }
      this.lastScrollTopByEl.set(targetEl, scrollTop);
      record({
        t: this.nowOffset(),
        kind: 'scroll',
        container: buildSemanticTarget(targetEl),
        scrollTop,
        scrollHeight,
      });
    };

    const scheduleScrollRecord = (rawTarget: EventTarget | null) => {
      let targetEl: Element | null = null;
      if (!rawTarget || rawTarget === win || rawTarget === doc || rawTarget === doc.body) {
        targetEl = (doc.scrollingElement as Element | null) ?? doc.documentElement;
      } else if (typeof (rawTarget as Element).tagName === 'string') {
        targetEl = rawTarget as Element;
      }
      if (!targetEl || isAxtapeInternalElement(targetEl)) return;

      const existing = this.pendingScrollTimers.get(targetEl);
      if (existing) clearTimeout(existing);

      const elRef = targetEl;
      const flush = () => {
        const timer = this.pendingScrollTimers.get(elRef);
        if (timer) clearTimeout(timer);
        this.pendingScrollTimers.delete(elRef);
        this.pendingScrollFlushes.delete(elRef);
        recordScrollFor(elRef);
      };
      this.pendingScrollFlushes.set(elRef, flush);
      if (this.scrollDebounceMs <= 0) {
        flush();
      } else {
        this.pendingScrollTimers.set(elRef, setTimeout(flush, this.scrollDebounceMs));
      }
    };

    const handleDocScroll = (event: Event) => scheduleScrollRecord(event.target);
    const handleWinScroll = () => scheduleScrollRecord(win);

    doc.addEventListener('click', handleClick, true);
    doc.addEventListener('pointerdown', handlePointerDown, true);
    doc.addEventListener('input', handleInput, true);
    doc.addEventListener('focusin', handleVisualViewport, true);
    doc.addEventListener('scroll', handleDocScroll, { capture: true, passive: true });
    win.addEventListener('scroll', handleWinScroll, { passive: true });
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
      const path = redactPath(urlStr, doc.baseURI);
      // `data:` and `blob:` URLs hold values and never reach the network.
      if (!path.startsWith('/')) return origFetch(input, init);
      const seq = this.sentRequests++;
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
        record({
          t: this.nowOffset(),
          kind: 'network',
          seq,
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
        record({
          t: this.nowOffset(),
          kind: 'network',
          seq,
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
      () => doc.removeEventListener('scroll', handleDocScroll, true),
      () => win.removeEventListener('scroll', handleWinScroll),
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

  private flushPendingScrolls(): void {
    for (const flush of Array.from(this.pendingScrollFlushes.values())) {
      flush();
    }
  }

  private stopPinWatcher(): void {
    for (const fn of this.pinWatcherCleanups) fn();
    this.pinWatcherCleanups = [];
  }

  private capturePinKeyframe(forceOnScrollMove = false): void {
    if (!this.pinnedEl || !this.pinnedDoc || !this.pinnedWin || !this.pinnedTarget) return;
    if ((this.pinnedEl as { isConnected?: boolean }).isConnected === false) return;
    const sample = samplePinnedElementState(
      this.pinnedEl,
      this.pinnedDoc,
      this.pinnedWin,
      this.nowOffset(),
    );
    const prev = this.pinnedScrollTrace[this.pinnedScrollTrace.length - 1];
    const scrollMoved =
      forceOnScrollMove &&
      Boolean(
        prev &&
          (Math.abs(prev.scrollY - sample.scrollY) >= 4 ||
            (prev.containerScrollTop !== undefined &&
              sample.containerScrollTop !== undefined &&
              Math.abs(prev.containerScrollTop - sample.containerScrollTop) >= 4)),
      );
    if (!shouldRecordScrollSample(prev, sample) && !scrollMoved) return;
    this.pinnedScrollTrace = appendPinnedScrollSample(
      this.pinnedScrollTrace,
      sample,
      this.maxPinScrollSamples,
    );
    this.pinnedTarget = {
      ...this.pinnedTarget,
      scrollTrace: this.pinnedScrollTrace.slice(),
    };
    this.onPinTraceUpdate?.(this.pinnedScrollTrace.length);
  }

  pinElement(
    el: Element | null,
    doc?: Document,
    win?: Window,
  ): PinnedTargetContext | null {
    this.stopPinWatcher();
    if (!el) {
      this.pinnedEl = null;
      this.pinnedDoc = null;
      this.pinnedWin = null;
      this.pinnedScrollTrace = [];
      this.pinnedTarget = null;
      this.onPinTraceUpdate?.(0);
      return null;
    }

    const resolvedDoc = doc ?? document;
    const resolvedWin = win ?? window;
    const base = capturePinnedTarget(el, resolvedDoc, resolvedWin);
    const initialSample = samplePinnedElementState(el, resolvedDoc, resolvedWin, this.nowOffset());
    this.pinnedEl = el;
    this.pinnedDoc = resolvedDoc;
    this.pinnedWin = resolvedWin;
    this.pinnedScrollTrace = [initialSample];
    this.pinnedTarget = {
      ...base,
      scrollTrace: this.pinnedScrollTrace.slice(),
    };
    this.onPinTraceUpdate?.(1);

    let rafPending = false;
    let rafId: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSample = () => {
      if (rafPending) return;
      rafPending = true;
      const run = () => {
        rafPending = false;
        rafId = null;
        fallbackTimer = null;
        this.capturePinKeyframe(false);
      };
      if (typeof resolvedWin.requestAnimationFrame === 'function') {
        rafId = resolvedWin.requestAnimationFrame(run);
      } else {
        fallbackTimer = setTimeout(run, 16);
      }
    };

    const onScroll = () => scheduleSample();
    resolvedDoc.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
    resolvedWin.addEventListener?.('scroll', onScroll, { passive: true });

    let mutObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      try {
        mutObserver = new MutationObserver(() => scheduleSample());
        mutObserver.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
        if (el.parentElement) {
          mutObserver.observe(el.parentElement, { attributes: true, attributeFilter: ['class', 'style'] });
        }
      } catch {
        mutObserver = null;
      }
    }

    this.pinWatcherCleanups.push(
      () => resolvedDoc.removeEventListener?.('scroll', onScroll, true),
      () => resolvedWin.removeEventListener?.('scroll', onScroll),
      () => {
        if (rafId !== null && typeof resolvedWin.cancelAnimationFrame === 'function') {
          resolvedWin.cancelAnimationFrame(rafId);
        }
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
        }
      },
      () => mutObserver?.disconnect(),
    );

    return this.pinnedTarget;
  }

  stop(): void {
    this.stopPinWatcher();
    for (const timer of this.pendingScrollTimers.values()) clearTimeout(timer);
    this.pendingScrollTimers.clear();
    this.pendingScrollFlushes.clear();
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

  setPinnedTarget(pinned: PinnedTargetContext | null): void {
    this.stopPinWatcher();
    this.pinnedEl = null;
    this.pinnedDoc = null;
    this.pinnedWin = null;
    this.pinnedScrollTrace = pinned?.scrollTrace ? pinned.scrollTrace.slice() : [];
    this.pinnedTarget = pinned;
  }

  getPinnedTarget(): PinnedTargetContext | null {
    return this.pinnedTarget;
  }

  exportTape(
    note?: string,
    win: Window = window,
    doc: Document = document,
    pinnedTarget?: PinnedTargetContext | null,
  ): AxTapeV1 {
    this.flushPendingScrolls();

    let resolvedPinned = pinnedTarget !== undefined ? pinnedTarget : this.pinnedTarget;
    if (pinnedTarget === undefined && this.pinnedTarget && this.pinnedEl) {
      this.capturePinKeyframe(true);
      if ((this.pinnedEl as { isConnected?: boolean }).isConnected !== false) {
        const refreshedTarget = buildSemanticTarget(this.pinnedEl);
        const refreshedStyles = inspectElementStyles(
          this.pinnedEl,
          refreshedTarget.selector,
          this.pinnedWin ?? win,
        );
        this.pinnedTarget = {
          ...this.pinnedTarget,
          target: refreshedTarget,
          styles: refreshedStyles,
          ...(this.pinnedScrollTrace.length > 0
            ? { scrollTrace: this.pinnedScrollTrace.slice() }
            : {}),
        };
      }
      resolvedPinned = this.pinnedTarget;
    }

    const audit = layoutAudit(doc, win);
    const seen = new Set<string>();
    const mergedAnomalies: LayoutAnomaly[] = [];
    for (const an of [...audit.anomalies, ...this.runtimeAnomalies.toArray()]) {
      const hasLocator = Boolean(an.target?.selector || an.blocker?.selector);
      const normalizedDetail =
        an.code === 'HTTP_ERROR' ? an.detail.replace(/\s*\(\d+ms\)\.?$/, '') : an.detail;
      const key = hasLocator
        ? `${an.code}|${an.target?.selector ?? ''}|${an.blocker?.selector ?? ''}`
        : `${an.code}|${normalizedDetail}`;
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

    const entries = this.events.toArray();
    const { dropped } = this.events;

    return {
      schema: 'axtape@1',
      id: makeTapeId(),
      createdAt: new Date().toISOString(),
      source: this.source,
      startedAt: new Date(this.startTime).toISOString(),
      startUrl: (dropped ? entries[0]?.url : this.startUrl) ?? redactUrl(win.location.href),
      ...(dropped ? { droppedEvents: dropped } : {}),
      ...(note ? { note: redactSensitiveText(note, 200) } : {}),
      env: this.snapshotEnv(win),
      events: entries.map(entry => entry.event),
      anomalies: mergedAnomalies,
      ...(resolvedPinned ? { pinnedTarget: resolvedPinned } : {}),
      ...(adapterTraces ? { adapterTraces } : {}),
    };
  }
}
