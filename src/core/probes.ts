import type {
  ActAndTraceInput,
  ActAndTraceResult,
  ClippingAncestorInfo,
  FlexGridAncestorInfo,
  InspectStylesResult,
  LayoutAnomaly,
  LayoutAuditResult,
  PinnedScrollSample,
  PinnedTargetContext,
  ScrollContainerInfo,
  ScrollMapResult,
  ScrollPosition,
  SemanticTarget,
  StackingContextInfo,
  StickyOverlayInfo,
} from './schema.js';
import { redactSensitiveText, redactUrl } from './ring-buffer.js';
import {
  INTERACTIVE_SELECTOR,
  buildSelector,
  buildSemanticTarget,
  findNearestInteractiveSelectors,
  isAxtapeInternalElement,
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
    const stack = doc.elementsFromPoint(x, y).filter(node => !isAxtapeInternalElement(node));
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
    !isAxtapeInternalElement(active) &&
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
    el => !isAxtapeInternalElement(el) && isVisibleInViewport(el, win),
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

const scrollPosition = (el: Element): ScrollPosition => ({
  scrollTop: Math.round(el.scrollTop),
  maxScrollTop: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
  scrollLeft: Math.round(el.scrollLeft),
  maxScrollLeft: Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
  clientHeight: Math.round(el.clientHeight),
  scrollHeight: Math.round(el.scrollHeight),
});

export function scrollMap(doc: Document = document, win: Window = window): ScrollMapResult {
  const containers: ScrollContainerInfo[] = [];
  const stickyOverlays: StickyOverlayInfo[] = [];
  const all = doc.querySelectorAll('*');

  for (const el of Array.from(all)) {
    if (isAxtapeInternalElement(el)) continue;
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
        ...scrollPosition(el),
      });
    }
  }

  return {
    url: redactUrl(win.location.href),
    page: scrollPosition(doc.scrollingElement ?? doc.documentElement),
    containers: containers.slice(0, 20),
    stickyOverlays: stickyOverlays.slice(0, 20),
  };
}

export function inspectElementStyles(
  el: Element,
  selector: string = buildSelector(el),
  win: Window = window,
): InspectStylesResult {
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
  if (!el || isAxtapeInternalElement(el)) {
    return { ok: false, candidates: findNearestInteractiveSelectors(doc, selector) };
  }

  return {
    ok: true,
    result: inspectElementStyles(el, selector, win),
  };
}

const COMMENT_NODE_TYPE = 8;

export function extractSurroundingHtmlComments(
  el: Element,
  options: { maxComments?: number; maxAncestorDepth?: number; maxCommentLength?: number } = {},
): string[] {
  const maxComments = options.maxComments ?? 8;
  const maxAncestorDepth = options.maxAncestorDepth ?? 6;
  const maxCommentLength = options.maxCommentLength ?? 200;

  const comments: string[] = [];
  const seen = new Set<string>();

  const pushComment = (raw: string | null | undefined): boolean => {
    if (!raw) return false;
    const cleaned = redactSensitiveText(raw, maxCommentLength);
    if (!cleaned || seen.has(cleaned)) return false;
    seen.add(cleaned);
    comments.push(cleaned);
    return comments.length >= maxComments;
  };

  let cur: Element | null = el;
  for (let depth = 0; cur && depth <= maxAncestorDepth && comments.length < maxComments; depth++) {
    const tag = cur.tagName?.toLowerCase();
    if (tag === 'html') break;

    let sib: ChildNode | null = cur.previousSibling;
    let scannedSiblings = 0;
    while (sib && scannedSiblings < 50 && comments.length < maxComments) {
      if (sib.nodeType === COMMENT_NODE_TYPE) {
        if (pushComment(sib.nodeValue)) return comments;
      }
      sib = sib.previousSibling;
      scannedSiblings++;
    }

    if (depth === 0 && cur.childNodes) {
      for (const child of Array.from(cur.childNodes)) {
        if (child.nodeType === COMMENT_NODE_TYPE) {
          if (pushComment(child.nodeValue)) return comments;
        }
      }
    }

    cur = cur.parentElement;
  }

  return comments;
}

