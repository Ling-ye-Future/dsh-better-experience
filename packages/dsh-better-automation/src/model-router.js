import {
  buildLlmUserMessage,
  readService,
} from '@local/dsh-better-shared/host';
import {
  buildPluginUserMessage,
  collectSessionModelRoutes,
  firstNonEmptyString,
  getCachedCatalogSnapshot,
  listAvailableCatalog,
  resolveMainSessionRoute,
  streamRoleLlm as sharedStreamRoleLlm,
} from '@local/dsh-better-shared/model-router';
import { PLUGIN_SOURCE_KIND } from './roles-presets.js';

export const readServiceSafe = readService;
export {
  collectSessionModelRoutes,
  getCachedCatalogSnapshot,
  listAvailableCatalog,
  resolveMainSessionRoute,
};

/**
 * Deterministic, quota-safe role-to-model resolver.
 *
 * 1. If `settings.roleBindings[roleId]` explicitly specifies `{ provider, model }`,
 *    always use that exact binding (`source: 'pinned'`).
 * 2. Otherwise (`null` / unset), strictly follow the main session's active model
 *    (`session-follow` -> `default-follow`), NEVER randomly shuffling into other
 *    paid/rate-limited providers.
 */
export function resolveRoleModelRoute(ctx, sessionId, roleId, settings = {}) {
  const pin = settings?.roleBindings?.[roleId];
  if (pin && typeof pin === 'object') {
    const provider = firstNonEmptyString(pin.provider);
    const model = firstNonEmptyString(pin.model);
    if (provider && model) {
      return { provider, model, source: 'pinned' };
    }
  }
  return resolveMainSessionRoute(ctx, sessionId);
}

export async function streamRoleLlm(ctx, options = {}) {
  return sharedStreamRoleLlm(ctx, {
    ...options,
    sourceKind: options?.sourceKind ?? PLUGIN_SOURCE_KIND,
  });
}

export async function buildSessionDeliveryMessage(text, { wake = true } = {}) {
  if (wake) {
    return buildLlmUserMessage(String(text ?? ''));
  }
  return buildPluginUserMessage(text, PLUGIN_SOURCE_KIND);
}
