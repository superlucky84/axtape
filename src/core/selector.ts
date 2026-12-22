import type { SemanticTarget } from './schema.js';
import { redactSensitiveText } from './ring-buffer.js';

export const AXTAPE_OVERLAY_TAG = 'axtape-pill';

function escapeCssIdent(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}

export function isAxtapeInternalElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.tagName.toLowerCase() === AXTAPE_OVERLAY_TAG) return true;
  if (el.closest?.(AXTAPE_OVERLAY_TAG)) return true;
  if (el.hasAttribute?.('data-axtape-internal')) return true;
  return false;
}

export function buildSelector(el: Element): string {
  const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id');
  if (testId) {
    return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
  }

  if (el.id) {
    return `#${escapeCssIdent(el.id)}`;
  }

  const ariaLabel = el.getAttribute('aria-label');
  const tag = el.tagName.toLowerCase();
  if (ariaLabel && ariaLabel.trim().length > 0) {
    const clean = ariaLabel.trim().slice(0, 32).replace(/"/g, '\\"');
    const candidate = `${tag}[aria-label="${clean}"]`;
    try {
      if (el.ownerDocument?.querySelectorAll(candidate).length === 1) {
        return candidate;
      }
    } catch {
      // fall through
    }
  }

  const parts: string[] = [];
  let cur: Element | null = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && depth < 4) {
    const curTag = cur.tagName.toLowerCase();
    if (curTag === 'html' || curTag === 'body') break;
    if (cur.id) {
      parts.unshift(`#${escapeCssIdent(cur.id)}`);
      break;
    }
    const curTestId = cur.getAttribute('data-testid');
    if (curTestId) {
      parts.unshift(`[data-testid="${curTestId.replace(/"/g, '\\"')}"]`);
      break;
    }

    let segment = curTag;
    const classes = Array.from(cur.classList)
      .filter(c => c.length > 0 && c.length <= 24 && !/^(css-|sc-|__)/.test(c))
      .slice(0, 2);
    if (classes.length > 0) {
      segment += classes.map(c => `.${escapeCssIdent(c)}`).join('');
    } else if (cur.parentElement) {
      const siblings = Array.from(cur.parentElement.children).filter(
        sib => sib.tagName === cur!.tagName,
      );
      if (siblings.length > 1) {
        const idx = siblings.indexOf(cur) + 1;
        segment += `:nth-of-type(${idx})`;
      }
    }
    parts.unshift(segment);
    cur = cur.parentElement;
    depth++;
  }
  return parts.join(' > ') || tag;
}

export function buildSemanticTarget(el: Element): SemanticTarget {
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('role') || undefined;
  const rect = el.getBoundingClientRect();
  const isSensitiveInput =
    tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable;
  const isDocumentRoot = tag === 'html' || tag === 'body';

  let label: string | undefined;
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) {
    label = redactSensitiveText(ariaLabel, 40);
  } else if (isSensitiveInput) {
    const placeholder = el.getAttribute('placeholder') || el.getAttribute('name');
    label = placeholder ? redactSensitiveText(placeholder, 40) : undefined;
  } else if (!isDocumentRoot) {
    const text = (el.textContent || '').trim();
    if (text.length > 0) {
      label = redactSensitiveText(text, 40);
    }
  }

  return {
    selector: buildSelector(el),
    ...(role ? { role } : {}),
    tag,
    ...(label ? { label } : {}),
    rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
  };
}

export const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="tab"], [tabindex]:not([tabindex="-1"])';

export function findNearestInteractiveSelectors(
  doc: Document,
  query: string,
  limit = 3,
): string[] {
  const nodes = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter(
    el => !isAxtapeInternalElement(el),
  );
  const needle = query.toLowerCase().replace(/[#.\[\]"'=]/g, ' ').trim();
  const tokens = needle.split(/\s+/).filter(Boolean);

  const scored = nodes.map(el => {
    const target = buildSemanticTarget(el);
    const haystack = `${target.selector} ${target.label ?? ''} ${target.tag}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score += 2;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) score += 1;
    return { selector: target.selector, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of scored) {
    if (seen.has(item.selector)) continue;
    seen.add(item.selector);
    out.push(item.selector);
    if (out.length >= limit) break;
  }
  return out;
}