export function redactResourceUrl(rawUrl: string, baseHref = 'http://localhost'): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl, baseHref);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.pathname.includes('/__axtape')) {
      return null;
    }
    const cleanPath = redactSensitiveText(parsed.pathname, 240);
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function collectPageResources(
  doc: Document = document,
  win: Window = window,
): { scripts: string[]; stylesheets: string[] } {
  const baseHref = win.location?.href || 'http://localhost';
  const scripts: string[] = [];
  const stylesheets: string[] = [];
  const seenScripts = new Set<string>();
  const seenStylesheets = new Set<string>();

  const addScript = (raw: string) => {
    if (scripts.length >= 20) return;
    const clean = redactResourceUrl(raw, baseHref);
    if (!clean || seenScripts.has(clean)) return;
    seenScripts.add(clean);
    scripts.push(clean);
  };

  const addStylesheet = (raw: string) => {
    if (stylesheets.length >= 15) return;
    const clean = redactResourceUrl(raw, baseHref);
    if (!clean || seenStylesheets.has(clean)) return;
    seenStylesheets.add(clean);
    stylesheets.push(clean);
  };

  try {
    const entries = win.performance?.getEntriesByType?.('resource') as
      | Array<{ name?: string; initiatorType?: string }>
      | undefined;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const name = entry?.name;
        if (!name) continue;
        const initiator = (entry.initiatorType || '').toLowerCase();
        const pathNoQuery = name.split('?')[0]?.toLowerCase() ?? '';
        if (initiator === 'script' || /\.(?:m?js|cjs)$/.test(pathNoQuery)) {
          addScript(name);
        } else if (initiator === 'css' || /\.css$/.test(pathNoQuery)) {
          addStylesheet(name);
        }
      }
    }
  } catch {
    // ignore performance API restrictions
  }

  try {
    if (typeof doc.querySelectorAll === 'function') {
      for (const scriptEl of Array.from(doc.querySelectorAll('script[src]'))) {
        const src = scriptEl.getAttribute('src');
        if (src) addScript(src);
      }
      for (const linkEl of Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'))) {
        const href = linkEl.getAttribute('href');
        if (href) addStylesheet(href);
      }
    }
  } catch {
    // ignore DOM query failures
  }

  return { scripts, stylesheets };
}

export function capturePinnedTarget(
  el: Element,
  doc: Document = document,
  win: Window = window,
): PinnedTargetContext {
  const target = buildSemanticTarget(el);
  const styles = inspectElementStyles(el, target.selector, win);
  const htmlComments = extractSurroundingHtmlComments(el);
  const resources = collectPageResources(doc, win);
  return {
    target,
    styles,
    ...(htmlComments.length > 0 ? { htmlComments } : {}),
    ...(resources.scripts.length > 0 || resources.stylesheets.length > 0 ? { resources } : {}),
  };
}

