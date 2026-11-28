import { realpath } from 'node:fs/promises';
import { sessionKey, workspaceKey } from './policy.js';

const maxCache = 512;

export function canonicalCwd(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/u.test(trimmed)) return null;
  let normalized = trimmed.replace(/\\/g, '/');
  const unc = normalized.startsWith('//');
  normalized = (unc ? '//' : '') + normalized.slice(unc ? 2 : 0).replace(/\/{2,}/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/') && !/^[a-z]:\/$/i.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (platform === 'win32') normalized = normalized.toLowerCase();
  else if (/^[A-Z]:(?:\/|$)/.test(normalized)) normalized = normalized[0].toLowerCase() + normalized.slice(1);
  return normalized;
}

function recordSessionMatches(record, sessionId) {
  if (!sessionId || !record) return false;
  const list = record.sessions ?? record.sessionIds;
  if (!list) return false;
  if (typeof list.has === 'function') return list.has(sessionId);
  if (!Array.isArray(list)) return false;
  return list.some(item => item === sessionId || item?.id === sessionId || item?.sessionId === sessionId);
}

function formatWorkspaceRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const rawId = record.id ?? record.workspaceId;
  const key = typeof rawId === 'string' ? rawId.trim() : '';
  if (!workspaceKey(key)) return null;
  const path = typeof record.path === 'string' ? record.path : typeof record.cwd === 'string' ? record.cwd : undefined;
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim()
    : typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined;
  return { workspaceKey: key, workspaceLabel: title ?? path ?? key, workspacePath: path };
}

