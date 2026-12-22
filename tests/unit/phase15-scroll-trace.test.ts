import { describe, expect, it } from 'vitest';
import {
  LiveObserver,
  appendPinnedScrollSample,
  formatClipboardPin,
  shouldRecordScrollSample,
  type PinnedScrollSample,
  type PinnedTargetContext,
} from '../../dist/core/index.js';

function createFakeDomEnv() {
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const vvListeners = new Map<string, Set<(ev: unknown) => void>>();

  const state = {
    scrollY: 0,
    vvHeight: 900,
    elRectY: 120,
    elPosition: 'relative',
    elClassName: 'article-nav',
    elConnected: true,
  };

  const docEl = {
    nodeType: 1,
    tagName: 'HTML',
    id: '',
    classList: [],
    scrollTop: 0,
    scrollHeight: 3200,
    scrollWidth: 1280,
    clientWidth: 1280,
    clientHeight: 900,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      width: 1280,
      height: 3200,
      top: 0,
      left: 0,
      right: 1280,
      bottom: 3200,
    }),
  } as unknown as Element;

  const targetEl = {
    nodeType: 1,
    tagName: 'NAV',
    id: 'sticky-nav',
    textContent: 'Section Tabs',
    get className() {
      return state.elClassName;
    },
    get isConnected() {
      return state.elConnected;
    },
    classList: [],
    parentElement: null,
    previousSibling: null,
    childNodes: [],
    children: [],
    scrollWidth: 1280,
    clientWidth: 1280,
    scrollHeight: 48,
    clientHeight: 48,
    getAttribute: (name: string) => (name === 'id' ? 'sticky-nav' : name === 'class' ? state.elClassName : null),
    hasAttribute: (name: string) => name === 'id',
    getBoundingClientRect: () => ({
      x: 0,
      y: state.elRectY,
      width: 1280,
      height: 48,
      top: state.elRectY,
      left: 0,
      right: 1280,
      bottom: state.elRectY + 48,
    }),
  } as unknown as Element;

  const fakeDoc = {
    documentElement: docEl,
    scrollingElement: docEl,
    body: null,
    activeElement: null,
    querySelectorAll: () => [],
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
  } as unknown as Document;

  const visualViewport = {
    get width() {
      return 1280;
    },
    get height() {
      return state.vvHeight;
    },
    offsetTop: 0,
    scale: 1,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (!vvListeners.has(type)) vvListeners.set(type, new Set());
      vvListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      vvListeners.get(type)?.delete(fn);
    },
  };

  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 900,
    devicePixelRatio: 2,
    get scrollY() {
      return state.scrollY;
    },
    location: { href: 'https://stg-www.example.com/article/1' },
    navigator: { userAgent: 'Chrome/159.0' },
    visualViewport,
    fetch: () => Promise.resolve({ ok: true, status: 200 } as Response),
    getComputedStyle: () =>
      ({
        margin: '0px',
        padding: '0px',
        borderTopWidth: '0px',
        borderTopStyle: 'none',
        boxSizing: 'border-box',
        display: 'block',
        position: state.elPosition,
        zIndex: state.elPosition === 'fixed' ? '100' : 'auto',
        visibility: 'visible',
        opacity: '1',
        transform: 'none',
        filter: 'none',
        isolation: 'auto',
        contain: 'none',
        willChange: 'auto',
        overflowX: 'visible',
        overflowY: 'visible',
        fontSize: '14px',
        lineHeight: '20px',
        fontWeight: '600',
        color: 'rgb(17, 17, 17)',
        backgroundColor: 'rgb(255, 255, 255)',
      }) as unknown as CSSStyleDeclaration,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  } as unknown as Window;

  const fireScroll = (target: unknown = fakeDoc) => {
    for (const fn of docListeners.get('scroll') ?? []) fn({ target });
    for (const fn of winListeners.get('scroll') ?? []) fn({ target: fakeWin });
  };

  const fireVisualViewportScroll = () => {
    for (const fn of vvListeners.get('scroll') ?? []) fn({});
  };

  return { state, docEl, targetEl, fakeDoc, fakeWin, docListeners, winListeners, fireScroll, fireVisualViewportScroll };
}

