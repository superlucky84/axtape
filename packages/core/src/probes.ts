import type {
  ActAndTraceInput,
  ActAndTraceResult,
  ClippingAncestorInfo,
  FlexGridAncestorInfo,
  InspectStylesResult,
  LayoutAnomaly,
  LayoutAuditResult,
  ScrollContainerInfo,
  ScrollMapResult,
  SemanticTarget,
  StackingContextInfo,
  StickyOverlayInfo,
} from './schema.js';
import { redactUrl } from './ring-buffer.js';
import {
  INTERACTIVE_SELECTOR,
  buildSelector,
  buildSemanticTarget,
  findNearestInteractiveSelectors,
  isBugtapeInternalElement,
} from './selector.js';

type Rgba = [number, number, number, number];

function parseRgba(color: string): Rgba | null {
  const m = color.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!m) return null;
  return [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] !== undefined ? Number(m[4]) : 1,
  ];
}

function compositeOver(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  const inv = 1 - a;
  const outA = a + bottom[3] * inv;
  if (outA <= 0) return [255, 255, 255, 1];
  return [
    (top[0] * a + bottom[0] * bottom[3] * inv) / outA,
    (top[1] * a + bottom[1] * bottom[3] * inv) / outA,
    (top[2] * a + bottom[2] * bottom[3] * inv) / outA,
    outA,
  ];
}

function relativeLuminance([r, g, b]: Rgba): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function computeContrastRatio(fgColor: string, bgColor: string): number | null {
  const fgRaw = parseRgba(fgColor);
  const bgRaw = parseRgba(bgColor);
  if (!fgRaw || !bgRaw) return null;
  const opaqueBg = bgRaw[3] < 1 ? compositeOver(bgRaw, [255, 255, 255, 1]) : bgRaw;
  const effectiveFg = fgRaw[3] < 1 ? compositeOver(fgRaw, opaqueBg) : fgRaw;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(opaqueBg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

export function getEffectiveBackgroundColor(el: Element, win: Window): string {
  const layers: Rgba[] = [];
  let cur: Element | null = el;
  while (cur) {
    const bg = win.getComputedStyle(cur).backgroundColor;
    const parsed = parseRgba(bg);
    if (parsed && parsed[3] > 0) {
      layers.push(parsed);
      if (parsed[3] >= 0.999) break;
    }
    cur = cur.parentElement;
  }
  let acc: Rgba = [255, 255, 255, 1];
  for (let i = layers.length - 1; i >= 0; i--) {
    acc = compositeOver(layers[i]!, acc);
  }
  return `rgb(${Math.round(acc[0])}, ${Math.round(acc[1])}, ${Math.round(acc[2])})`;
}

export function getStackingContextReasons(style: CSSStyleDeclaration): string[] {
  const reasons: string[] = [];
  if (style.position !== 'static' && style.zIndex !== 'auto') {
    reasons.push(`position:${style.position} + z-index:${style.zIndex}`);
  }
  if (parseFloat(style.opacity) < 1) {
    reasons.push(`opacity:${style.opacity}`);
  }
  if (style.transform && style.transform !== 'none') {
    reasons.push('transform');
  }
  if (style.filter && style.filter !== 'none') {
    reasons.push('filter');
  }
  if (style.isolation === 'isolate') {
    reasons.push('isolation:isolate');
  }
  if (style.contain && /\b(layout|paint|strict|content)\b/.test(style.contain)) {
    reasons.push(`contain:${style.contain}`);
  }
  if (style.willChange && /\b(transform|opacity|filter)\b/.test(style.willChange)) {
    reasons.push(`will-change:${style.willChange}`);
  }
  return reasons;
}

function isVisibleInViewport(el: Element, win: Window): boolean {
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return false;
  if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= win.innerHeight || rect.left >= win.innerWidth) {
    return false;
  }
  return true;
}

export function checkElementOcclusion(
  el: Element,
  doc: Document,
  win: Window,
): { occluded: boolean; blocker?: SemanticTarget; coverageRatio: number } {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { occluded: false, coverageRatio: 0 };
  }

  // Sample 5 points (center + 4 inner quadrants) for reliable occlusion estimation
  const points: Array<[number, number]> = [
    [rect.left + rect.width * 0.5, rect.top + rect.height * 0.5],
    [rect.left + rect.width * 0.25, rect.top + rect.height * 0.25],
    [rect.left + rect.width * 0.75, rect.top + rect.height * 0.25],
    [rect.left + rect.width * 0.25, rect.top + rect.height * 0.75],
    [rect.left + rect.width * 0.75, rect.top + rect.height * 0.75],
  ];

  let blockedPoints = 0;
  let primaryBlocker: Element | null = null;
  let validSamples = 0;

  for (const [x, y] of points) {
    if (x < 0 || y < 0 || x >= win.innerWidth || y >= win.innerHeight) continue;
    validSamples++;
    const stack = doc.elementsFromPoint(x, y).filter(node => !isBugtapeInternalElement(node));
    const top = stack[0];
    if (!top) continue;
    if (top !== el && !el.contains(top) && !top.contains(el)) {
      blockedPoints++;
      if (!primaryBlocker) primaryBlocker = top;
    }
  }

  if (validSamples === 0) return { occluded: false, coverageRatio: 0 };
  const coverageRatio = blockedPoints / validSamples;
  if (coverageRatio >= 0.5 && primaryBlocker) {
    return {
      occluded: true,
      blocker: buildSemanticTarget(primaryBlocker),
      coverageRatio,
    };
  }
  return { occluded: false, coverageRatio };
}