function findNearestScrollableAncestor(el: Element, win: Window): Element | null {
  let cur = el.parentElement;
  while (cur && cur.tagName?.toLowerCase() !== 'html' && cur.tagName?.toLowerCase() !== 'body') {
    const cs = win.getComputedStyle(cur);
    if (
      /^(auto|scroll)$/.test(cs.overflowY) &&
      cur.scrollHeight > cur.clientHeight + 2
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

export function samplePinnedElementState(
  el: Element,
  doc: Document = document,
  win: Window = window,
  tOffset = 0,
): PinnedScrollSample {
  const rect = el.getBoundingClientRect();
  const cs = win.getComputedStyle(el);
  const scrollY = Math.round(
    typeof win.scrollY === 'number'
      ? win.scrollY
      : (doc.scrollingElement?.scrollTop ?? doc.documentElement?.scrollTop ?? 0),
  );
  const scrollAncestor = findNearestScrollableAncestor(el, win);
  const containerScrollTop = scrollAncestor ? Math.round(scrollAncestor.scrollTop) : undefined;

  const rawClass =
    typeof (el as HTMLElement).className === 'string'
      ? (el as HTMLElement).className
      : el.getAttribute?.('class') || '';
  const className = rawClass.trim() ? redactSensitiveText(rawClass, 120) : undefined;

  let occludedBy: string | undefined;
  if (typeof doc.elementsFromPoint === 'function') {
    const occ = checkElementOcclusion(el, doc, win);
    if (occ.occluded && occ.blocker) {
      occludedBy = occ.blocker.selector;
    }
  }

  return {
    t: Math.max(0, Math.round(tOffset)),
    scrollY,
    ...(containerScrollTop !== undefined ? { containerScrollTop } : {}),
    rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
    position: cs.position || 'static',
    ...(className ? { className } : {}),
    ...(occludedBy ? { occludedBy } : {}),
  };
}

export function shouldRecordScrollSample(
  prev: PinnedScrollSample | undefined,
  next: PinnedScrollSample,
): boolean {
  if (!prev) return true;
  if (prev.position !== next.position) return true;
  if ((prev.className ?? '') !== (next.className ?? '')) return true;
  if ((prev.occludedBy ?? '') !== (next.occludedBy ?? '')) return true;
  if (Math.abs(prev.rect[1] - next.rect[1]) >= 20) return true;
  if (Math.abs(prev.rect[0] - next.rect[0]) >= 10) return true;
  if (Math.abs(prev.rect[2] - next.rect[2]) >= 4 || Math.abs(prev.rect[3] - next.rect[3]) >= 4) {
    return true;
  }
  if (Math.abs(prev.scrollY - next.scrollY) >= 120) return true;
  if (
    prev.containerScrollTop !== undefined &&
    next.containerScrollTop !== undefined &&
    Math.abs(prev.containerScrollTop - next.containerScrollTop) >= 120
  ) {
    return true;
  }
  return false;
}

export function appendPinnedScrollSample(
  samples: PinnedScrollSample[],
  next: PinnedScrollSample,
  maxSamples = 20,
): PinnedScrollSample[] {
  const cap = Math.max(2, maxSamples);
  if (samples.length < cap) {
    return [...samples, next];
  }
  // Preserve baseline sample at index 0 + most recent (cap - 1) samples
  return [samples[0]!, ...samples.slice(samples.length - (cap - 2)), next];
}

export function formatClipboardPin(
  pinnedTarget: PinnedTargetContext,
  options: { url?: string; note?: string; sessionId?: string } = {},
): string {
  const { target, htmlComments, resources, scrollTrace } = pinnedTarget;
  const dims = target.rect ? `, ${target.rect[2]}x${target.rect[3]}` : '';
  const labelPart = target.label ? ` "${redactSensitiveText(target.label, 40)}"` : '';
  const lines: string[] = [
    `[axtape pin] ${target.selector} (${target.tag}${dims})${labelPart}`,
  ];

  if (options.url) {
    lines.push(`URL: ${redactUrl(options.url)}`);
  }
  if (options.note) {
    lines.push(`Note: ${redactSensitiveText(options.note, 200)}`);
  }
  if (htmlComments && htmlComments.length > 0) {
    const shown = htmlComments.slice(0, 2).map(c => `<!-- ${c} -->`).join(' | ');
    const more = htmlComments.length > 2 ? ` (+${htmlComments.length - 2} more)` : '';
    lines.push(`Comments: ${shown}${more}`);
  }
  if (scrollTrace && scrollTrace.length > 1) {
    const first = scrollTrace[0]!;
    const last = scrollTrace[scrollTrace.length - 1]!;
    const positions = scrollTrace
      .map(s => s.position)
      .filter((pos, idx, arr) => idx === 0 || pos !== arr[idx - 1])
      .slice(0, 6)
      .join('->');
    lines.push(
      `Scroll trace: ${scrollTrace.length} keyframes (scrollY ${first.scrollY}->${last.scrollY}, pos: ${positions})`,
    );
  }
  if (resources) {
    const all = [...resources.scripts, ...resources.stylesheets];
    if (all.length > 0) {
      const localFirst = [
        ...all.filter(u => /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(u)),
        ...all.filter(u => !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(u)),
      ];
      const shown = localFirst.slice(0, 3).join(', ');
      const more = localFirst.length > 3 ? ` (+${localFirst.length - 3} more)` : '';
      lines.push(`Resources: ${shown}${more}`);
    }
  }
  const sessionPart = options.sessionId ? ` (session: ${options.sessionId})` : '';
  lines.push(`Next: call axtape_get_latest_tape()${sessionPart} for full CSS X-ray & anomalies.`);
  return lines.join('\n');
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

/** Moves the focus as a mouse press on `el` does: to the nearest element that takes it, or to none. */
function moveFocusTo(el: Element, doc: Document): void {
  let node: Element | null = el;
  while (node) {
    // `focus()` of a label goes to its field, which the press does not do.
    if (node.localName !== 'label') (node as HTMLElement).focus?.({ preventScroll: true });
    const root = node.getRootNode() as Document | ShadowRoot;
    if (root.activeElement === node) return;
    node = node.parentElement ?? ('host' in root ? root.host : null);
  }
  (doc.activeElement as HTMLElement | null)?.blur?.();
}

/**
 * Clicks the way a mouse does. `el.click()` sends no press and leaves the focus
 * where it was, so a page that reacts to either one behaves differently.
 */
function clickLikeUser(el: Element, doc: Document, win: Window): void {
  const disabled = el.closest(':disabled:not(fieldset)') !== null;
  const rect = el.getBoundingClientRect();
  const init = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    detail: 1,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
  };
  const pointer = { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true };

  // A cancelled `pointerdown` stops the mouse events and the focus, but not the click.
  // A disabled control gets neither mouse events nor the click.
  const pressed = el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, detail: 0, buttons: 1 }));
  if (pressed && (disabled || el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 })))) {
    moveFocusTo(el, doc);
  }
  // Nothing is clicked when the press or the lost focus took the element away.
  if (!el.isConnected) return;
  el.dispatchEvent(new PointerEvent('pointerup', { ...pointer, detail: 0 }));
  if (disabled) return;
  if (pressed) el.dispatchEvent(new MouseEvent('mouseup', init));
  if (el.isConnected) el.dispatchEvent(new PointerEvent('click', pointer));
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

  if (!el || isAxtapeInternalElement(el)) {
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
            : 'Call axtape_layout_audit or axtape_scroll_map to inspect visible elements.',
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
      // A change of a text has the text node as its target.
      if (!isAxtapeInternalElement(r.target instanceof Element ? r.target : r.target.parentElement)) {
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
      if (!occludedBy) clickLikeUser(el, doc, win);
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
