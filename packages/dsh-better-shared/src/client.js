const HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
const HUB_EVENT = 'dsh-experience-composer-hub';

export function ensureStyles(styleId, cssText) {
  if (typeof document === 'undefined' || !document.head || !styleId || !cssText) return;
  let el = document.head.querySelector(`style[data-plugin-css="${styleId}"]`);
  if (!el) {
    el = document.createElement('style');
    el.setAttribute('data-plugin-css', styleId);
    el.textContent = cssText;
    document.head.appendChild(el);
    return;
  }
  if (el.textContent !== cssText) {
    el.textContent = cssText;
  }
}

export function readClientService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined) return direct;
  } catch {
    // Optional uninjected service access throws in Cordis.
  }
  try {
    return ctx?.get?.(name, false);
  } catch {
    return undefined;
  }
}

export function resolveHostApiUrl(ctx, routePath) {
  const clean = String(routePath ?? '').replace(/^\/+/, '');
  const sidebar = readClientService(ctx, 'betterSidebar');
  if (typeof sidebar?.hostRouteUrl === 'function') {
    return sidebar.hostRouteUrl(clean);
  }
  if (typeof window !== 'undefined' && window.location?.href) {
    const href = window.location.href;
    if (href.startsWith('dsh-app:')) {
      return new URL(clean, href).href;
    }
    return new URL(`/${clean}`, href).href;
  }
  return `/${clean}`;
}

export function buildRemoteCommandExecutor(ctx, sessionId) {
  const remoteCommands = readClientService(ctx, 'remote.commands');
  if (typeof remoteCommands?.execute !== 'function' || !sessionId) return null;
  return async (commandText) => {
    const result = await remoteCommands.execute(
      { sessionId, text: commandText, attachments: [] },
      { signal: AbortSignal.timeout(10_000) },
    );
    if (result?.ok === false) {
      const code = result.error?.code ? ` (${result.error.code})` : '';
      return `${result.error?.message || 'Command failed'}${code}`;
    }
    if (result?.value === undefined) {
      return `Unknown command: ${commandText}`;
    }
    if (result?.value?.kind === 'error') {
      return result.value.text || 'Command rejected';
    }
    return null;
  };
}

export function getComposerHubActive() {
  return typeof window !== 'undefined' && Boolean(window[HUB_FLAG]);
}

export function setComposerHubActive(active) {
  if (typeof window === 'undefined') return;
  const next = Boolean(active);
  if (Boolean(window[HUB_FLAG]) === next) return;
  window[HUB_FLAG] = next;
  if (typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(HUB_EVENT, { detail: { active: next } }));
  }
}

export function subscribeComposerHubActive(onStoreChange) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  window.addEventListener(HUB_EVENT, onStoreChange);
  return () => window.removeEventListener(HUB_EVENT, onStoreChange);
}

export function isCompatibleBetterSidebar(betterSidebar) {
  if (!betterSidebar || typeof betterSidebar.registerViewer !== 'function') return false;
  const ver = String(betterSidebar.version ?? '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(ver);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 32;
}

export function createChunkLoader(specifier, loadAsync) {
  let cached = null;
  let inflight = null;
  const listeners = new Set();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    get: () => cached,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure() {
      if (cached) return Promise.resolve(cached);
      if (inflight) return inflight;
      if (typeof loadAsync !== 'function') return Promise.resolve(null);
      inflight = Promise.resolve()
        .then(() => loadAsync(specifier))
        .then((mod) => {
          cached = mod ?? null;
          inflight = null;
          notify();
          return cached;
        })
        .catch(() => {
          inflight = null;
          return null;
        });
      return inflight;
    },
  };
}