export function findClippingAncestors(el: Element, win: Window): ClippingAncestorInfo[] {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return [];
  const results: ClippingAncestorInfo[] = [];
  let cur = el.parentElement;
  while (cur && cur.tagName.toLowerCase() !== 'html') {
    const style = win.getComputedStyle(cur);
    const clipsX = /^(hidden|clip|auto|scroll)$/.test(style.overflowX);
    const clipsY = /^(hidden|clip|auto|scroll)$/.test(style.overflowY);
    if (clipsX || clipsY) {
      const cRect = cur.getBoundingClientRect();
      const top = clipsY ? Math.max(0, Math.round(cRect.top - rect.top)) : 0;
      const bottom = clipsY ? Math.max(0, Math.round(rect.bottom - cRect.bottom)) : 0;
      const left = clipsX ? Math.max(0, Math.round(cRect.left - rect.left)) : 0;
      const right = clipsX ? Math.max(0, Math.round(rect.right - cRect.right)) : 0;
      if (top > 2 || bottom > 2 || left > 2 || right > 2) {
        const clippedHoriz = left > 2 || right > 2;
        const clippedVert = top > 2 || bottom > 2;
        const canScrollX = /^(auto|scroll)$/.test(style.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
        const canScrollY = /^(auto|scroll)$/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
        const scrollable =
          (!clippedHoriz || canScrollX) && (!clippedVert || canScrollY);
        results.push({
          selector: buildSelector(cur),
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          scrollable,
          clippedPx: { top, right, bottom, left },
        });
      }
    }
    cur = cur.parentElement;
  }
  return results;
}

export function layoutAudit(doc: Document = document, win: Window = window): LayoutAuditResult {
  const anomalies: LayoutAnomaly[] = [];
  const docEl = doc.documentElement;
  const horizontalOverflowPx = Math.max(0, Math.round(docEl.scrollWidth - win.innerWidth));

  if (horizontalOverflowPx > 1) {
    anomalies.push({
      code: 'HORIZONTAL_OVERFLOW',
      severity: 'warn',
      detail: `Document overflows viewport horizontally by ${horizontalOverflowPx}px (${docEl.scrollWidth}px > ${win.innerWidth}px).`,
    });
  }

  // Visual viewport keyboard check
  const vv = win.visualViewport;
  const keyboardInsetPx = vv ? Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop)) : 0;
  const active = doc.activeElement;
  if (
    vv &&
    keyboardInsetPx > 80 &&
    active &&
    !isBugtapeInternalElement(active) &&
    /^(input|textarea|select)$/i.test(active.tagName)
  ) {
    const aRect = active.getBoundingClientRect();
    const visibleBottom = vv.offsetTop + vv.height;
    if (aRect.bottom > visibleBottom) {
      anomalies.push({
        code: 'FOCUSED_INPUT_HIDDEN_BY_KEYBOARD',
        severity: 'error',
        target: buildSemanticTarget(active),
        detail: `Focused input bottom (${Math.round(aRect.bottom)}px) is below visualViewport bottom (${Math.round(visibleBottom)}px) due to ${keyboardInsetPx}px keyboard inset.`,
      });
    }
  }

  const interactive = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter(
    el => !isBugtapeInternalElement(el) && isVisibleInViewport(el, win),
  );

  const maxCheck = 60;
  const checked = interactive.slice(0, maxCheck);
  for (const el of checked) {
    const occ = checkElementOcclusion(el, doc, win);
    if (occ.occluded && occ.blocker) {
      const target = buildSemanticTarget(el);
      anomalies.push({
        code: 'CLICK_OCCLUDED',
        severity: 'error',
        target,
        blocker: occ.blocker,
        detail: `${target.selector} is occluded (${Math.round(occ.coverageRatio * 100)}%) by ${occ.blocker.selector}.`,
      });
      continue;
    }

    const clips = findClippingAncestors(el, win).filter(c => !c.scrollable);
    const firstClip = clips[0];
    if (firstClip) {
      const target = buildSemanticTarget(el);
      const { top, right, bottom, left } = firstClip.clippedPx;
      anomalies.push({
        code: 'CLIPPED_INTERACTIVE',
        severity: 'warn',
        target,
        detail: `${target.selector} is clipped by ${firstClip.selector} (top:${top}px right:${right}px bottom:${bottom}px left:${left}px).`,
      });
    }
  }

  return {
    url: redactUrl(win.location.href),
    viewport: {
      width: win.innerWidth,
      height: win.innerHeight,
      ...(vv ? { visualHeight: Math.round(vv.height), keyboardInsetPx } : {}),
    },
    horizontalOverflowPx,
    anomalies,
    checkedInteractiveCount: checked.length,
  };
}

