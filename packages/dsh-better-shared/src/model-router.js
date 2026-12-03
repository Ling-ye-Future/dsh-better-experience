import {
  buildLlmUserMessage,
  readService,
} from './host.js';

const PROVIDER_LIMIT = 40;
const MODEL_LIMIT = 120;
const DEFAULT_PROVIDER_TIMEOUT_MS = 2500;
const DEFAULT_CATALOG_TTL_MS = 60_000;

/**
 * Per-`llm` service instance cache so separate test mocks never share stale catalog state,
 * while production requests share a single TTL-bounded provider/model probe and deduplicate
 * concurrent in-flight fetches.
 */
const catalogCacheByLlm = new WeakMap();

export function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return '';
}

export function normalizeModelRoute(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = firstNonEmptyString(raw.provider);
  const model = firstNonEmptyString(raw.model);
  if (!provider || !model) return null;
  return { provider, model };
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

function withTimeout(promise, timeoutMs, fallbackValue) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(promise).catch(() => fallbackValue);
  }
  let timer = null;
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    timer = setTimeout(() => done(fallbackValue), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(done, () => done(fallbackValue));
  });
}

export function collectSessionModelRoutes(events = [], limit = 20) {
  const routes = [];
  const seen = new Set();
  if (!Array.isArray(events)) return routes;

  for (let i = events.length - 1; i >= 0 && routes.length < limit; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    let provider = '';
    let model = '';
    if (ev.type === 'model/selection') {
      provider = firstNonEmptyString(ev.data?.provider);
      model = firstNonEmptyString(ev.data?.model);
    } else if (ev.type === 'request/header') {
      const cfg = ev.data?.header?.config;
      provider = firstNonEmptyString(cfg?.provider);
      model = firstNonEmptyString(cfg?.model);
    } else {
      continue;
    }
    if (!provider || !model) continue;
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ provider, model });
  }
  return routes;
}

function readLiveSessionEvents(ctx, sessionId) {
  if (!sessionId) return [];
  const sessions = readService(ctx, 'sessions');
  const session = sessions?.get?.(sessionId);
  return typeof session?.snapshotEvents === 'function' ? (session.snapshotEvents() ?? []) : [];
}

export function resolveMainSessionRoute(ctx, sessionId, precomputedEvents) {
  const events = Array.isArray(precomputedEvents)
    ? precomputedEvents
    : readLiveSessionEvents(ctx, sessionId);
  if (events.length > 0) {
    const recent = collectSessionModelRoutes(events, 1);
    if (recent.length > 0) {
      return { ...recent[0], source: 'session-follow' };
    }
  }

  const defaultModelSvc = readService(ctx, 'agentDefaultModel');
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
 * Returns an immediate, zero-network snapshot of cached providers + live session routes.
 * Useful for initial panel `overview` responses so UI renders immediately without waiting
 * on remote/local model provider probes.
 */
export function getCachedCatalogSnapshot(ctx, sessionId = '', { ttlMs = DEFAULT_CATALOG_TTL_MS } = {}) {
  const llm = readService(ctx, 'llm');
  const cached = llm ? catalogCacheByLlm.get(llm) : null;
  const cacheFresh = Boolean(
    cached
    && Array.isArray(cached.providers)
    && (Date.now() - cached.fetchedAt) <= ttlMs,
  );
  const events = readLiveSessionEvents(ctx, sessionId);
  const recentRoutes = collectSessionModelRoutes(events, 20);
  const mainRoute = resolveMainSessionRoute(ctx, sessionId, events);

  return {
    llmAvailable: Boolean(llm),
    providers: cacheFresh ? cached.providers : [],
    providersLoaded: cacheFresh || !llm || typeof llm.listProviders !== 'function',
    recentRoutes,
    mainRoute,
  };
}

async function fetchProvidersFresh(llm, providerTimeoutMs) {
  const providers = [];
  if (!llm || typeof llm.listProviders !== 'function') return providers;
  try {
    const rawProviders = await withTimeout(
      Promise.resolve(llm.listProviders()),
      providerTimeoutMs,
      [],
    );
    const entries = (Array.isArray(rawProviders) ? rawProviders : []).slice(0, PROVIDER_LIMIT);
    const hydrated = await Promise.all(entries.map(async (rawP) => {
      const parsed = normalizeProviderEntry(rawP);
      if (!parsed) return null;
      let models = [];
      if (typeof llm.listModels === 'function') {
        const rawModels = await withTimeout(
          Promise.resolve(llm.listModels(parsed.provider)),
          providerTimeoutMs,
          [],
        );
        models = (Array.isArray(rawModels) ? rawModels : [])
          .slice(0, MODEL_LIMIT)
          .map(normalizeModelEntry)
          .filter(Boolean);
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
  return providers;
}

export async function listAvailableCatalog(ctx, sessionId = '', options = {}) {
  const {
    providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
    ttlMs = DEFAULT_CATALOG_TTL_MS,
    forceRefresh = false,
  } = options || {};

  const llm = readService(ctx, 'llm');
  let providers = [];

  if (llm && typeof llm.listProviders === 'function') {
    const now = Date.now();
    const existing = catalogCacheByLlm.get(llm);
    if (!forceRefresh && existing && Array.isArray(existing.providers) && (now - existing.fetchedAt) <= ttlMs) {
      providers = existing.providers;
    } else if (!forceRefresh && existing?.inFlight) {
      providers = await existing.inFlight;
    } else {
      const inFlight = fetchProvidersFresh(llm, providerTimeoutMs).then((result) => {
        catalogCacheByLlm.set(llm, {
          providers: result,
          fetchedAt: Date.now(),
          inFlight: null,
        });
        return result;
      }).catch(() => {
        catalogCacheByLlm.delete(llm);
        return [];
      });
      catalogCacheByLlm.set(llm, {
        providers: existing?.providers || null,
        fetchedAt: existing?.fetchedAt || 0,
        inFlight,
      });
      providers = await inFlight;
    }
  }

  const events = readLiveSessionEvents(ctx, sessionId);
  const recentRoutes = collectSessionModelRoutes(events, 20);
  const mainRoute = resolveMainSessionRoute(ctx, sessionId, events);

  return {
    llmAvailable: Boolean(llm),
    providers,
    providersLoaded: true,
    recentRoutes,
    mainRoute,
  };
}

let routerMsgSeq = 0;

export async function buildPluginUserMessage(text, sourceKind = 'user') {
  if (!sourceKind || sourceKind === 'user') {
    return buildLlmUserMessage(String(text ?? ''));
  }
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
    id: `msg_${Date.now()}_${++routerMsgSeq}`,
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
  sourceKind = 'user',
  sessionId,
  purpose,
} = {}) {
  const llm = readService(ctx, 'llm');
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

  const userMessage = await buildPluginUserMessage(userText, sourceKind);
  const assembler = await tryCreateBlockAssembler();

  let fallbackText = '';
  let lastSnapshot = '';

  const streamReq = {
    provider: route.provider,
    model: route.model,
    system,
    messages: [userMessage],
    maxTokens,
    signal,
  };
  if (sessionId) streamReq.sessionId = sessionId;
  if (purpose) streamReq.purpose = purpose;

  const streamIter = llm.stream(streamReq);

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
