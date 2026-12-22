import { toChromeMatchPattern, validateLoopbackBridgePort } from './auto-attach.js';

interface PopupState {
  ok: boolean;
  tabId: number | null;
  origin: string | null;
  attached: boolean;
  bridgeConnected: boolean;
  autoAttachEnabled: boolean;
  bridgePort: number;
  health: {
    ok: boolean;
    port: number;
    sessions?: number;
  };
  error?: string;
}

const bridgeDot = document.getElementById('bridge-dot')!;
const bridgeStatus = document.getElementById('bridge-status')!;
const tabOriginEl = document.getElementById('tab-origin')!;
const attachBtn = document.getElementById('attach-btn') as HTMLButtonElement;
const autoAttachCheckbox = document.getElementById('auto-attach') as HTMLInputElement;
const autoAttachSub = document.getElementById('auto-attach-origin')!;
const bridgePortInput = document.getElementById('bridge-port') as HTMLInputElement;
const savePortBtn = document.getElementById('save-port') as HTMLButtonElement;
const errorBox = document.getElementById('error-box')!;

let currentState: PopupState | null = null;

function showError(message: string | null): void {
  if (!message) {
    errorBox.hidden = true;
    errorBox.textContent = '';
    return;
  }
  errorBox.hidden = false;
  errorBox.textContent = message;
}

function renderState(state: PopupState): void {
  currentState = state;
  const bridgeOnline = Boolean(state.health?.ok);
  bridgeDot.classList.toggle('on', bridgeOnline);
  bridgeStatus.classList.toggle('on', bridgeOnline);
  bridgeStatus.textContent = bridgeOnline
    ? `Bridge :${state.bridgePort} (${state.health.sessions ?? 0} tabs)`
    : `Bridge :${state.bridgePort} offline`;

  bridgePortInput.value = String(state.bridgePort);

  if (!state.origin || state.tabId === null) {
    tabOriginEl.textContent = 'Unsupported page (requires http:// or https://)';
    attachBtn.disabled = true;
    attachBtn.textContent = 'Attach this tab';
    attachBtn.classList.remove('danger');
    autoAttachCheckbox.disabled = true;
    autoAttachCheckbox.checked = false;
    autoAttachSub.textContent = 'Not available on browser internal pages';
    return;
  }

  tabOriginEl.textContent = state.origin;
  attachBtn.disabled = false;
  if (state.attached) {
    attachBtn.textContent = state.bridgeConnected ? 'Detach this tab' : 'Detach (connecting…)';
    attachBtn.classList.add('danger');
  } else {
    attachBtn.textContent = 'Attach this tab';
    attachBtn.classList.remove('danger');
  }

  autoAttachCheckbox.disabled = false;
  autoAttachCheckbox.checked = state.autoAttachEnabled;
  autoAttachSub.textContent = `Inject at document_start on ${toChromeMatchPattern(state.origin)}`;
}

async function refreshState(): Promise<void> {
  try {
    const res = await chrome.runtime.sendMessage<PopupState>({ type: 'get_state' });
    if (!res?.ok) {
      showError(res?.error ?? 'Failed to query extension background.');
      return;
    }
    showError(null);
    renderState(res);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

attachBtn.addEventListener('click', async () => {
  if (!currentState || currentState.tabId === null) return;
  showError(null);
  attachBtn.disabled = true;
  try {
    const type = currentState.attached ? 'detach_tab' : 'attach_tab';
    const res = await chrome.runtime.sendMessage<{ ok: boolean; error?: string }>({
      type,
      tabId: currentState.tabId,
    });
    if (!res?.ok) {
      showError(res?.error ?? `Failed to ${type}.`);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
  await refreshState();
});

// DC-11: Request host permission synchronously from the user click/change handler.
autoAttachCheckbox.addEventListener('change', () => {
  if (!currentState?.origin) return;
  const origin = currentState.origin;
  const tabId = currentState.tabId;
  const wantEnable = autoAttachCheckbox.checked;
  showError(null);

  if (wantEnable) {
    const pattern = toChromeMatchPattern(origin);
    // Request host permission synchronously first to preserve Chrome user-gesture requirement,
    // and immediately record pending auto-attach in background in case Chrome closes the popup on prompt.
    const requestPromise = chrome.permissions.request({ origins: [pattern] });
    void chrome.runtime.sendMessage({
      type: 'prepare_auto_attach',
      origin,
      tabId,
    });
    void requestPromise
      .then(async granted => {
        if (!granted) {
          autoAttachCheckbox.checked = false;
          showError(`Host permission for ${pattern} was denied.`);
          return;
        }
        const res = await chrome.runtime.sendMessage<{ ok: boolean; error?: string }>({
          type: 'enable_auto_attach',
          origin,
          tabId,
        });
        if (!res?.ok) {
          autoAttachCheckbox.checked = false;
          showError(res?.error ?? 'Failed to enable auto-attach.');
        }
        await refreshState();
      })
      .catch(err => {
        autoAttachCheckbox.checked = false;
        showError(err instanceof Error ? err.message : String(err));
      });
  } else {
    void chrome.runtime
      .sendMessage<{ ok: boolean; error?: string }>({
        type: 'disable_auto_attach',
        origin,
      })
      .then(async res => {
        if (!res?.ok) {
          showError(res?.error ?? 'Failed to disable auto-attach.');
        }
        await refreshState();
      })
      .catch(err => {
        showError(err instanceof Error ? err.message : String(err));
      });
  }
});

savePortBtn.addEventListener('click', async () => {
  showError(null);
  try {
    const port = validateLoopbackBridgePort(bridgePortInput.value);
    const res = await chrome.runtime.sendMessage<{ ok: boolean; error?: string }>({
      type: 'set_bridge_port',
      port,
    });
    if (!res?.ok) {
      showError(res?.error ?? 'Failed to update bridge port.');
    }
    await refreshState();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

void refreshState();
