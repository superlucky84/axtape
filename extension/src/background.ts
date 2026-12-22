import {
  DEFAULT_BRIDGE_PORT,
  buildAutoAttachScripts,
  buildLoopbackBridgeUrls,
  computeReconnectDelayMs,
  deriveContentScriptIds,
  normalizeAttachableOrigin,
  reconcileAutoAttachOrigins,
  toChromeMatchPattern,
  validateLoopbackBridgePort,
} from './auto-attach.js';

const STORAGE_BRIDGE_PORT_KEY = 'axtapeBridgePort';
const STORAGE_AUTO_ORIGINS_KEY = 'axtapeAutoAttachOrigins';
const STORAGE_PENDING_AUTO_ATTACH_KEY = 'axtapePendingAutoAttach';
const PENDING_AUTO_ATTACH_TTL_MS = 2 * 60 * 1000;

interface PendingAutoAttachRecord {
  origin: string;
  pattern: string;
  tabId?: number;
  createdAt: number;
}

interface TabSession {
  tabId: number;
  port: chrome.runtime.Port;
  ws: WebSocket | null;
  connected: boolean;
  detached: boolean;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

interface BridgeHealth {
  ok: boolean;
  service?: string;
  version?: string;
  port: number;
  sessions?: number;
}

const sessions = new Map<number, TabSession>();

async function getStoredBridgePort(): Promise<number> {
  const data = await chrome.storage.local.get(STORAGE_BRIDGE_PORT_KEY);
  try {
    return validateLoopbackBridgePort(data[STORAGE_BRIDGE_PORT_KEY]);
  } catch {
    return DEFAULT_BRIDGE_PORT;
  }
}

async function getStoredAutoOrigins(): Promise<string[]> {
  const data = await chrome.storage.local.get(STORAGE_AUTO_ORIGINS_KEY);
  const raw = data[STORAGE_AUTO_ORIGINS_KEY];
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
}

async function checkBridgeHealth(portNumber?: number): Promise<BridgeHealth> {
  const port = portNumber ?? (await getStoredBridgePort());
  const { healthUrl } = buildLoopbackBridgeUrls(port);
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return { ok: false, port };
    const json = (await res.json()) as {
      ok?: boolean;
      service?: string;
      version?: string;
      sessions?: number;
    };
    if (json.ok === true && json.service === 'axtape-bridge') {
      return {
        ok: true,
        service: json.service,
        version: json.version,
        port,
        sessions: typeof json.sessions === 'number' ? json.sessions : 0,
      };
    }
    return { ok: false, port };
  } catch {
    return { ok: false, port };
  }
}

async function updateTabBadge(tabId: number, state: 'on' | 'offline' | 'clear'): Promise<void> {
  try {
    if (state === 'clear') {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    await chrome.action.setBadgeText({ tabId, text: state === 'on' ? 'ON' : 'OFF' });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: state === 'on' ? '#16a34a' : '#64748b',
    });
  } catch {
    // tab may have closed
  }
}

function sendToPage(session: TabSession, payload: Record<string, unknown>): void {
  if (session.detached) return;
  try {
    session.port.postMessage({ type: 'to_page', payload });
  } catch {
    // port closed
  }
}

function teardownSession(tabId: number, notifyPageDetach: boolean): void {
  const session = sessions.get(tabId);
  if (!session) return;
  session.detached = true;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.ws) {
    try {
      session.ws.close();
    } catch {
      // ignore
    }
    session.ws = null;
  }
  sessions.delete(tabId);
  void updateTabBadge(tabId, 'clear');

  if (notifyPageDetach) {
    let delivered = false;
    try {
      session.port.postMessage({ type: 'detach' });
      delivered = true;
    } catch {
      // ignore
    }
    if (delivered) {
      // Defer force-disconnect so content-relay receives { type: 'detach' } before IPC closes.
      const portRef = session.port;
      setTimeout(() => {
        try {
          portRef.disconnect();
        } catch {
          // already disconnected by content-relay
        }
      }, 250);
      return;
    }
  }
  try {
    session.port.disconnect();
  } catch {
    // ignore
  }
}