export function scrollMap(doc: Document = document, win: Window = window): ScrollMapResult {
  const containers: ScrollContainerInfo[] = [];
  const stickyOverlays: StickyOverlayInfo[] = [];
  const all = doc.querySelectorAll('*');

  for (const el of Array.from(all)) {
    if (isBugtapeInternalElement(el)) continue;
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;

    if (style.position === 'fixed' || style.position === 'sticky') {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        stickyOverlays.push({
          target: buildSemanticTarget(el),
          position: style.position,
          zIndex: style.zIndex,
        });
      }
    }

    const scrollableY =
      /^(auto|scroll)$/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 2;
    const scrollableX =
      /^(auto|scroll)$/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 2;
    if (scrollableY || scrollableX) {
      containers.push({
        target: buildSemanticTarget(el),
        scrollTop: Math.round(el.scrollTop),
        maxScrollTop: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
        scrollLeft: Math.round(el.scrollLeft),
        maxScrollLeft: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
        clientHeight: Math.round(el.clientHeight),
        scrollHeight: Math.round(el.scrollHeight),
      });
    }
  }

  return {
    url: redactUrl(win.location.href),
    containers: containers.slice(0, 20),
    stickyOverlays: stickyOverlays.slice(0, 20),
  };
}

export function inspectStyles(
  selector: string,
  doc: Document = document,
  win: Window = window,
): { ok: true; result: InspectStylesResult } | { ok: false; candidates: string[] } {
  let el: Element | null = null;
  try {
    el = doc.querySelector(selector);
  } catch {
    return { ok: false, candidates: findNearestInteractiveSelectors(doc, selector) };
  }
  if (!el || isBugtapeInternalElement(el)) {
    return { ok: false, candidates: findNearestInteractiveSelectors(doc, selector) };
  }

  const style = win.getComputedStyle(el);
  const rect = el.getBoundingClientRect();

  const flexGridChain: FlexGridAncestorInfo[] = [];
  const stackingContexts: StackingContextInfo[] = [];

  let cur: Element | null = el;
  let steps = 0;
  while (cur && cur.tagName.toLowerCase() !== 'html' && steps < 12) {
    const cs = cur === el ? style : win.getComputedStyle(cur);
    const sel = buildSelector(cur);

    if (
      flexGridChain.length < 4 &&
      /\b(flex|inline-flex|grid|inline-grid)\b/.test(cs.display)
    ) {
      flexGridChain.push({
        selector: sel,
        display: cs.display,
        ...(cs.display.includes('flex')
          ? { flexDirection: cs.flexDirection, flexWrap: cs.flexWrap }
          : {}),
        minWidth: cs.minWidth,
        minHeight: cs.minHeight,
        alignItems: cs.alignItems,
        justifyContent: cs.justifyContent,
        gap: cs.gap,
        ...(cs.display.includes('grid') ? { gridTemplateColumns: cs.gridTemplateColumns } : {}),
      });
    }

    const scReasons = getStackingContextReasons(cs);
    if (scReasons.length > 0) {
      stackingContexts.push({
        selector: sel,
        zIndex: cs.zIndex,
        position: cs.position,
        reasons: scReasons,
      });
    }

    cur = cur.parentElement;
    steps++;
  }

  const clippingAncestors = findClippingAncestors(el, win);
  const effectiveBg = getEffectiveBackgroundColor(el, win);
  const contrastRatio = computeContrastRatio(style.color, effectiveBg);

  return {
    ok: true,
    result: {
      selector,
      target: buildSemanticTarget(el),
      boxModel: {
        rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
        margin: style.margin,
        padding: style.padding,
        border: `${style.borderTopWidth} ${style.borderTopStyle}`,
        boxSizing: style.boxSizing,
        display: style.display,
        position: style.position,
        zIndex: style.zIndex,
        visibility: style.visibility,
        opacity: parseFloat(style.opacity),
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        contentOverflow: {
          xPx: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
          yPx: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
        },
      },
      flexGridChain,
      stackingContexts,
      clippingAncestors,
      typography: {
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        fontWeight: style.fontWeight,
        color: style.color,
        effectiveBackgroundColor: effectiveBg,
        contrastRatio,
      },
    },
  };
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

interface TraceListener {
  onFetch: () => void;
  onConsoleError: (msg: string) => void;
}

interface WindowTapState {
  listeners: Set<TraceListener>;
  origFetch: typeof fetch;
  origConsoleError: typeof console.error;
}

const windowTaps = new WeakMap<Window, WindowTapState>();

function subscribeTraceTap(win: Window, listener: TraceListener): () => void {
  let state = windowTaps.get(win);
  if (!state) {
    const origFetch = win.fetch;
    const origConsoleError = console.error;
    const listeners = new Set<TraceListener>();
    state = { listeners, origFetch, origConsoleError };
    windowTaps.set(win, state);

    win.fetch = (async (...args: Parameters<typeof fetch>) => {
      for (const l of listeners) l.onFetch();
      return origFetch.apply(win, args);
    }) as typeof fetch;

    console.error = (...args: unknown[]) => {
      const msg = args.map(a => String(a)).join(' ').slice(0, 200);
      for (const l of listeners) l.onConsoleError(msg);
      origConsoleError.apply(console, args);
    };
  }

  state.listeners.add(listener);
  return () => {
    const current = windowTaps.get(win);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      win.fetch = current.origFetch;
      console.error = current.origConsoleError;
      windowTaps.delete(win);
    }
  };
}