describe('Phase 15: Scroll timeline, viewport deduplication & pinnedTarget.scrollTrace', () => {
  it('suppresses consecutive identical viewport events and records debounced kind:scroll events with export flush', async () => {
    const env = createFakeDomEnv();
    const observer = new LiveObserver({ scrollDebounceMs: 60 });
    observer.start(env.fakeWin, env.fakeDoc);

    // 10 identical visualViewport scroll callbacks -> only 1 viewport event recorded
    for (let i = 0; i < 10; i++) {
      env.fireVisualViewportScroll();
    }
    env.state.vvHeight = 600; // keyboard opens -> 2nd viewport event recorded
    env.fireVisualViewportScroll();
    env.fireVisualViewportScroll(); // duplicate suppressed

    // Rapid scroll events coalesce via debounce
    env.state.scrollY = 100;
    env.fireScroll();
    env.state.scrollY = 250;
    env.fireScroll();
    env.state.scrollY = 420;
    env.fireScroll();

    await new Promise(r => setTimeout(r, 90));

    // Tiny 2px jitter ignored
    env.state.scrollY = 422;
    env.fireScroll();
    await new Promise(r => setTimeout(r, 90));

    // Scroll right before exportTape is flushed immediately without waiting for debounce
    env.state.scrollY = 780;
    env.fireScroll();
    const tape = observer.exportTape(undefined, env.fakeWin, env.fakeDoc);
    observer.stop();

    const viewportEvents = tape.events.filter(e => e.kind === 'viewport');
    expect(viewportEvents).toHaveLength(2);
    expect(viewportEvents[0]!.visualHeight).toBe(900);
    expect(viewportEvents[1]!.visualHeight).toBe(600);

    const scrollEvents = tape.events.filter(e => e.kind === 'scroll');
    expect(scrollEvents.map(e => e.scrollTop)).toEqual([420, 780]);
    expect(scrollEvents[0]!.scrollHeight).toBe(3200);
  });

  it('tracks pinned element sticky/class transitions in scrollTrace, redacts sensitive class text, caps at 20, and cleans up listeners', () => {
    const env = createFakeDomEnv();
    const traceCounts: number[] = [];
    const observer = new LiveObserver({
      scrollDebounceMs: 0,
      maxPinScrollSamples: 20,
      onPinTraceUpdate: count => traceCounts.push(count),
    });
    observer.start(env.fakeWin, env.fakeDoc);

    const initial = observer.pinElement(env.targetEl, env.fakeDoc, env.fakeWin);
    expect(initial?.scrollTrace).toHaveLength(1);
    expect(initial?.scrollTrace?.[0]).toMatchObject({
      scrollY: 0,
      position: 'relative',
      className: 'article-nav',
      rect: [0, 120, 1280, 48],
    });

    // Scroll down -> triggers sticky/fixed transition + class change (with sensitive token redacted)
    env.state.scrollY = 320;
    env.state.elRectY = 0;
    env.state.elPosition = 'fixed';
    env.state.elClassName = 'article-nav is-sticky token=secret_abc_999';
    env.fireScroll();

    // Small unchanged scroll does not spam keyframes
    env.state.scrollY = 330;
    env.fireScroll();

    // Large scroll progression records another keyframe
    env.state.scrollY = 600;
    env.fireScroll();

    const tape = observer.exportTape('sticky snapped cleanly', env.fakeWin, env.fakeDoc);
    const trace = tape.pinnedTarget?.scrollTrace ?? [];
    expect(trace.length).toBe(3);
    expect(trace[0]!.position).toBe('relative');
    expect(trace[1]!.position).toBe('fixed');
    expect(trace[1]!.className).toContain('is-sticky');
    expect(trace[1]!.className).not.toContain('secret_abc_999');
    expect(trace[2]!.scrollY).toBe(600);
    expect(traceCounts[traceCounts.length - 1]).toBe(3);

    // formatClipboardPin summarizes scrollTrace cleanly
    const clip = formatClipboardPin(tape.pinnedTarget!, {
      url: 'https://stg-www.example.com/article/1',
      note: 'sticky transition',
    });
    expect(clip).toContain('Scroll trace: 3 keyframes (scrollY 0->600, pos: relative->fixed)');

    // Unpin removes pin watcher listeners cleanly
    const docScrollBeforeUnpin = env.docListeners.get('scroll')?.size ?? 0;
    observer.pinElement(null);
    const docScrollAfterUnpin = env.docListeners.get('scroll')?.size ?? 0;
    expect(docScrollAfterUnpin).toBe(docScrollBeforeUnpin - 1);

    observer.stop();
    expect(env.docListeners.get('scroll')?.size ?? 0).toBe(0);
    expect(env.winListeners.get('scroll')?.size ?? 0).toBe(0);
  });

  it('compresses and caps PinnedScrollSample arrays at 20 while preserving baseline keyframe 0 and latest state', () => {
    const base: PinnedScrollSample = {
      t: 0,
      scrollY: 0,
      rect: [0, 100, 300, 40],
      position: 'relative',
      className: 'nav',
    };
    expect(shouldRecordScrollSample(base, { ...base, t: 50, scrollY: 10 })).toBe(false);
    expect(shouldRecordScrollSample(base, { ...base, t: 50, position: 'sticky' })).toBe(true);
    expect(shouldRecordScrollSample(base, { ...base, t: 50, className: 'nav is-sticky' })).toBe(true);
    expect(shouldRecordScrollSample(base, { ...base, t: 50, occludedBy: '#header' })).toBe(true);
    expect(shouldRecordScrollSample(base, { ...base, t: 50, rect: [0, 60, 300, 40] })).toBe(true);
    expect(shouldRecordScrollSample(base, { ...base, t: 50, scrollY: 200 })).toBe(true);

    let samples: PinnedScrollSample[] = [base];
    for (let i = 1; i <= 30; i++) {
      samples = appendPinnedScrollSample(
        samples,
        { ...base, t: i * 100, scrollY: i * 150 },
        20,
      );
    }
    expect(samples).toHaveLength(20);
    expect(samples[0]!.scrollY).toBe(0); // baseline preserved
    expect(samples[samples.length - 1]!.scrollY).toBe(30 * 150); // latest preserved
  });

  it('keeps formatClipboardPin clean without Scroll trace line when only 1 static sample exists', () => {
    const pinned: PinnedTargetContext = {
      target: { selector: '#btn', tag: 'button', rect: [0, 0, 100, 32] },
      styles: {} as PinnedTargetContext['styles'],
      scrollTrace: [{ t: 0, scrollY: 0, rect: [0, 0, 100, 32], position: 'static' }],
    };
    const clip = formatClipboardPin(pinned);
    expect(clip).not.toContain('Scroll trace:');
  });

  it('omits noisy textContent labels on html/body scroll containers and deduplicates HTTP_ERROR differing only by durationMs', async () => {
    const env = createFakeDomEnv();
    (env.docEl as unknown as { textContent: string }).textContent = 'Site Title var SECRET_SCRIPT = { a: 1 };';

    let callNum = 0;
    env.fakeWin.fetch = () => {
      callNum++;
      return Promise.resolve({ ok: false, status: 503 } as Response);
    };

    const observer = new LiveObserver({ scrollDebounceMs: 0 });
    observer.start(env.fakeWin, env.fakeDoc);

    env.state.scrollY = 300;
    env.fireScroll();

    await env.fakeWin.fetch('https://stg-www.example.com/g/collect', { method: 'POST' });
    await new Promise(r => setTimeout(r, 15));
    await env.fakeWin.fetch('https://stg-www.example.com/g/collect', { method: 'POST' });
    await env.fakeWin.fetch('https://stg-www.example.com/api/other', { method: 'GET' });

    const tape = observer.exportTape(undefined, env.fakeWin, env.fakeDoc);
    observer.stop();

    const scrollEv = tape.events.find(e => e.kind === 'scroll');
    expect(scrollEv).toBeDefined();
    expect(scrollEv!.container.selector).toBe('html');
    expect(scrollEv!.container.label).toBeUndefined();

    const httpErrors = tape.anomalies.filter(a => a.code === 'HTTP_ERROR');
    expect(callNum).toBe(3);
    expect(httpErrors).toHaveLength(2);
    expect(httpErrors.filter(a => a.detail.includes('/g/collect'))).toHaveLength(1);
    expect(httpErrors.filter(a => a.detail.includes('/api/other'))).toHaveLength(1);
  });
});