async function connectTabWebSocket(session: TabSession): Promise<void> {
  if (session.detached) return;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.ws) {
    try {
      session.ws.close();
    } catch {
      // ignore
    }
    session.ws = null;
  }

  const portNumber = await getStoredBridgePort();
  if (session.detached) return;
  const { wsUrl } = buildLoopbackBridgeUrls(portNumber);

  let ws: WebSocket;
  try {
    ws = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect(session);
    return;
  }
  session.ws = ws;

  ws.addEventListener('open', () => {
    if (session.detached || session.ws !== ws) {
      ws.close();
      return;
    }
    session.connected = true;
    session.reconnectAttempts = 0;
    void updateTabBadge(session.tabId, 'on');
    sendToPage(session, { type: 'bridge_status', connected: true, label: 'axtape' });
  });

  ws.addEventListener('message', event => {
    if (session.detached || session.ws !== ws) return;
    try {
      const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
      sendToPage(session, payload);
    } catch {
      // ignore malformed messages
    }
  });

  ws.addEventListener('close', () => {
    if (session.ws !== ws) return;
    session.ws = null;
    session.connected = false;
    if (session.detached) return;
    void updateTabBadge(session.tabId, 'offline');
    sendToPage(session, { type: 'bridge_status', connected: false, label: 'offline' });
    scheduleReconnect(session);
  });

  ws.addEventListener('error', () => {
    // close event will handle reconnect
  });
}

function scheduleReconnect(session: TabSession): void {
  if (session.detached || session.reconnectTimer) return;
  const delayMs = computeReconnectDelayMs(session.reconnectAttempts);
  session.reconnectAttempts++;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    void connectTabWebSocket(session);
  }, delayMs);
}

async function attachTab(tabId: number): Promise<void> {
  if (sessions.has(tabId)) {
    // Already attached: re-sync bridge status cleanly without duplicate injection.
    const existing = sessions.get(tabId)!;
    if (!existing.connected) {
      void connectTabWebSocket(existing);
    }
    return;
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content-relay.js'],
    world: 'ISOLATED',
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['main-bootstrap.js', 'client-bundle.js'],
    world: 'MAIN',
  });
}

async function enableAutoAttachForOrigin(origin: string, tabId?: number): Promise<{ ok: boolean; origin: string }> {
  const normalized = normalizeAttachableOrigin(origin);
  if (!normalized) {
    throw new Error(`Origin "${origin}" is not an attachable http/https URL.`);
  }
  const matchPattern = toChromeMatchPattern(normalized);
  const hasPermission = await chrome.permissions.contains({ origins: [matchPattern] });
  if (!hasPermission) {
    throw new Error(`Host permission for ${matchPattern} was not granted.`);
  }

  const scripts = buildAutoAttachScripts(normalized);
  const ids = scripts.map(s => s.id);
  try {
    await chrome.scripting.unregisterContentScripts({ ids });
  } catch {
    // ignore if not registered yet
  }
  await chrome.scripting.registerContentScripts(scripts);

  const stored = await getStoredAutoOrigins();
  const next = Array.from(new Set([...stored, normalized]));
  await chrome.storage.local.set({ [STORAGE_AUTO_ORIGINS_KEY]: next });

  if (typeof tabId === 'number' && !sessions.has(tabId)) {
    try {
      await attachTab(tabId);
    } catch {
      // tab might already be navigating; document_start scripts will attach on next load
    }
  }
  return { ok: true, origin: normalized };
}

async function disableAutoAttachForOrigin(origin: string): Promise<{ ok: boolean; origin: string }> {
  const normalized = normalizeAttachableOrigin(origin);
  if (!normalized) {
    return { ok: true, origin };
  }
  const targetPattern = toChromeMatchPattern(normalized);
  const { relayId, mainId } = deriveContentScriptIds(normalized);
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [relayId, mainId] });
  } catch {
    // ignore if already removed
  }

  const stored = await getStoredAutoOrigins();
  const remaining = stored.filter(item => {
    const n = normalizeAttachableOrigin(item);
    return n !== null && toChromeMatchPattern(n) !== targetPattern;
  });
  await chrome.storage.local.set({ [STORAGE_AUTO_ORIGINS_KEY]: remaining });
  return { ok: true, origin: normalized };
}

