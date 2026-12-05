import { readClientService, resolveHostApiUrl } from '@local/dsh-better-shared/client';
import { parsePlanAddress } from './plan-data.js';

export const WALKTHROUGH_TAB_ID = 'better-plan:walkthrough';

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

const sessionStates = new Map();
const listeners = new Set();
let globalReusePlanView = true;

function notifyListeners() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function getReusePlanViewEnabled() {
  return globalReusePlanView;
}

export function getSessionTrailState(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return EMPTY_SESSION_STATE;
  return sessionStates.get(sessionId) ?? EMPTY_SESSION_STATE;
}

export function subscribeSessionTrail(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function updateSessionTrailState(sessionId, patch = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return EMPTY_SESSION_STATE;
  const prev = sessionStates.get(sessionId) ?? EMPTY_SESSION_STATE;
  const nextConfig = patch.config
    ? { ...prev.config, ...patch.config }
    : prev.config;
  if (typeof nextConfig.reusePlanView === 'boolean') {
    globalReusePlanView = nextConfig.reusePlanView;
  }
  const next = {
    planCycles: Array.isArray(patch.planCycles) ? patch.planCycles : prev.planCycles,
    walkthroughs: Array.isArray(patch.walkthroughs) ? patch.walkthroughs : prev.walkthroughs,
    config: nextConfig,
    revision: prev.revision + 1,
  };
  sessionStates.set(sessionId, next);
  notifyListeners();
  return next;
}

export function resetTrailStore() {
  sessionStates.clear();
  globalReusePlanView = true;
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
    const prev = getSessionTrailState(sessionId);
    const nextList = Array.isArray(payload.walkthroughs)
      ? payload.walkthroughs
      : (payload.entry ? [payload.entry, ...prev.walkthroughs.filter(it => it.id !== payload.entry.id)] : prev.walkthroughs);
    const updated = updateSessionTrailState(sessionId, {
      walkthroughs: nextList,
      ...(payload.config ? { config: payload.config } : {}),
    });
    if (updated.config.enableWalkthrough !== false && updated.config.autoOpenWalkthrough !== false) {
      openWalkthroughSidebarTab(betterSidebar, sessionId);
    }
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

export function startTrailLiveBridge(scope, betterSidebar) {
  if (typeof EventSource !== 'function') {
    return () => { /* EventSource unavailable in non-browser environment. */ };
  }
  const url = resolveHostApiUrl(scope, 'better-plan/api/stream');
  let es = null;
  try {
    es = new EventSource(url, { withCredentials: true });
  } catch {
    return () => { /* EventSource failed to initialize. */ };
  }
  const onMessage = (event) => {
    if (!event || typeof event.data !== 'string' || !event.data.trim()) return;
    try {
      handleTrailStreamMessage(JSON.parse(event.data), betterSidebar);
    } catch {
      // Ignore malformed SSE frames.
    }
  };
  es.addEventListener?.('message', onMessage);
  return () => {
    es?.removeEventListener?.('message', onMessage);
    es?.close?.();
    es = null;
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
