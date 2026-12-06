const HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
const HUB_EVENT = 'dsh-experience-composer-hub';

const STYLE_CACHE_BY_DOC = new WeakMap();

function isStyleElementAttached(el, head) {
  if (!el) return false;
  if ('isConnected' in el && !el.isConnected) return false;
  if ('parentNode' in el && el.parentNode !== head) return false;
  return true;
}

export function ensureStyles(styleId, cssText) {
  if (typeof document === 'undefined' || !document.head || !styleId || !cssText) return;
  const head = document.head;
  let cache = STYLE_CACHE_BY_DOC.get(document);
  if (!cache) {
    cache = new Map();
    STYLE_CACHE_BY_DOC.set(document, cache);
  }
  const cached = cache.get(styleId);
  if (cached && cached.cssText === cssText && isStyleElementAttached(cached.el, head)) {
    return;
  }
  let el = head.querySelector(`style[data-plugin-css="${styleId}"]`);
  if (!el) {
    el = document.createElement('style');
    el.setAttribute('data-plugin-css', styleId);
    el.textContent = cssText;
    head.appendChild(el);
    cache.set(styleId, { el, cssText });
    return;
  }
  if (el.textContent !== cssText) {
    el.textContent = cssText;
  }
  cache.set(styleId, { el, cssText });
}

export function createRafCoalescer(fn) {
  let frameId = null;
  let timerId = null;
  let lastArgs = null;

  const invoke = () => {
    frameId = null;
    timerId = null;
    const args = lastArgs;
    lastArgs = null;
    if (args) fn(...args);
  };

  return {
    schedule(...args) {
      lastArgs = args;
      if (frameId !== null || timerId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        frameId = requestAnimationFrame(invoke);
      } else {
        timerId = setTimeout(invoke, 16);
      }
    },
    flush() {
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      invoke();
    },
    cancel() {
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      frameId = null;
      timerId = null;
      lastArgs = null;
    },
  };
}

const VISIBILITY_STORE_BY_DOC = new WeakMap();

export function isDocumentVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export function subscribeDocumentVisibility(listener) {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => { /* No subscription was registered. */ };
  }
  let entry = VISIBILITY_STORE_BY_DOC.get(document);
  if (!entry) {
    const listeners = new Set();
    const onVisibilityChange = () => {
      for (const cb of listeners) cb();
    };
    entry = { listeners, onVisibilityChange, attached: false };
    VISIBILITY_STORE_BY_DOC.set(document, entry);
  }
  entry.listeners.add(listener);
  if (!entry.attached) {
    document.addEventListener('visibilitychange', entry.onVisibilityChange);
    entry.attached = true;
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entry.attached) {
      document.removeEventListener('visibilitychange', entry.onVisibilityChange);
      entry.attached = false;
    }
  };
}

export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  return true;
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

export function effectiveProjectionActive(projection) {
  if (!projection || typeof projection !== 'object') return false;
  return Boolean(projection.pending ? !projection.active : projection.active);
}

export function resolveComposerSessionId(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const sessions = readClientService(ctx, 'sessions');
  try {
    if (typeof sessions?.subagentAddress === 'function' && sessions.subagentAddress(sessionId) !== undefined) {
      return '';
    }
    if (sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.origin === 'subagent') {
      return '';
    }
    const snap = sessions?.binding?.(sessionId)?.session?.getSnapshot?.();
    if (snap && snap.subagent !== null && snap.subagent !== undefined) {
      return '';
    }
  } catch {
    // Ignore optional store read errors in lightweight test mocks.
  }
  return sessionId;
}

export async function postHostJson(ctx, routePath, payload) {
  const res = await fetch(resolveHostApiUrl(ctx, routePath), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    /** @type {Error & { code?: string }} */
    const err = new Error(data?.error || `HTTP ${res.status}`);
    if (data?.code) err.code = data.code;
    throw err;
  }
  return data;
}

export function buildRemoteCommandExecutor(ctx, sessionId) {
  const activeSessionId = resolveComposerSessionId(ctx, sessionId);
  const remoteCommands = readClientService(ctx, 'remote.commands')
    ?? readClientService(ctx, 'remote')?.commands;
  if (typeof remoteCommands?.execute !== 'function' || !activeSessionId) return null;
  return async (commandText) => {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(10_000)
      : undefined;
    const result = signal
      ? await remoteCommands.execute(activeSessionId, commandText, [], signal)
      : await remoteCommands.execute(activeSessionId, commandText, []);
    if (result?.ok === false) {
      const code = result.error?.code ? ` (${result.error.code})` : '';
      return `${result.error?.message || 'Command failed'}${code}`;
    }
    if (result?.value === undefined) {
      return `Unknown command: ${commandText}`;
    }
    const outcome = result.value?.result ?? result.value;
    if (outcome?.kind === 'error') {
      return outcome.text || 'Command rejected';
    }
    return null;
  };
}

export async function togglePlanGrillModes({
  ctx,
  sessionId,
  target,
  planView,
  grillView,
  autoExitWithPlan = true,
  executeCommand,
}) {
  const planOn = effectiveProjectionActive(planView);
  const grillOn = effectiveProjectionActive(grillView);
  const desired = target === 'both' ? !(planOn && grillOn) : target === 'plan' ? !planOn : !grillOn;

  if (typeof executeCommand === 'function') {
    let planUnsupported = false;
    if ((target === 'both' || target === 'plan') && planOn !== desired) {
      const err = await executeCommand(desired ? '/plan' : '/plan off');
      if (err) {
        const isMissingPlan = /^Unknown command:\s*\/plan\b/i.test(err);
        if (target === 'both' && desired && isMissingPlan) {
          planUnsupported = true;
        } else {
          /** @type {Error & { code?: string }} */
          const error = new Error(err);
          if (isMissingPlan) error.code = 'plan-unsupported';
          throw error;
        }
      }
    }
    const grillAfterPlan = (target === 'both' && !desired && !planUnsupported && planOn && autoExitWithPlan && !planView?.pending)
      ? false
      : grillOn;
    if ((target === 'both' || target === 'grill') && grillAfterPlan !== desired) {
      const err = await executeCommand(desired ? '/grill-me' : '/grill-me off');
      if (err) throw new Error(err);
    }
    return { usedRpc: true, planUnsupported };
  }

  if (typeof fetch === 'function') {
    const data = await postHostJson(ctx, 'grill-me/api/toggle', { sessionId, target, active: desired });
    return {
      usedRpc: false,
      planUnsupported: Boolean(data.planUnsupported),
      plan: data.plan,
      grill: data.grill,
    };
  }

  return { usedRpc: false, planUnsupported: false };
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
    return () => { /* No subscription was registered. */ };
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

export const AUTOMATION_ORBIT_MINI_SPEC = Object.freeze({
  core: Object.freeze({ cx: 8, cy: 8, r: 1.55 }),
  satA: Object.freeze({ cx: 11.8, cy: 4.2, r: 1.35 }),
  satB: Object.freeze({ cx: 4.2, cy: 11.8, r: 1.35 }),
  orbitPath: 'M3.3 10.4A5.3 5.3 0 0 1 9.7 3M8.1 2.2l1.8.8-.9 1.7M12.7 5.6A5.3 5.3 0 0 1 6.3 13M7.9 13.8l-1.8-.8.9-1.7',
});