export async function actAndTrace(
  input: ActAndTraceInput,
  doc: Document = document,
  win: Window = window,
): Promise<ActAndTraceResult> {
  const urlBefore = redactUrl(win.location.href);
  let el: Element | null = null;
  try {
    el = doc.querySelector(input.selector);
  } catch {
    el = null;
  }

  if (!el || isBugtapeInternalElement(el)) {
    const candidates = findNearestInteractiveSelectors(doc, input.selector);
    return {
      ok: false,
      action: input.action,
      urlBefore,
      urlAfter: urlBefore,
      effect: { domMutations: 0, networkStarted: 0, consoleErrors: [] },
      anomalies: [],
      error: {
        code: 'TARGET_NOT_FOUND',
        message: `Element matching "${input.selector}" was not found.`,
        suggested_action:
          candidates.length > 0
            ? `Try one of these nearby interactive selectors: ${candidates.join(', ')}`
            : 'Call bugtape_layout_audit or bugtape_scroll_map to inspect visible elements.',
        candidates,
      },
    };
  }

  const target = buildSemanticTarget(el);
  const anomalies: LayoutAnomaly[] = [];
  let occludedBy: SemanticTarget | undefined;

  if (input.action === 'click') {
    const occ = checkElementOcclusion(el, doc, win);
    if (occ.occluded && occ.blocker) {
      occludedBy = occ.blocker;
      anomalies.push({
        code: 'CLICK_OCCLUDED',
        severity: 'error',
        target,
        blocker: occ.blocker,
        detail: `${target.selector} is occluded (${Math.round(occ.coverageRatio * 100)}%) by ${occ.blocker.selector}; click would be intercepted.`,
      });
    }
  }

  let domMutations = 0;
  let networkStarted = 0;
  const consoleErrors: string[] = [];

  const observer = new MutationObserver(records => {
    for (const r of records) {
      if (!isBugtapeInternalElement(r.target as Element)) {
        domMutations++;
      }
    }
  });
  observer.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  });

  const detachTap = subscribeTraceTap(win, {
    onFetch: () => {
      networkStarted++;
    },
    onConsoleError: msg => {
      consoleErrors.push(msg);
    },
  });

  try {
    if (input.action === 'click') {
      if (!occludedBy) {
        (el as HTMLElement).click();
      }
    } else if (input.action === 'focus') {
      (el as HTMLElement).focus();
    } else if (input.action === 'scroll') {
      el.scrollTop = input.scrollTop ?? 0;
    } else if (input.action === 'input') {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        el.focus();
        setNativeInputValue(el, input.value ?? '');
      }
    }

    const settleMs = Math.min(Math.max(input.settleMs ?? 120, 20), 2000);
    await new Promise(resolve => setTimeout(resolve, settleMs));
  } finally {
    observer.disconnect();
    detachTap();
  }

  const urlAfter = redactUrl(win.location.href);
  const deadClick =
    input.action === 'click' &&
    !occludedBy &&
    domMutations === 0 &&
    networkStarted === 0 &&
    consoleErrors.length === 0 &&
    urlBefore === urlAfter;

  if (deadClick) {
    anomalies.push({
      code: 'DEAD_CLICK',
      severity: 'warn',
      target,
      detail: `Clicking ${target.selector} produced 0 DOM mutations, 0 network requests, and no navigation.`,
    });
  }

  return {
    ok: !occludedBy,
    action: input.action,
    target,
    ...(occludedBy ? { occludedBy } : {}),
    ...(input.action === 'click' ? { deadClick } : {}),
    urlBefore,
    urlAfter,
    effect: { domMutations, networkStarted, consoleErrors },
    anomalies,
  };
}