async function reconcileAllAutoAttach(): Promise<void> {
  const [stored, perms] = await Promise.all([
    getStoredAutoOrigins(),
    chrome.permissions.getAll(),
  ]);
  const grantedPatterns = perms.origins ?? [];
  const { activeOrigins, scriptIdsToRemove } = reconcileAutoAttachOrigins(stored, grantedPatterns);

  if (scriptIdsToRemove.length > 0) {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: scriptIdsToRemove });
    } catch {
      // ignore missing IDs
    }
  }

  if (activeOrigins.length !== stored.length) {
    await chrome.storage.local.set({ [STORAGE_AUTO_ORIGINS_KEY]: activeOrigins });
  }

  // Ensure every active origin has its registered scripts intact
  const existing = await chrome.scripting.getRegisteredContentScripts();
  const existingIds = new Set(existing.map(s => s.id));
  for (const origin of activeOrigins) {
    const scripts = buildAutoAttachScripts(origin);
    const missing = scripts.filter(s => !existingIds.has(s.id));
    if (missing.length > 0) {
      try {
        await chrome.scripting.registerContentScripts(missing);
      } catch {
        // ignore duplicate registration races
      }
    }
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'axtape-tab') return;
  const tabId = port.sender?.tab?.id;
  if (typeof tabId !== 'number') {
    port.disconnect();
    return;
  }

  if (sessions.has(tabId)) {
    teardownSession(tabId, false);
  }

  const session: TabSession = {
    tabId,
    port,
    ws: null,
    connected: false,
    detached: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
  };
  sessions.set(tabId, session);

  port.onMessage.addListener(raw => {
    if (session.detached || !raw || typeof raw !== 'object') return;
    const msg = raw as { type?: string; payload?: Record<string, unknown> };
    if (msg.type === 'keepalive') return;
    if (msg.type === 'from_page' && msg.payload) {
      if (msg.payload.type === 'client_ready') {
        if (session.connected) {
          sendToPage(session, { type: 'bridge_status', connected: true, label: 'axtape' });
        }
        return;
      }
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify(msg.payload));
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (sessions.get(tabId) === session) {
      teardownSession(tabId, false);
    }
  });

  void connectTabWebSocket(session);
});

chrome.tabs.onRemoved.addListener(tabId => {
  teardownSession(tabId, false);
});

async function getPendingAutoAttach(): Promise<PendingAutoAttachRecord[]> {
  const data = await chrome.storage.local.get(STORAGE_PENDING_AUTO_ATTACH_KEY);
  const raw = data[STORAGE_PENDING_AUTO_ATTACH_KEY];
  if (!Array.isArray(raw)) return [];
  const now = Date.now();
  return raw.filter(
    (r): r is PendingAutoAttachRecord =>
      Boolean(r) &&
      typeof r === 'object' &&
      typeof (r as PendingAutoAttachRecord).origin === 'string' &&
      typeof (r as PendingAutoAttachRecord).pattern === 'string' &&
      typeof (r as PendingAutoAttachRecord).createdAt === 'number' &&
      now - (r as PendingAutoAttachRecord).createdAt < PENDING_AUTO_ATTACH_TTL_MS,
  );
}

async function recordPendingAutoAttach(origin: string, tabId?: number): Promise<void> {
  const normalized = normalizeAttachableOrigin(origin);
  if (!normalized) return;
  const pattern = toChromeMatchPattern(normalized);
  const existing = await getPendingAutoAttach();
  const filtered = existing.filter(r => r.pattern !== pattern);
  filtered.push({ origin: normalized, pattern, tabId, createdAt: Date.now() });
  await chrome.storage.local.set({ [STORAGE_PENDING_AUTO_ATTACH_KEY]: filtered });
}