function resolveWorkspaceFromRegistry(registry, sessionId, cwds, platform) {
  if (!registry || typeof registry !== 'object') return null;
  let records = [];
  try {
    const listed = typeof registry.list === 'function' ? registry.list() : [];
    if (Array.isArray(listed)) records = listed;
  } catch { /* ignore unstable optional registry */ }

  if (sessionId) {
    for (const record of records) {
      if (recordSessionMatches(record, sessionId)) {
        const hit = formatWorkspaceRecord(record);
        if (hit) return hit;
      }
    }
  }

  for (const candidate of cwds) {
    if (!candidate) continue;
    if (typeof registry.resolveByPath === 'function') {
      try {
        const resolved = registry.resolveByPath(candidate);
        const record = typeof resolved === 'string' && typeof registry.get === 'function' ? registry.get(resolved) : resolved;
        const hit = formatWorkspaceRecord(record);
        if (hit) return hit;
      } catch { /* fallback to list scan */ }
    }
    const target = canonicalCwd(candidate, platform);
    if (!target) continue;
    for (const record of records) {
      const recordPath = canonicalCwd(record?.path ?? record?.cwd, platform);
      if (recordPath && recordPath === target) {
        const hit = formatWorkspaceRecord(record);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function collectLineage(sources, selfId) {
  const out = [];
  const seen = new Set();
  if (selfId) seen.add(selfId);
  const add = value => {
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (sessionKey(value) && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    add(src.parentSessionId);
    add(src.rootSessionId);
    add(src.originSessionId);
    add(src.lineageSessionIds);
    add(src.parent?.sessionId);
    add(src.parent?.session?.id);
    add(src.root?.sessionId);
    add(src.root?.session?.id);
    add(src.origin?.sessionId);
  }
  return out;
}

function getService(ctx, name) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    const found = ctx.get(name);
    if (found !== undefined) return found;
  }
  return ctx[name];
}

export function extractExecutionIdentity(ctx, exec) {
  const agent = exec?.agent;
  const sessionId = agent?.sessionId
    ?? agent?.session?.id
    ?? agent?.session?.header?.id
    ?? exec?.sessionId
    ?? exec?.scope?.sessionId
    ?? exec?.context?.sessionId;
  let cwd = agent?.cwd
    ?? agent?.session?.header?.cwd
    ?? agent?.workingDirectory
    ?? exec?.cwd
    ?? exec?.scope?.cwd
    ?? exec?.context?.cwd;
  if (!cwd && agent) {
    try {
      const wd = getService(ctx, 'workingDirectory');
      cwd = wd?.get?.(agent) ?? wd?.current?.(agent);
    } catch { /* optional service */ }
  }
  const lineageSessionIds = collectLineage([agent, agent?.session, agent?.session?.header, exec, exec?.scope, exec?.context], sessionId);
  return { sessionId, cwd, lineageSessionIds };
}

export function createScopeResolver(ctx, { platform = process.platform, resolveRealpath = realpath } = {}) {
  const cache = new Map();

  function remember(sessionId, entry) {
    if (!sessionKey(sessionId) || !entry?.valid) return;
    if (cache.has(sessionId)) cache.delete(sessionId);
    cache.set(sessionId, entry);
    while (cache.size > maxCache) cache.delete(cache.keys().next().value);
  }

  function buildScope(sessionId, cwds, lineageSessionIds, exists) {
    const registry = getService(ctx, 'workspaceRegistry');
    const registryHit = resolveWorkspaceFromRegistry(registry, sessionId, cwds, platform);
    if (registryHit) {
      return {
        valid: true,
        sessionId: sessionKey(sessionId) ? sessionId : undefined,
        workspaceKey: registryHit.workspaceKey,
        workspaceLabel: registryHit.workspaceLabel,
        cwd: cwds.find(Boolean) ?? registryHit.workspacePath,
        lineageSessionIds,
      };
    }
    if (!exists) return { valid: false, sessionId };
    for (const candidate of cwds) {
      const norm = canonicalCwd(candidate, platform);
      if (!norm) continue;
      const key = 'cwd:' + norm;
      if (workspaceKey(key)) {
        return {
          valid: true,
          sessionId: sessionKey(sessionId) ? sessionId : undefined,
          workspaceKey: key,
          workspaceLabel: candidate,
          cwd: candidate,
          lineageSessionIds,
        };
      }
    }
    return { valid: false, sessionId };
  }

  function resolveSessionSync(sessionId, hint = {}) {
    const hasId = sessionId !== undefined && sessionId !== null && sessionId !== '';
    if (hasId && !sessionKey(sessionId)) return { valid: false, sessionId };
    const cached = hasId ? cache.get(sessionId) : undefined;
    const liveSession = hasId ? getService(ctx, 'sessions')?.get?.(sessionId) : undefined;
    const liveHeader = liveSession?.header;
    const cwds = [liveHeader?.cwd, hint.cwd, cached?.cwd].filter(value => typeof value === 'string' && value.trim());
    const lineageSessionIds = collectLineage([liveSession, liveHeader, hint, cached], hasId ? sessionId : undefined);
    const known = Boolean(liveHeader || cached?.valid || (!hasId && cwds.length) || hint.allowUnverified);
    const scope = buildScope(hasId ? sessionId : undefined, cwds, lineageSessionIds, known);
    if (scope.valid) {
      if (hasId) remember(sessionId, scope);
      return scope;
    }
    if (cached?.valid) {
      const mergedLineage = collectLineage([cached, hint, liveHeader], sessionId);
      return { ...cached, lineageSessionIds: mergedLineage };
    }
    return { valid: false, sessionId };
  }

  async function resolveSession(sessionId, hint = {}) {
    const hasId = sessionId !== undefined && sessionId !== null && sessionId !== '';
    if (hasId && !sessionKey(sessionId)) return { valid: false, sessionId };
    const liveSession = hasId ? getService(ctx, 'sessions')?.get?.(sessionId) : undefined;
    let header = liveSession?.header;
    if (!header && hasId) {
      try { header = (await getService(ctx, 'sessionPersistence')?.stat?.(sessionId))?.header; }
      catch { header = undefined; }
    }
    const rawCwd = header?.cwd ?? hint.cwd;
    const cwds = [];
    if (typeof rawCwd === 'string' && rawCwd.trim()) {
      cwds.push(rawCwd);
      try {
        const real = await resolveRealpath(rawCwd);
        if (real && real !== rawCwd) cwds.unshift(real);
      } catch { /* non-existent or virtual cwd falls back to lexical normalization */ }
    }
    const lineageSessionIds = collectLineage([liveSession, header, hint, hasId ? cache.get(sessionId) : undefined], hasId ? sessionId : undefined);
    const exists = Boolean(header || (!hasId && cwds.length) || hint.allowUnverified);
    const scope = buildScope(hasId ? sessionId : undefined, cwds, lineageSessionIds, exists);
    if (scope.valid && hasId) remember(sessionId, scope);
    return scope;
  }

  function resolveExecutionSync(exec) {
    const identity = extractExecutionIdentity(ctx, exec);
    return resolveSessionSync(identity.sessionId, {
      cwd: identity.cwd,
      lineageSessionIds: identity.lineageSessionIds,
      allowUnverified: Boolean(identity.cwd),
    });
  }

  async function resolveExecution(exec) {
    const identity = extractExecutionIdentity(ctx, exec);
    return resolveSession(identity.sessionId, {
      cwd: identity.cwd,
      lineageSessionIds: identity.lineageSessionIds,
      allowUnverified: Boolean(identity.cwd),
    });
  }

  return {
    resolveSession,
    resolveSessionSync,
    resolveExecution,
    resolveExecutionSync,
    forgetSession(sessionId) { cache.delete(sessionId); },
    clearCache() { cache.clear(); },
  };
}
