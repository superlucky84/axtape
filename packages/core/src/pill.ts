import { BUGTAPE_OVERLAY_TAG } from './selector.js';

export interface BugtapePillOptions {
  onSendToAgent: (note?: string) => Promise<void> | void;
}

export interface BugtapePillController {
  setStatus(connected: boolean, label?: string): void;
  setAnomalyCount(count: number): void;
  flashSent(): void;
  destroy(): void;
}

export function mountBugtapePill(options: BugtapePillOptions): BugtapePillController {
  const existing = document.querySelector(BUGTAPE_OVERLAY_TAG);
  if (existing) existing.remove();

  const host = document.createElement(BUGTAPE_OVERLAY_TAG);
  host.setAttribute('data-bugtape-internal', 'true');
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
        gap: 8px;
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
      }
      button:hover {
        background: #7dd3fc;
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
    <div class="pill" data-bugtape-internal="true">
      <span class="dot" id="dot"></span>
      <span id="label">bugtape</span>
      <span class="badge" id="badge">0</span>
      <input class="note" id="note" type="text" placeholder="note (optional)" data-bugtape-internal="true" />
      <button id="send" type="button">Send to Agent</button>
    </div>
  `;

  const dot = shadow.getElementById('dot')!;
  const labelEl = shadow.getElementById('label')!;
  const badge = shadow.getElementById('badge')!;
  const noteInput = shadow.getElementById('note') as HTMLInputElement;
  const sendBtn = shadow.getElementById('send') as HTMLButtonElement;

  const triggerSend = () => {
    const note = noteInput.value.trim() || undefined;
    noteInput.value = '';
    void options.onSendToAgent(note);
  };

  sendBtn.addEventListener('click', triggerSend);
  noteInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') triggerSend();
  });

  document.documentElement.appendChild(host);

  return {
    setStatus(connected: boolean, label?: string) {
      dot.classList.toggle('on', connected);
      labelEl.textContent = label ?? (connected ? 'bugtape' : 'offline');
    },
    setAnomalyCount(count: number) {
      badge.textContent = String(count);
      badge.classList.toggle('visible', count > 0);
    },
    flashSent() {
      sendBtn.textContent = 'Sent!';
      setTimeout(() => {
        sendBtn.textContent = 'Send to Agent';
      }, 1200);
    },
    destroy() {
      host.remove();
    },
  };
}
