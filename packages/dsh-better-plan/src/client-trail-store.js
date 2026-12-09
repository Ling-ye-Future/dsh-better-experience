import { postHostJson, readClientService, resolveHostApiUrl } from '@local/dsh-better-shared/client';
import { parsePlanAddress } from './plan-data.js';

export const WALKTHROUGH_TAB_ID = 'better-plan:walkthrough';
const MAX_SESSION_STATES = 64;

const EMPTY_SESSION_STATE = Object.freeze({
  planCycles: Object.freeze([]),
  walkthroughs: Object.freeze([]),
  config: Object.freeze({
    enableWalkthrough: true,
    autoOpenWalkthrough: true,
    reusePlanView: true,
  }),
  revision: 0,
});

/** Resolve the saved plan version, not the currently active plan. */
export function resolveWalkthroughPlan(cycles, ref) {
  if (!ref?.cycleId || !Number.isSafeInteger(ref.rev) || !Array.isArray(cycles)) return null;
  const cycle = cycles.find(item => item?.cycleId === ref.cycleId);
  if (!Array.isArray(cycle?.revisions)) return null;
  return cycle.revisions.find(item => item?.rev === ref.rev && (!ref.callId || item.callId === ref.callId)
    && typeof item.markdown === 'string' && item.markdown.trim()) ?? null;
}

const TRAIL_STORE_KEY = '__DSH_BETTER_PLAN_TRAIL_STORE__';

function resolveTrailSharedState() {
  const host = typeof window !== 'undefined' ? window : globalThis;
  if (!host[TRAIL_STORE_KEY]) {
    host[TRAIL_STORE_KEY] = {
      sessionStates: new Map(),
      listeners: new Set(),
      globalReusePlanView: true,
    };
  }
  return host[TRAIL_STORE_KEY];
}

function setBoundedSessionState(sessionId, next) {
  const { sessionStates } = resolveTrailSharedState();
  if (sessionStates.has(sessionId)) sessionStates.delete(sessionId);
  sessionStates.set(sessionId, next);
  while (sessionStates.size > MAX_SESSION_STATES) {
    const oldest = sessionStates.keys().next().value;
    if (oldest === undefined) break;
    sessionStates.delete(oldest);
  }
}

export function getSessionTrailStateCount() {
  return resolveTrailSharedState().sessionStates.size;
}

