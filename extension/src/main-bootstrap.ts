const CHANNEL_ATTR = 'data-axtape-ch';

function makeRandomChannelId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ax_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

(function bootstrapAxtapeMainWorld() {
  const win = window as Window & {
    __AXTAPE__?: unknown;
    __AXTAPE_CONFIG__?: {
      transport?: 'ws' | 'extension';
      channelId?: string;
      source?: 'dev-extension';
      showPill?: boolean;
    };
  };

  if (win.__AXTAPE__) return;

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

  win.__AXTAPE_CONFIG__ = {
    ...(win.__AXTAPE_CONFIG__ ?? {}),
    transport: 'extension',
    channelId,
    source: 'dev-extension',
    showPill: true,
  };
})();
