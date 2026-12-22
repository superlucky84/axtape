import { createRelayEnvelope, isValidRelayMessage } from '../../src/core/relay.js';

const CHANNEL_ATTR = 'data-axtape-ch';
const KEEPALIVE_INTERVAL_MS = 20_000;

function makeRandomChannelId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ax_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

function getPostMessageTargetOrigin(): string {
  try {
    const origin = window.location?.origin;
    return origin && origin !== 'null' ? origin : '*';
  } catch {
    return '*';
  }
}

(function initAxtapeContentRelay() {
  const g = globalThis as Record<string, unknown>;
  if (g.__AXTAPE_RELAY_ACTIVE__) return;
  g.__AXTAPE_RELAY_ACTIVE__ = true;

  const docEl = document.documentElement;
  let channelId = docEl?.getAttribute(CHANNEL_ATTR) || '';
  if (channelId) {
    docEl?.removeAttribute(CHANNEL_ATTR);
  } else {
    channelId = makeRandomChannelId();
    docEl?.setAttribute(CHANNEL_ATTR, channelId);
    setTimeout(() => {
      if (docEl?.getAttribute(CHANNEL_ATTR) === channelId) {
        docEl.removeAttribute(CHANNEL_ATTR);
      }
    }, 3000);
  }

  let tornDown = false;
  let port: chrome.runtime.Port | null = null;
  try {
    port = chrome.runtime.connect({ name: 'axtape-tab' });
  } catch {
    g.__AXTAPE_RELAY_ACTIVE__ = false;
    return;
  }

  const postToMain = (payload: Record<string, unknown>) => {
    window.postMessage(
      createRelayEnvelope(channelId, 'relay-to-main', payload),
      getPostMessageTargetOrigin(),
    );
  };

  const cleanup = (notifyDetach: boolean) => {
    if (tornDown) return;
    tornDown = true;
    clearInterval(keepaliveTimer);
    window.removeEventListener('message', onWindowMessage);
    if (docEl?.getAttribute(CHANNEL_ATTR) === channelId) {
      docEl.removeAttribute(CHANNEL_ATTR);
    }
    if (notifyDetach) {
      postToMain({ type: 'detach' });
    } else {
      postToMain({ type: 'bridge_status', connected: false, label: 'offline' });
    }
    try {
      port?.disconnect();
    } catch {
      // ignore already disconnected port
    }
    port = null;
    g.__AXTAPE_RELAY_ACTIVE__ = false;
  };

  const onWindowMessage = (event: MessageEvent) => {
    if (tornDown) return;
    if (!isValidRelayMessage(event, window, channelId, 'main-to-relay')) {
      return;
    }
    if (docEl?.getAttribute(CHANNEL_ATTR) === channelId) {
      docEl.removeAttribute(CHANNEL_ATTR);
    }
    try {
      port?.postMessage({ type: 'from_page', payload: event.data.payload });
    } catch {
      cleanup(false);
    }
  };

  window.addEventListener('message', onWindowMessage);

  const keepaliveTimer = setInterval(() => {
    if (tornDown) return;
    try {
      port?.postMessage({ type: 'keepalive' });
    } catch {
      cleanup(false);
    }
  }, KEEPALIVE_INTERVAL_MS);

  port.onMessage.addListener(raw => {
    if (tornDown || !raw || typeof raw !== 'object') return;
    const msg = raw as { type?: string; payload?: Record<string, unknown> };
    if (msg.type === 'detach') {
      cleanup(true);
      return;
    }
    if (msg.type === 'to_page' && msg.payload && typeof msg.payload === 'object') {
      postToMain(msg.payload);
    }
  });

  port.onDisconnect.addListener(() => {
    // Tear down MAIN world cleanly so <axtape-pill> is never left orphaned and re-attach works cleanly.
    cleanup(true);
  });
})();