function notifyListeners() {
  const { listeners } = resolveTrailSharedState();
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function getReusePlanViewEnabled() {
  return resolveTrailSharedState().globalReusePlanView;
}

export function getSessionTrailState(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return EMPTY_SESSION_STATE;
  return resolveTrailSharedState().sessionStates.get(sessionId) ?? EMPTY_SESSION_STATE;
}

export function subscribeSessionTrail(listener) {
  const { listeners } = resolveTrailSharedState();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function updateSessionTrailState(sessionId, patch = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return EMPTY_SESSION_STATE;
  const shared = resolveTrailSharedState();
  const prev = shared.sessionStates.get(sessionId) ?? EMPTY_SESSION_STATE;
  const nextConfig = patch.config
    ? { ...prev.config, ...patch.config }
    : prev.config;
  if (typeof nextConfig.reusePlanView === 'boolean') {
    shared.globalReusePlanView = nextConfig.reusePlanView;
  }
  const next = {
    planCycles: Array.isArray(patch.planCycles) ? patch.planCycles : prev.planCycles,
    walkthroughs: Array.isArray(patch.walkthroughs) ? patch.walkthroughs : prev.walkthroughs,
    config: nextConfig,
    revision: prev.revision + 1,
  };
  setBoundedSessionState(sessionId, next);
  notifyListeners();
  return next;
}

export function resetTrailStore() {
  const shared = resolveTrailSharedState();
  shared.sessionStates.clear();
  shared.globalReusePlanView = true;
  notifyListeners();
}

function openWalkthroughSidebarTab(betterSidebar, sessionId) {
  if (!sessionId || typeof betterSidebar?.openTab !== 'function') return false;
  if (betterSidebar.isTabEnabled?.(WALKTHROUGH_TAB_ID) === false) return false;
  try {
    betterSidebar.openTab({ type: WALKTHROUGH_TAB_ID, reveal: true }, { sessionId });
    return true;
  } catch {
    return false;
  }
}

function buildWalkthroughCreatedList(sessionId, payload) {
  if (Array.isArray(payload.walkthroughs)) return payload.walkthroughs;
  const prev = getSessionTrailState(sessionId);
  if (!payload.entry) return prev.walkthroughs;
  return [payload.entry, ...prev.walkthroughs.filter(it => it.id !== payload.entry.id)];
}

function handleWalkthroughCreated(sessionId, payload, betterSidebar) {
  const updated = updateSessionTrailState(sessionId, {
    walkthroughs: buildWalkthroughCreatedList(sessionId, payload),
    ...(payload.config ? { config: payload.config } : {}),
  });
  if (updated.config.enableWalkthrough !== false && updated.config.autoOpenWalkthrough !== false) {
    openWalkthroughSidebarTab(betterSidebar, sessionId);
  }
}

export function handleTrailStreamMessage(payload, betterSidebar) {
  if (!payload || typeof payload !== 'object') return;
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
  if (!sessionId) return;

  if (payload.type === 'plan/revision') {
    updateSessionTrailState(sessionId, {
      ...(Array.isArray(payload.planCycles) ? { planCycles: payload.planCycles } : {}),
      ...(payload.config ? { config: payload.config } : {}),
    });
    return;
  }

  if (payload.type === 'walkthrough/created') {
    handleWalkthroughCreated(sessionId, payload, betterSidebar);
    return;
  }

  if (payload.type === 'walkthrough/open') {
    updateSessionTrailState(sessionId, {
      ...(Array.isArray(payload.walkthroughs) ? { walkthroughs: payload.walkthroughs } : {}),
      ...(payload.config ? { config: payload.config } : {}),
    });
    openWalkthroughSidebarTab(betterSidebar, sessionId);
  }
}

function readActiveTrailSessionId(scope) {
  const sidebarRight = readClientService(scope, 'sidebarRight');
  const mounted = typeof sidebarRight?.mounted?.getSnapshot === 'function'
    ? sidebarRight.mounted.getSnapshot()
    : undefined;
  if (typeof mounted === 'string' && mounted.trim()) return mounted.trim();
  const uiSession = readClientService(scope, 'uiSession');
  const current = typeof uiSession?.currentSessionId?.getSnapshot === 'function'
    ? uiSession.currentSessionId.getSnapshot()
    : undefined;
  return typeof current === 'string' && current.trim() ? current.trim() : '';
}

function buildTrailStreamUrl(scope, sessionId) {
  const base = resolveHostApiUrl(scope, 'better-plan/api/stream');
  if (!sessionId) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}sessionId=${encodeURIComponent(sessionId)}`;
}

async function resyncTrailSessionState(scope, sessionId) {
  if (!sessionId || typeof fetch !== 'function') return;
  try {
    const payload = await postHostJson(scope, 'better-plan/api/state', { sessionId });
    if (!payload?.ok) return;
    updateSessionTrailState(sessionId, {
      ...(Array.isArray(payload.planCycles) ? { planCycles: payload.planCycles } : {}),
      ...(Array.isArray(payload.walkthroughs) ? { walkthroughs: payload.walkthroughs } : {}),
      ...(payload.config ? { config: payload.config } : {}),
    });
  } catch {
    // Ignore transient resync failure; next event or manual refresh will catch up.
  }
}

function subscribeActiveSessionChange(scope, onChange) {
  const cleanups = [];
  const sidebarRight = readClientService(scope, 'sidebarRight');
  if (typeof sidebarRight?.mounted?.subscribe === 'function') {
    const unsub = sidebarRight.mounted.subscribe(onChange);
    if (typeof unsub === 'function') cleanups.push(unsub);
  }
  const uiSession = readClientService(scope, 'uiSession');
  if (typeof uiSession?.currentSessionId?.subscribe === 'function') {
    const unsub = uiSession.currentSessionId.subscribe(onChange);
    if (typeof unsub === 'function') cleanups.push(unsub);
  }
  return () => {
    for (const off of cleanups.splice(0)) off();
  };
}

export function startTrailLiveBridge(scope, betterSidebar) {
  if (typeof EventSource !== 'function') {
    return () => { /* EventSource unavailable in non-browser environment. */ };
  }
  let es = null;
  let activeSessionId = readActiveTrailSessionId(scope);
  let needsResync = false;
  let disposed = false;

  const triggerResyncIfNeeded = () => {
    if (!needsResync || disposed) return;
    needsResync = false;
    if (activeSessionId) void resyncTrailSessionState(scope, activeSessionId);
  };

  const onOpen = () => { triggerResyncIfNeeded(); };
  const onError = () => { needsResync = true; };
  const onMessage = (event) => {
    if (!event || typeof event.data !== 'string' || !event.data.trim()) return;
    try {
      const parsed = JSON.parse(event.data);
      if (parsed?.type === 'connected') {
        triggerResyncIfNeeded();
        return;
      }
      handleTrailStreamMessage(parsed, betterSidebar);
    } catch {
      // Ignore malformed SSE frames.
    }
  };

  const closeCurrent = () => {
    if (!es) return;
    es.removeEventListener?.('open', onOpen);
    es.removeEventListener?.('error', onError);
    es.removeEventListener?.('message', onMessage);
    es.close?.();
    es = null;
  };

  const connect = (sessionId) => {
    closeCurrent();
    activeSessionId = sessionId;
    needsResync = false;
    try {
      es = new EventSource(buildTrailStreamUrl(scope, sessionId), { withCredentials: true });
    } catch {
      es = null;
      return;
    }
    es.addEventListener?.('open', onOpen);
    es.addEventListener?.('error', onError);
    es.addEventListener?.('message', onMessage);
  };

  let idleHandle = null;
  const cancelInitialConnect = () => {
    if (idleHandle === null) return;
    if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleHandle);
    }
    idleHandle = null;
  };

  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    idleHandle = window.requestIdleCallback(() => {
      idleHandle = null;
      if (!disposed) connect(activeSessionId);
    }, { timeout: 600 });
  } else {
    connect(activeSessionId);
  }

  const unsubscribeSession = subscribeActiveSessionChange(scope, () => {
    if (disposed) return;
    const nextSessionId = readActiveTrailSessionId(scope);
    if (nextSessionId === activeSessionId) return;
    cancelInitialConnect();
    connect(nextSessionId);
    if (nextSessionId) void resyncTrailSessionState(scope, nextSessionId);
  });

  return () => {
    disposed = true;
    cancelInitialConnect();
    unsubscribeSession();
    closeCurrent();
  };
}

export function resolvePlanTabLane(contentId) {
  const parsed = parsePlanAddress(contentId);
  if (parsed?.childSessionId) return `subagent:${parsed.childSessionId}`;
  return 'main';
}

function closeNativeTab(sidebarRight, sessionId, tabId) {
  try {
    const mounted = typeof sidebarRight?.mounted?.getSnapshot === 'function'
      ? sidebarRight.mounted.getSnapshot()
      : undefined;
    if (mounted === undefined || mounted === sessionId) {
      sidebarRight?.close?.(tabId);
      return;
    }
    if (typeof sidebarRight?.closeIn === 'function') {
      sidebarRight.closeIn(sessionId, tabId);
    } else {
      sidebarRight?.close?.(tabId);
    }
  } catch {
    // Best-effort close; never interrupt sidebar rendering.
  }
}

export function installPlanTabDeduplicator(scope) {
  const sidebarRight = readClientService(scope, 'sidebarRight');
  const openTabs = sidebarRight?.openTabs;
  if (!sidebarRight || typeof openTabs?.getSnapshot !== 'function' || typeof openTabs?.subscribe !== 'function') {
    return () => { /* sidebarRight.openTabs unavailable. */ };
  }

  let seenKeys = new Set();
  const closingKeys = new Set();

  const readPlanRows = () => {
    const snapshot = openTabs.getSnapshot();
    if (!Array.isArray(snapshot)) return [];
    return snapshot.filter(row => row && row.kind === 'plan' && typeof row.sessionId === 'string' && typeof row.tabId === 'string');
  };

  const tabKey = row => `${row.sessionId}::${row.tabId}`;

  // Seed existing tabs so only subsequent duplicates are evicted cleanly.
  for (const row of readPlanRows()) seenKeys.add(tabKey(row));

  const reconcile = () => {
    const planRows = readPlanRows();
    const currentKeys = new Set(planRows.map(tabKey));
    for (const key of [...closingKeys]) {
      if (!currentKeys.has(key)) closingKeys.delete(key);
    }
    if (!getReusePlanViewEnabled()) {
      seenKeys = currentKeys;
      return;
    }

    const groups = new Map();
    for (const row of planRows) {
      const groupKey = `${row.sessionId}::${resolvePlanTabLane(row.contentId)}`;
      let list = groups.get(groupKey);
      if (!list) {
        list = [];
        groups.set(groupKey, list);
      }
      list.push(row);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // Keep the newly opened tab; if all were already seen, keep the last tab in order.
      let keeper = null;
      for (let i = group.length - 1; i >= 0; i -= 1) {
        if (!seenKeys.has(tabKey(group[i]))) {
          keeper = group[i];
          break;
        }
      }
      if (!keeper) keeper = group[group.length - 1];
      for (const row of group) {
        if (row === keeper) continue;
        const key = tabKey(row);
        if (closingKeys.has(key)) continue;
        closingKeys.add(key);
        queueMicrotask(() => {
          closeNativeTab(sidebarRight, row.sessionId, row.tabId);
        });
      }
    }

    seenKeys = currentKeys;
  };

  const unsubscribe = openTabs.subscribe(reconcile);
  return () => {
    unsubscribe?.();
    closingKeys.clear();
  };
}
