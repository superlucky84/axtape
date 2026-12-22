import type { PinnedTargetContext } from './schema.js';
import { AXTAPE_OVERLAY_TAG, buildSelector, isAxtapeInternalElement } from './selector.js';

export interface AxtapePillOptions {
  onSendToAgent: (note?: string) => Promise<void> | void;
  onPickElement?: (el: Element) => PinnedTargetContext | null;
  onClearPin?: () => void;
  onCopyPin?: (note?: string) => Promise<string | null> | string | null;
}

export interface AxtapePillController {
  setStatus(connected: boolean, label?: string): void;
  setAnomalyCount(count: number): void;
  setPinnedTarget(selector: string | null, traceCount?: number): void;
  flashSent(): void;
  flashCopied(): void;
  destroy(): void;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.setAttribute('data-axtape-internal', 'true');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    document.body?.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.('copy') ?? false;
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function mountAxtapePill(options: AxtapePillOptions): AxtapePillController {
  const existing = document.querySelector(AXTAPE_OVERLAY_TAG);
  if (existing) existing.remove();

  const host = document.createElement(AXTAPE_OVERLAY_TAG);
  host.setAttribute('data-axtape-internal', 'true');
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host {
        position: fixed;
        right: 12px;
        bottom: 12px;
        z-index: 2147483647;
        font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
        font-size: 12px;
        line-height: 1;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.35);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
        backdrop-filter: blur(8px);
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #94a3b8;
        flex-shrink: 0;
      }
      .dot.on {
        background: #22c55e;
      }
      .badge {
        display: none;
        padding: 2px 6px;
        border-radius: 999px;
        background: #ef4444;
        color: #fff;
        font-weight: 700;
        font-size: 11px;
      }
      .badge.visible {
        display: inline-block;
      }
      button {
        border: 0;
        border-radius: 999px;
        padding: 4px 9px;
        background: #38bdf8;
        color: #082f49;
        font-weight: 700;
        font-size: 11px;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover {
        background: #7dd3fc;
      }
      button.secondary {
        background: rgba(51, 65, 85, 0.95);
        color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.35);
      }
      button.secondary:hover {
        background: rgba(71, 85, 105, 0.95);
      }
      button.secondary.active {
        background: #f59e0b;
        color: #0f172a;
        border-color: #fbbf24;
      }
      .pin-chip {
        display: none;
        align-items: center;
        gap: 4px;
        max-width: 140px;
        padding: 3px 7px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.16);
        border: 1px solid rgba(56, 189, 248, 0.45);
        color: #bae6fd;
        font-size: 11px;
      }
      .pin-chip.visible {
        display: inline-flex;
      }
      .pin-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .pin-clear {
        padding: 0 3px;
        background: transparent;
        color: #bae6fd;
        font-size: 12px;
        line-height: 1;
      }
      .pin-clear:hover {
        background: rgba(186, 230, 253, 0.2);
      }
      .copy-btn {
        display: none;
      }
      .copy-btn.visible {
        display: inline-block;
      }
      input.note {
        width: 110px;
        border: 1px solid rgba(148, 163, 184, 0.35);
        border-radius: 999px;
        padding: 3px 8px;
        background: rgba(30, 41, 59, 0.85);
        color: #f8fafc;
        font-size: 11px;
        outline: none;
      }
      input.note::placeholder {
        color: #94a3b8;
      }
    </style>
    <div class="pill" data-axtape-internal="true">
      <span class="dot" id="dot"></span>
      <span id="label">axtape</span>
      <span class="badge" id="badge">0</span>
      <button class="secondary" id="pick" type="button" title="Pick an element to pin (Esc to cancel)">Pick</button>
      <span class="pin-chip" id="pin-chip">
        <span class="pin-label" id="pin-label"></span>
        <button class="pin-clear" id="clear-pin" type="button" title="Clear pinned element">×</button>
      </span>
      <button class="secondary copy-btn" id="copy-pin" type="button" title="Copy compact pin summary to clipboard">Copy Pin</button>
      <input class="note" id="note" type="text" placeholder="note (optional)" data-axtape-internal="true" />
      <button id="send" type="button">Send to Agent</button>
    </div>
  `;

  const dot = shadow.getElementById('dot')!;
  const labelEl = shadow.getElementById('label')!;
  const badge = shadow.getElementById('badge')!;
  const pickBtn = shadow.getElementById('pick') as HTMLButtonElement;
  const pinChip = shadow.getElementById('pin-chip')!;
  const pinLabel = shadow.getElementById('pin-label')!;
  const clearPinBtn = shadow.getElementById('clear-pin') as HTMLButtonElement;
  const copyPinBtn = shadow.getElementById('copy-pin') as HTMLButtonElement;
  const noteInput = shadow.getElementById('note') as HTMLInputElement;
  const sendBtn = shadow.getElementById('send') as HTMLButtonElement;

  let picking = false;
  let highlightBox: HTMLDivElement | null = null;
  let highlightTag: HTMLDivElement | null = null;

  const ensureHighlight = () => {
    if (highlightBox) return;
    highlightBox = document.createElement('div');
    highlightBox.setAttribute('data-axtape-internal', 'true');
    highlightBox.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #38bdf8;background:rgba(56,189,248,0.14);border-radius:3px;box-sizing:border-box;display:none;';
    highlightTag = document.createElement('div');
    highlightTag.setAttribute('data-axtape-internal', 'true');
    highlightTag.style.cssText =
      'position:absolute;left:0;top:-20px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 6px;border-radius:4px;background:#0f172a;color:#38bdf8;font:600 11px/1.2 ui-monospace,SFMono-Regular,monospace;border:1px solid rgba(56,189,248,0.5);';
    highlightBox.appendChild(highlightTag);
    document.documentElement.appendChild(highlightBox);
  };

  const removeHighlight = () => {
    highlightBox?.remove();
    highlightBox = null;
    highlightTag = null;
  };

  const updatePinnedUi = (selector: string | null, traceCount?: number) => {
    if (selector) {
      const suffix = typeof traceCount === 'number' && traceCount > 1 ? ` (${traceCount})` : '';
      pinLabel.textContent = `${selector}${suffix}`;
      pinLabel.title =
        typeof traceCount === 'number' && traceCount > 1
          ? `${selector} — ${traceCount} scroll keyframes recorded`
          : selector;
      pinChip.classList.add('visible');
      copyPinBtn.classList.add('visible');
    } else {
      pinLabel.textContent = '';
      pinLabel.title = '';
      pinChip.classList.remove('visible');
      copyPinBtn.classList.remove('visible');
    }
  };

  const handlePickMove = (event: MouseEvent | PointerEvent) => {
    if (!picking) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl || isAxtapeInternalElement(targetEl)) {
      if (highlightBox) highlightBox.style.display = 'none';
      return;
    }
    ensureHighlight();
    const rect = targetEl.getBoundingClientRect();
    if (!highlightBox || !highlightTag) return;
    highlightBox.style.display = 'block';
    highlightBox.style.left = `${Math.round(rect.left)}px`;
    highlightBox.style.top = `${Math.round(rect.top)}px`;
    highlightBox.style.width = `${Math.max(1, Math.round(rect.width))}px`;
    highlightBox.style.height = `${Math.max(1, Math.round(rect.height))}px`;
    highlightTag.textContent = buildSelector(targetEl);
    highlightTag.style.top = rect.top < 24 ? `${Math.max(0, Math.round(rect.height)) + 4}px` : '-22px';
  };

  const suppressPickPointerEvent = (event: Event) => {
    if (!picking) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl || isAxtapeInternalElement(targetEl)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const exitPickMode = () => {
    if (!picking) return;
    picking = false;
    pickBtn.classList.remove('active');
    pickBtn.textContent = 'Pick';
    window.removeEventListener('pointermove', handlePickMove, true);
    window.removeEventListener('mousemove', handlePickMove, true);
    window.removeEventListener('pointerdown', suppressPickPointerEvent, true);
    window.removeEventListener('mousedown', suppressPickPointerEvent, true);
    window.removeEventListener('pointerup', suppressPickPointerEvent, true);
    window.removeEventListener('mouseup', suppressPickPointerEvent, true);
    window.removeEventListener('click', handlePickClick, true);
    window.removeEventListener('keydown', handlePickKeydown, true);
    removeHighlight();
  };

  const handlePickClick = (event: MouseEvent) => {
    if (!picking) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl || isAxtapeInternalElement(targetEl)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const pinned = options.onPickElement?.(targetEl) ?? null;
    if (pinned) {
      updatePinnedUi(pinned.target.selector);
    }
    exitPickMode();
  };

  const handlePickKeydown = (event: KeyboardEvent) => {
    if (picking && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      exitPickMode();
    }
  };

  const enterPickMode = () => {
    if (picking) {
      exitPickMode();
      return;
    }
    picking = true;
    pickBtn.classList.add('active');
    pickBtn.textContent = 'Picking…';
    window.addEventListener('pointermove', handlePickMove, true);
    window.addEventListener('mousemove', handlePickMove, true);
    window.addEventListener('pointerdown', suppressPickPointerEvent, true);
    window.addEventListener('mousedown', suppressPickPointerEvent, true);
    window.addEventListener('pointerup', suppressPickPointerEvent, true);
    window.addEventListener('mouseup', suppressPickPointerEvent, true);
    window.addEventListener('click', handlePickClick, true);
    window.addEventListener('keydown', handlePickKeydown, true);
  };

  const flashCopied = () => {
    copyPinBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyPinBtn.textContent = 'Copy Pin';
    }, 1200);
  };

  const triggerSend = () => {
    const note = noteInput.value.trim() || undefined;
    noteInput.value = '';
    void options.onSendToAgent(note);
  };

  pickBtn.addEventListener('click', enterPickMode);
  clearPinBtn.addEventListener('click', () => {
    updatePinnedUi(null);
    options.onClearPin?.();
  });
  copyPinBtn.addEventListener('click', async () => {
    const note = noteInput.value.trim() || undefined;
    const summary = await options.onCopyPin?.(note);
    if (summary) {
      const copied = await copyTextToClipboard(summary);
      if (copied) {
        flashCopied();
      }
    }
  });
  sendBtn.addEventListener('click', triggerSend);
  noteInput.addEventListener('keydown', e => {
    if (e.key !== 'Escape') {
      e.stopPropagation();
    }
    if (e.key === 'Enter') triggerSend();
  });

  document.documentElement.appendChild(host);

  return {
    setStatus(connected: boolean, label?: string) {
      dot.classList.toggle('on', connected);
      labelEl.textContent = label ?? (connected ? 'axtape' : 'offline');
    },
    setAnomalyCount(count: number) {
      badge.textContent = String(count);
      badge.classList.toggle('visible', count > 0);
    },
    setPinnedTarget(selector: string | null, traceCount?: number) {
      updatePinnedUi(selector, traceCount);
    },
    flashSent() {
      sendBtn.textContent = 'Sent!';
      setTimeout(() => {
        sendBtn.textContent = 'Send to Agent';
      }, 1200);
    },
    flashCopied,
    destroy() {
      exitPickMode();
      host.remove();
    },
  };
}
