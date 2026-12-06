import {
  isDocumentVisible,
  postHostJson,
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
  // Per-module live configuration (boolean toggles) is fetched lazily: the
  // settings page asks for it the first time a card is expanded.
  configAvailable: null,
  configLoading: false,
  configError: '',
  configModules: null,
};

const FOCUS_REFRESH_COOLDOWN_MS = 500;

let suiteSnapshot = INITIAL_SUITE_SNAPSHOT;
let suiteInflight = null;
let suiteConfigInflight = null;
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

function sameConfigModules(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (!x || !y) return false;
    if (
      x.entryId !== y.entryId
      || x.ns !== y.ns
      || x.revision !== y.revision
      || x.writable !== y.writable
      || !Array.isArray(x.fields)
      || !Array.isArray(y.fields)
      || x.fields.length !== y.fields.length
    ) {
      return false;
    }
    for (let j = 0; j < x.fields.length; j += 1) {
      const fx = x.fields[j];
      const fy = y.fields[j];
      if (fx === fy) continue;
      if (!fx || !fy) return false;
      if (fx.key !== fy.key || fx.value !== fy.value || fx.description !== fy.description) return false;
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
    && prev.configAvailable === next.configAvailable
    && prev.configLoading === next.configLoading
    && prev.configError === next.configError
    && sameConfigModules(prev.configModules, next.configModules)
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
  suiteConfigInflight = null;
  lastSuiteRefreshAt = 0;
  suiteSnapshot = INITIAL_SUITE_SNAPSHOT;
  for (const listener of suiteListeners) listener();
}

function applyConfigPayload(payload) {
  const modules = Array.isArray(payload?.modules) ? payload.modules : [];
  emitSuiteSnapshot({
    ...suiteSnapshot,
    configAvailable: payload?.available !== false,
    configLoading: false,
    configError: '',
    configModules: modules,
  });
  return suiteSnapshot;
}

function emitConfigError(message) {
  emitSuiteSnapshot({
    ...suiteSnapshot,
    configLoading: false,
    configError: message,
  });
  return null;
}

/**
 * Fetch the per-module boolean configuration view.
 *
 * Lazy on purpose: the settings page calls this the first time a card expands,
 * so opening Settings does not fan out a describe() over every bundled entry.
 * @param ctx - Client context used to resolve the Host API URL.
 * @param options - `force` re-fetches even when a view is already cached.
 * @returns The updated suite snapshot, or null when the request failed.
 */
export async function refreshModuleConfig(ctx = null, options = {}) {
  if (typeof fetch !== 'function') return null;
  if (suiteConfigInflight) return suiteConfigInflight;
  const { force = false } = options || {};
  if (!force && !suiteSnapshot.configError && Array.isArray(suiteSnapshot.configModules)) return suiteSnapshot;

  emitSuiteSnapshot({ ...suiteSnapshot, configLoading: true, configError: '' });

  suiteConfigInflight = (async () => {
    try {
      const res = await fetch(resolveHostApiUrl(ctx, 'better-experience/api/module-config'), {
        credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      return applyConfigPayload(data);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return emitConfigError(errMsg || 'Request failed');
    } finally {
      suiteConfigInflight = null;
    }
  })();

  return suiteConfigInflight;
}

/**
 * Toggle one schema-declared boolean field of a bundled module.
 *
 * The Host re-reads its own schema before writing, so the client only names the
 * module and the field key. A revision conflict is surfaced as `conflict` and
 * the caller re-fetches instead of retrying blindly.
 * @param ctx - Client context used to resolve the Host API URL.
 * @param input - `{ entryId, key, value }` naming one boolean field.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export async function setModuleBoolean(ctx, input) {
  const entryId = typeof input?.entryId === 'string' ? input.entryId : '';
  const key = typeof input?.key === 'string' ? input.key : '';
  if (!entryId || !key || typeof input?.value !== 'boolean') {
    return { ok: false, reason: 'invalid-request' };
  }
  try {
    const data = await postHostJson(ctx, 'better-experience/api/module-config', {
      entryId,
      key,
      value: input.value,
    });
    applyConfigPayload(data);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const conflict = /settings-conflict/.test(message) || err?.code === 'SETTINGS_CONFLICT';
    if (conflict) {
      await refreshModuleConfig(ctx, { force: true });
      return { ok: false, reason: 'conflict', message: message || 'settings-conflict' };
    }
    return { ok: false, reason: 'error', message: message || 'Request failed' };
  }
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
      const statusPath = force ? 'better-experience/api/status?force=1' : 'better-experience/api/status';
      const res = await fetch(resolveHostApiUrl(ctx, statusPath), {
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
        ...suiteSnapshot,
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
