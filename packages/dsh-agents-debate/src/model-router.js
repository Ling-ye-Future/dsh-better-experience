import { PLUGIN_SOURCE_KIND } from './roles-presets.js';

const PROVIDER_LIMIT = 40;
const MODEL_LIMIT = 120;

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return '';
}

export function readServiceSafe(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    // Uninjected Cordis property access throws; fall back to reflective ctx.get.
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name, false);
  } catch {
    // Service absent in this profile.
  }
  return undefined;
}

function normalizeProviderEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const provider = firstNonEmptyString(entry.provider, entry.route, entry.id);
  if (!provider) return null;
  return {
    provider,
    label: firstNonEmptyString(entry.name, entry.displayName, entry.label, entry.title, provider),
  };
}

function normalizeModelEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = firstNonEmptyString(entry.id, entry.model, entry.name);
  if (!id) return null;
  return {
    id,
    name: firstNonEmptyString(entry.name, entry.displayName, entry.label, entry.title, id),
  };
}

export function collectSessionModelRoutes(events = [], limit = 20) {
  const routes = [];
  const seen = new Set();
  if (!Array.isArray(events)) return routes;

  for (let i = events.length - 1; i >= 0 && routes.length < limit; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'request/header') continue;
    const cfg = ev.data?.header?.config;
    const provider = firstNonEmptyString(cfg?.provider);
    const model = firstNonEmptyString(cfg?.model);
    if (!provider || !model) continue;
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ provider, model });
  }
  return routes;
}

export function resolveMainSessionRoute(ctx, sessionId) {
  const sessions = readServiceSafe(ctx, 'sessions');
  if (sessionId && sessions?.get) {
    const session = sessions.get(sessionId);
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
    const recent = collectSessionModelRoutes(events, 1);
    if (recent.length > 0) {
      return { ...recent[0], source: 'session-follow' };
    }
  }

  const defaultModelSvc = readServiceSafe(ctx, 'agentDefaultModel');
  const sel = typeof defaultModelSvc?.currentSelection === 'function'
    ? defaultModelSvc.currentSelection()
    : undefined;
  const defProvider = firstNonEmptyString(sel?.provider);
  const defModel = firstNonEmptyString(sel?.model);
  if (defProvider && defModel) {
    return { provider: defProvider, model: defModel, source: 'default-follow' };
  }

  return null;
}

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

export async function listAvailableCatalog(ctx, sessionId = '') {
  const llm = readServiceSafe(ctx, 'llm');
  const providers = [];

  if (llm && typeof llm.listProviders === 'function') {
    try {
      const rawProviders = await Promise.resolve(llm.listProviders());
      const entries = (Array.isArray(rawProviders) ? rawProviders : []).slice(0, PROVIDER_LIMIT);
      const hydrated = await Promise.all(entries.map(async (rawP) => {
        const parsed = normalizeProviderEntry(rawP);
        if (!parsed) return null;
        let models = [];
        if (typeof llm.listModels === 'function') {
          try {
            const rawModels = await Promise.resolve(llm.listModels(parsed.provider));
            models = (Array.isArray(rawModels) ? rawModels : [])
              .slice(0, MODEL_LIMIT)
              .map(normalizeModelEntry)
              .filter(Boolean);
          } catch {
            models = [];
          }
        }
        return {
          provider: parsed.provider,
          label: parsed.label,
          models,
        };
      }));
      for (const p of hydrated) {
        if (p) providers.push(p);
      }
    } catch {
      // Ignore catalog probe error and rely on recent session routes.
    }
  }

  const sessions = readServiceSafe(ctx, 'sessions');
  const events = sessionId && sessions?.get
    ? (sessions.get(sessionId)?.snapshotEvents?.() ?? [])
    : [];
  const recentRoutes = collectSessionModelRoutes(events, 20);
  const mainRoute = resolveMainSessionRoute(ctx, sessionId);

  return {
    llmAvailable: Boolean(llm),
    providers,
    recentRoutes,
    mainRoute,
  };
}

async function buildPluginUserMessage(text, sourceKind = PLUGIN_SOURCE_KIND) {
  const content = [{ type: 'text', text: String(text ?? '') }];
  try {
    const llmMod = await import('@deepseek-ai/dsh-llm');
    if (typeof llmMod.createUserMessage === 'function') {
      return llmMod.createUserMessage({
        content,
        source: { kind: sourceKind },
      });
    }
  } catch {
    // Standalone Node unit-test fallback.
  }
  return {
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    role: 'user',
    content,
    source: { kind: sourceKind },
  };
}

async function tryCreateBlockAssembler() {
  try {
    const llmMod = await import('@deepseek-ai/dsh-llm');
    if (typeof llmMod.BlockAssembler === 'function') {
      return new llmMod.BlockAssembler();
    }
  } catch {
    // Standalone Node unit-test fallback.
  }
  return null;
}

function extractChunkDeltaText(chunk) {
  if (typeof chunk === 'string') return chunk;
  if (!chunk || typeof chunk !== 'object') return '';
  if (typeof chunk.delta === 'string') return chunk.delta;
  if (typeof chunk.textDelta === 'string') return chunk.textDelta;
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') return chunk.text;
  if (typeof chunk.text === 'string' && !chunk.blocks) return chunk.text;
  return '';
}

export async function streamRoleLlm(ctx, {
  route,
  system = '',
  userText = '',
  maxTokens = 2048,
  timeoutMs = 120_000,
  signal: externalSignal,
  onDelta,
} = {}) {
  const llm = readServiceSafe(ctx, 'llm');
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('DSH LLM runtime service (ctx.llm.stream) is unavailable.');
  }
  if (!route?.provider || !route?.model) {
    throw new Error('Cannot resolve a valid { provider, model } route. Send one message in the main session or bind a model explicitly.');
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;

  const userMessage = await buildPluginUserMessage(userText, PLUGIN_SOURCE_KIND);
  const assembler = await tryCreateBlockAssembler();

  let fallbackText = '';
  let lastSnapshot = '';

  const streamIter = llm.stream({
    provider: route.provider,
    model: route.model,
    system,
    messages: [userMessage],
    maxTokens,
    signal,
  });

  for await (const chunk of streamIter) {
    let pushedToAssembler = false;
    if (assembler) {
      try {
        assembler.push(chunk);
        pushedToAssembler = true;
      } catch {
        pushedToAssembler = false;
      }
    }

    if (pushedToAssembler && typeof assembler.blocks === 'function') {
      const assembled = assembler
        .blocks()
        .map(b => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
        .join('');
      if (assembled !== lastSnapshot) {
        const delta = assembled.slice(lastSnapshot.length);
        lastSnapshot = assembled;
        if (typeof onDelta === 'function') onDelta(assembled, delta);
      }
    } else {
      const delta = extractChunkDeltaText(chunk);
      if (delta) {
        fallbackText += delta;
        lastSnapshot = fallbackText;
        if (typeof onDelta === 'function') onDelta(fallbackText, delta);
      }
    }
  }

  const finalText = (lastSnapshot || fallbackText).trim();
  return {
    text: finalText,
    route: { provider: route.provider, model: route.model, source: route.source || 'resolved' },
  };
}

export async function buildSessionDeliveryMessage(text, { wake = true } = {}) {
  const sourceKind = wake ? 'user' : PLUGIN_SOURCE_KIND;
  return buildPluginUserMessage(text, sourceKind);
}
