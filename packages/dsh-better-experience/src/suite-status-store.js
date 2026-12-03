import {
  isDocumentVisible,
  resolveHostApiUrl,
  setComposerHubActive,
  shallowEqual,
  subscribeDocumentVisibility,
} from '@local/dsh-better-shared/client';

const INITIAL_SUITE_SNAPSHOT = {
  loaded: false,
  loading: false,
  error: '',
  config: {
    showSettingsOverview: true,
    showComposerHub: true,
  },
  modules: null,
};

const FOCUS_REFRESH_COOLDOWN_MS = 500;

let suiteSnapshot = INITIAL_SUITE_SNAPSHOT;
let suiteInflight = null;
let lastSuiteRefreshAt = 0;
let pluginMounted = false;
const suiteListeners = new Set();

function sameSuiteModules(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (!x || !y) return false;
    if (
      x.entryId !== y.entryId
      || x.packageName !== y.packageName
      || x.version !== y.version
      || x.state !== y.state
      || x.activeEntryId !== y.activeEntryId
      || x.category !== y.category
    ) {
      return false;
    }
  }
  return true;
}

function isSuiteSnapshotEqual(prev, next) {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.loaded === next.loaded
    && prev.loading === next.loading
    && prev.error === next.error
    && shallowEqual(prev.config, next.config)
    && sameSuiteModules(prev.modules, next.modules)
  );
}

function emitSuiteSnapshot(next) {
  if (isSuiteSnapshotEqual(suiteSnapshot, next)) return;
  suiteSnapshot = next;
  for (const listener of suiteListeners) listener();
}

export function subscribeSuiteStore(listener) {
  suiteListeners.add(listener);
  return () => suiteListeners.delete(listener);
}

export function getSuiteSnapshot() {
  return suiteSnapshot;
}

export function resetSuiteStatusStore() {
  suiteInflight = null;
  lastSuiteRefreshAt = 0;
  suiteSnapshot = INITIAL_SUITE_SNAPSHOT;
  for (const listener of suiteListeners) listener();
}

export async function refreshSuiteStatus(ctx = null, options = {}) {
  if (typeof fetch !== 'function') return null;
  if (suiteInflight) return suiteInflight;

  const { background = false, force = false } = options || {};
  if (background && !force && lastSuiteRefreshAt > 0 && (Date.now() - lastSuiteRefreshAt) < FOCUS_REFRESH_COOLDOWN_MS) {
    return suiteSnapshot;
  }

  // Avoid emitting a transient loading:true snapshot during silent background focus refreshes
  // when status is already loaded.
  if (!background || !suiteSnapshot.loaded) {
    emitSuiteSnapshot({
      ...suiteSnapshot,
      loading: true,
      error: '',
    });
  }

  suiteInflight = (async () => {
    try {
      const res = await fetch(resolveHostApiUrl(ctx, 'better-experience/api/status'), {
        credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      const showSettingsOverview = data?.config?.showSettingsOverview !== false;
      const showComposerHub = data?.config?.showComposerHub !== false;
      if (pluginMounted) {
        setComposerHubActive(showComposerHub);
      }
      const next = {
        loaded: true,
        loading: false,
        error: '',
        config: {
          showSettingsOverview,
          showComposerHub,
        },
        modules: Array.isArray(data?.modules) ? data.modules : suiteSnapshot.modules,
      };
      lastSuiteRefreshAt = Date.now();
      emitSuiteSnapshot(next);
      return suiteSnapshot;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      emitSuiteSnapshot({
        ...suiteSnapshot,
        loading: false,
        error: errMsg || 'Request failed',
      });
      return null;
    } finally {
      suiteInflight = null;
    }
  })();

  return suiteInflight;
}

export function mountSuiteStatusStore(ctx) {
  pluginMounted = true;
  setComposerHubActive(suiteSnapshot.config.showComposerHub);
  void refreshSuiteStatus(ctx);

  const onFocus = () => {
    if (pluginMounted && isDocumentVisible()) {
      void refreshSuiteStatus(ctx, { background: true });
    }
  };
  const onVisibility = () => {
    if (pluginMounted && isDocumentVisible()) {
      void refreshSuiteStatus(ctx, { background: true });
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onFocus);
  }
  const unsubVis = subscribeDocumentVisibility(onVisibility);
  return () => {
    pluginMounted = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', onFocus);
    }
    unsubVis();
    setComposerHubActive(false);
  };
}