async function consumePendingAutoAttach(grantedOrigins: string[]): Promise<void> {
  if (!grantedOrigins.length) return;
  const grantedSet = new Set(grantedOrigins);
  const pending = await getPendingAutoAttach();
  const remaining: PendingAutoAttachRecord[] = [];
  for (const item of pending) {
    if (grantedSet.has(item.pattern)) {
      try {
        await enableAutoAttachForOrigin(item.origin, item.tabId);
      } catch {
        // permission check or registration failed; drop stale entry
      }
    } else {
      remaining.push(item);
    }
  }
  await chrome.storage.local.set({ [STORAGE_PENDING_AUTO_ATTACH_KEY]: remaining });
}

chrome.permissions.onAdded.addListener(perms => {
  const addedOrigins = perms.origins ?? [];
  if (addedOrigins.length > 0) {
    void consumePendingAutoAttach(addedOrigins);
  }
});

chrome.permissions.onRemoved.addListener(() => {
  void reconcileAllAutoAttach();
});

chrome.runtime.onInstalled.addListener(() => {
  void reconcileAllAutoAttach();
});

chrome.runtime.onStartup.addListener(() => {
  void reconcileAllAutoAttach();
});

function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const extPrefix = chrome.runtime.getURL('');
  return typeof sender.url === 'string' && sender.url.startsWith(extPrefix);
}

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (!isExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: 'Forbidden sender for extension control message.' });
    return false;
  }
  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const handle = async (): Promise<unknown> => {
    switch (msg.type) {
      case 'get_state': {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const tabId = tab?.id;
        const origin = normalizeAttachableOrigin(tab?.url);
        const bridgePort = await getStoredBridgePort();
        const health = await checkBridgeHealth(bridgePort);
        const storedOrigins = await getStoredAutoOrigins();
        const session = typeof tabId === 'number' ? sessions.get(tabId) : undefined;
        let autoAttachEnabled = false;
        if (origin) {
          const pattern = toChromeMatchPattern(origin);
          const hasStored = storedOrigins.some(o => {
            const n = normalizeAttachableOrigin(o);
            return n !== null && toChromeMatchPattern(n) === pattern;
          });
          const hasPerm = await chrome.permissions.contains({ origins: [pattern] });
          autoAttachEnabled = hasStored && hasPerm;
        }
        return {
          ok: true,
          tabId: tabId ?? null,
          origin,
          attached: Boolean(session),
          bridgeConnected: Boolean(session?.connected),
          autoAttachEnabled,
          bridgePort,
          health,
        };
      }
      case 'attach_tab': {
        const tabId = Number(msg.tabId);
        if (!Number.isInteger(tabId)) throw new Error('Missing tabId.');
        await attachTab(tabId);
        return { ok: true };
      }
      case 'detach_tab': {
        const tabId = Number(msg.tabId);
        if (!Number.isInteger(tabId)) throw new Error('Missing tabId.');
        teardownSession(tabId, true);
        return { ok: true };
      }
      case 'prepare_auto_attach': {
        const origin = String(msg.origin ?? '');
        const tabId = typeof msg.tabId === 'number' ? msg.tabId : undefined;
        await recordPendingAutoAttach(origin, tabId);
        return { ok: true };
      }
      case 'enable_auto_attach': {
        const origin = String(msg.origin ?? '');
        const tabId = typeof msg.tabId === 'number' ? msg.tabId : undefined;
        return enableAutoAttachForOrigin(origin, tabId);
      }
      case 'disable_auto_attach': {
        const origin = String(msg.origin ?? '');
        return disableAutoAttachForOrigin(origin);
      }
      case 'set_bridge_port': {
        const port = validateLoopbackBridgePort(msg.port);
        await chrome.storage.local.set({ [STORAGE_BRIDGE_PORT_KEY]: port });
        for (const session of sessions.values()) {
          session.reconnectAttempts = 0;
          void connectTabWebSocket(session);
        }
        const health = await checkBridgeHealth(port);
        return { ok: true, bridgePort: port, health };
      }
      default:
        return { ok: false, error: `Unknown message type: ${String(msg.type)}` };
    }
  };

  void handle()
    .then(res => sendResponse(res))
    .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  return true;
});
