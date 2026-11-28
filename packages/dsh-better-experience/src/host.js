import z from '@deepseek-ai/schemastery';
import { SUITE_MODULES } from './catalog.js';

export const Config = z.object({
  showSettingsOverview: z.boolean().default(true).volatile()
    .description('Display the Better Experience suite status dashboard in DSH Settings.'),
  showComposerHub: z.boolean().default(true).volatile()
    .description('Display the unified compact [P&G | ▾] collaboration & supervision capsule in the session composer.'),
});

function readVolatile(value, fallback) {
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return resolved === undefined ? fallback : resolved;
}

function readSuiteConfig(rawConfig) {
  return {
    showSettingsOverview: readVolatile(rawConfig?.showSettingsOverview, true) !== false,
    showComposerHub: readVolatile(rawConfig?.showComposerHub, true) !== false,
  };
}

function readService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined) return direct;
  } catch {
    // Uninjected Cordis property access throws; fall back to optional ctx.get.
  }
  try {
    return ctx?.get?.(name, false);
  } catch {
    return undefined;
  }
}

function checkAdmission(connection, req) {
  if (!connection) return undefined;
  if (typeof connection.admit === 'function') {
    const outcome = connection.admit(req);
    if (outcome && typeof outcome === 'object' && typeof outcome.rejection === 'number') {
      return outcome.rejection;
    }
    return undefined;
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req);
  }
  return undefined;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export function inspectSuiteEntries(loaderEntries) {
  const entries = Array.isArray(loaderEntries) ? loaderEntries : [...(loaderEntries ?? [])];
  return SUITE_MODULES.map((mod) => {
    const isMatch = (entry) => {
      const opts = entry?.options ?? {};
      if (mod.presetId) {
        return opts.id === mod.entryId
          || opts.id === 'better-presets'
          || opts.id === 'preset-collaboration-prompt'
          || (opts.name === '@deepseek-ai/dsh-agent-preset' && opts.config?.id === mod.presetId);
      }
      return opts.name === mod.packageName
        || (Array.isArray(mod.legacyNames) && mod.legacyNames.includes(opts.name));
    };

    const bundledRow = entries.find(e => e?.options?.id === mod.entryId);
    const standaloneActive = entries.find(e => e?.options?.id !== mod.entryId && !e?.disabled && isMatch(e));

    let state = 'disabled';
    let activeEntryId = null;
    if (standaloneActive) {
      state = 'standalone';
      activeEntryId = standaloneActive.options?.id ?? null;
    } else if (bundledRow && !bundledRow.disabled) {
      state = 'bundled';
      activeEntryId = mod.entryId;
    }

    return {
      ...mod,
      state,
      activeEntryId,
    };
  });
}

export function apply(ctx, rawConfig) {
  const getCfg = () => readSuiteConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['webServer'], (webScope) => {
    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/better-experience/api/status',
      handler: (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET' && req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        }
        try {
          const rawEntries = typeof webScope.loader?.entries === 'function'
            ? [...webScope.loader.entries()]
            : [];
          const modules = inspectSuiteEntries(rawEntries);
          return sendJson(res, 200, { ok: true, config: getCfg(), modules });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => dispose, 'dsh-better-experience: status route');
    }
  });
}
