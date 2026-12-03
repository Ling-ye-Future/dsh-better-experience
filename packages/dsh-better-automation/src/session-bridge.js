import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  readService,
  resolveSessionCwd,
} from '@local/dsh-better-shared/host';
import {
  buildWorkspaceBrief,
  summarizeMainSessionEvents,
} from './evidence.js';
import { collectSessionModelRoutes } from './model-router.js';

export const SIDECHAT_TITLE_PREFIX_RE = /^\s*Side:\s*/i;
export const SIDECHAT_NEW_THREAD_RE = /^\s*Side:\s*New thread\s*$/i;
const SIDECHAT_BOUNDARY_PREFIX = 'Side conversation boundary';
const SIDECHAT_SOURCE_KIND = 'plugin:dsh-better-sidebar';

export function stripSidechatPrefix(rawTitle = '') {
  const str = String(rawTitle ?? '').trim();
  if (!str || SIDECHAT_NEW_THREAD_RE.test(str)) return '';
  return str.replace(SIDECHAT_TITLE_PREFIX_RE, '').trim();
}

function extractEventLeadText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.text === 'string') return data.text;
  const content = data.content ?? data.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const blk of content) {
      if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
        return blk.text;
      }
    }
  }
  return '';
}

export function detectSidechatEvents(events = []) {
  if (!Array.isArray(events)) return false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type === 'session/end-seed' && ev.data?.inherited === true) return true;
    if (ev.type === 'user/message') {
      const kind = ev.data?.source?.kind ?? ev.data?.message?.source?.kind;
      if (kind === SIDECHAT_SOURCE_KIND) return true;
      if (extractEventLeadText(ev.data).startsWith(SIDECHAT_BOUNDARY_PREFIX)) return true;
    }
  }
  return false;
}

export function extractTitleFromEvents(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
      return ev.data.title.trim();
    }
  }
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === 'message/append' || ev?.type === 'user/message') {
      const msg = ev.data?.message ?? ev.data;
      if (msg?.role && msg.role !== 'user') continue;
      const lead = extractEventLeadText(msg).replace(/\s+/g, ' ').trim();
      if (lead && !lead.startsWith('/')) return lead.slice(0, 36);
    }
  }
  return '';
}

export function normalizeCwdKey(rawPath = '', platform = process.platform) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  let norm = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (norm.length > 1 && norm.endsWith('/') && !/^[a-z]:\/$/i.test(norm)) {
    norm = norm.slice(0, -1);
  }
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

export function computeWorkspaceKey(rawCwd = '') {
  const norm = normalizeCwdKey(rawCwd);
  if (!norm) return '';
  const digest = createHash('sha1').update(norm).digest('hex').slice(0, 10);
  return `ws_${digest}`;
}

function safeLeafName(rawPath = '') {
  const clean = String(rawPath ?? '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const base = path.basename(clean);
  return base && base !== '.' && base !== '..' ? base : '';
}

function looksLikeFilesystemPath(str = '') {
  const s = String(str ?? '').trim();
  return /^[a-z]:[\\/]/i.test(s) || s.startsWith('/') || s.startsWith('\\\\') || /[\\/]/.test(s);
}

function buildWorkspaceRecordIndex(ctx) {
  const registry = readService(ctx, 'workspaceRegistry');
  let records = [];
  try {
    const listed = typeof registry?.list === 'function' ? registry.list() : [];
    if (Array.isArray(listed)) records = listed;
  } catch {
    records = [];
  }

  const bySessionId = new Map();
  const byNormCwd = new Map();
  const hasOnlyRecords = [];

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const normPath = normalizeCwdKey(rec.path ?? rec.cwd ?? '');
    if (normPath && !byNormCwd.has(normPath)) {
      byNormCwd.set(normPath, rec);
    }
    const list = rec.sessions ?? rec.sessionIds;
    if (Array.isArray(list) || (list && typeof list[Symbol.iterator] === 'function')) {
      for (const item of list) {
        const sid = String(typeof item === 'string' ? item : (item?.id ?? item?.sessionId ?? '')).trim();
        if (sid && !bySessionId.has(sid)) {
          bySessionId.set(sid, rec);
        }
      }
    } else if (typeof list?.has === 'function') {
      hasOnlyRecords.push({ rec, list });
    }
  }

  return { records, bySessionId, byNormCwd, hasOnlyRecords };
}

function resolveWorkspaceMetaFromIndex(index, { sessionId = '', cwd = '' } = {}) {
  const cleanId = String(sessionId ?? '').trim();
  const normCwd = normalizeCwdKey(cwd);

  let matched = (cleanId && index?.bySessionId?.get(cleanId)) || null;
  if (!matched && cleanId && Array.isArray(index?.hasOnlyRecords)) {
    for (const entry of index.hasOnlyRecords) {
      if (entry.list.has(cleanId)) {
        matched = entry.rec;
        break;
      }
    }
  }
  if (!matched && normCwd) {
    matched = index?.byNormCwd?.get(normCwd) || null;
  }

  const effectiveCwd = cwd || matched?.path || matched?.cwd || '';
  const rawRegTitle = String(matched?.title ?? matched?.name ?? '').trim();
  const safeTitle = rawRegTitle && !looksLikeFilesystemPath(rawRegTitle)
    ? rawRegTitle
    : safeLeafName(rawRegTitle || effectiveCwd);
  const workspaceKey = computeWorkspaceKey(effectiveCwd)
    || (typeof matched?.id === 'string' && matched.id.trim() ? `ws_${matched.id.trim().slice(0, 16)}` : '');

  return {
    cwd: String(effectiveCwd || '').trim(),
    workspaceKey,
    workspaceLabel: safeTitle || 'workspace',
  };
}

export function resolveWorkspaceMeta(ctx, { sessionId = '', cwd = '' } = {}) {
  return resolveWorkspaceMetaFromIndex(buildWorkspaceRecordIndex(ctx), { sessionId, cwd });
}

export async function resolveSessionCwdWithColdFallback(ctx, sessionId, {
  lineageNodes = null,
  clientHints = [],
  signal,
} = {}) {
  const cleanId = String(sessionId ?? '').trim();
  if (!cleanId) return '';

  const liveCwd = await resolveSessionCwd(ctx, cleanId).catch(() => '');
  if (liveCwd) return String(liveCwd).trim();

  const nodeCwd = lineageNodes?.get?.(cleanId)?.cwd;
  if (typeof nodeCwd === 'string' && nodeCwd.trim()) return nodeCwd.trim();

  if (Array.isArray(clientHints)) {
    const matchedHint = clientHints.find(h => h && String(h.id ?? '').trim() === cleanId && typeof h.cwd === 'string' && h.cwd.trim());
    if (matchedHint) return matchedHint.cwd.trim();
  }

  const registry = readService(ctx, 'workspaceRegistry');
  try {
    const regList = typeof registry?.list === 'function' ? registry.list() : [];
    if (Array.isArray(regList)) {
      for (const rec of regList) {
        const wsPath = String(rec?.path ?? rec?.cwd ?? '').trim();
        if (!wsPath) continue;
        const list = rec?.sessions ?? rec?.sessionIds;
        const hasHit = typeof list?.has === 'function'
          ? list.has(cleanId)
          : (Array.isArray(list) && list.some(it => it === cleanId || it?.id === cleanId || it?.sessionId === cleanId));
        if (hasHit) return wsPath;
      }
    }
  } catch {
    // Optional workspaceRegistry surface unavailable.
  }

  const persistence = readService(ctx, 'sessionPersistence');
  if (typeof persistence?.stat === 'function') {
    const statHeader = (await persistence.stat(cleanId).catch(() => null))?.header;
    if (typeof statHeader?.cwd === 'string' && statHeader.cwd.trim()) {
      return statHeader.cwd.trim();
    }
  }
  if (typeof persistence?.open === 'function') {
    let handle = null;
    try {
      handle = await persistence.open(cleanId, 'read', signal ? { signal } : undefined);
      if (typeof handle?.header?.cwd === 'string' && handle.header.cwd.trim()) {
        return handle.header.cwd.trim();
      }
    } catch {
      // Ignore cold open error.
    } finally {
      if (handle && typeof handle.close === 'function') {
        try { await handle.close(); } catch { /* ignore */ }
      }
    }
  }

  return '';
}

export async function readSessionEventsWithColdFallback(ctx, sessionId, { signal } = {}) {
  if (!sessionId) return { events: [], isLive: false, header: null };
  const sessionsSvc = readService(ctx, 'sessions');
  const live = sessionsSvc?.get?.(sessionId);
  if (live) {
    const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : [];
    return { events, isLive: true, header: live.header || null };
  }

  const persistence = readService(ctx, 'sessionPersistence');
  if (typeof persistence?.open !== 'function') {
    let header = null;
    if (typeof persistence?.stat === 'function') {
      header = (await persistence.stat(sessionId).catch(() => null))?.header || null;
    }
    return { events: [], isLive: false, header };
  }

  let handle = null;
  try {
    handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined);
    const read = await handle.read(0, undefined, signal ? { signal } : undefined);
    return {
      events: Array.isArray(read?.events) ? read.events : [],
      isLive: false,
      header: handle.header || null,
    };
  } catch {
    let header = null;
    if (typeof persistence?.stat === 'function') {
      header = (await persistence.stat(sessionId).catch(() => null))?.header || null;
    }
    return { events: [], isLive: false, header };
  } finally {
    if (handle && typeof handle.close === 'function') {
      try { await handle.close(); } catch { /* ignore close error */ }
    }
  }
}

function iterateLiveSessions(sessionsSvc) {
  if (!sessionsSvc) return [];
  try {
    const raw = typeof sessionsSvc.values === 'function'
      ? sessionsSvc.values()
      : (typeof sessionsSvc.list === 'function'
        ? sessionsSvc.list()
        : (typeof sessionsSvc.entries === 'function'
          ? sessionsSvc.entries()
          : (typeof sessionsSvc[Symbol.iterator] === 'function' ? sessionsSvc : null)));
    if (!raw || typeof raw[Symbol.iterator] !== 'function') return [];
    const out = [];
    for (const item of raw) {
      const sess = Array.isArray(item) ? item[1] : item;
      if (sess?.header?.id) out.push(sess);
    }
    return out;
  } catch {
    return [];
  }
}

export async function listCandidateMainSessions(ctx, {
  currentSessionId = '',
  currentCwd = '',
  lineageNodes = null,
  clientHints = [],
  limit = 40,
} = {}) {
  const sessionsSvc = readService(ctx, 'sessions');
  const persistence = readService(ctx, 'sessionPersistence');
  const wsIndex = buildWorkspaceRecordIndex(ctx);

  const resolvedCurrentCwd = currentCwd
    || (currentSessionId ? await resolveSessionCwdWithColdFallback(ctx, currentSessionId, { lineageNodes, clientHints }) : '')
    || '';
  const currentWsKey = computeWorkspaceKey(resolvedCurrentCwd);

  /** id -> candidate draft */
  const byId = new Map();
  const upsertDraft = (id, patch) => {
    const cleanId = String(id ?? '').trim();
    if (!cleanId) return;
    const prev = byId.get(cleanId) || { id: cleanId };
    byId.set(cleanId, { ...prev, ...patch });
  };

  if (currentSessionId) {
    upsertDraft(currentSessionId, { cwd: resolvedCurrentCwd });
  }

  for (const live of iterateLiveSessions(sessionsSvc)) {
    const h = live.header || {};
    if (h.origin === 'subagent' || h.parentSession || h.parentSessionId) continue;
    const rawTitle = String(live.title ?? h.title ?? '').trim();
    if (SIDECHAT_TITLE_PREFIX_RE.test(rawTitle)) continue;
    upsertDraft(h.id, {
      liveSession: live,
      header: h,
      cwd: h.cwd || '',
      title: rawTitle,
      createdAt: h.createdAt || '',
    });
  }

  if (lineageNodes && typeof lineageNodes.values === 'function') {
    for (const node of lineageNodes.values()) {
      if (!node?.id || node.origin === 'subagent' || node.isSidechat || node.parentSession || node.parentSessionId) continue;
      upsertDraft(node.id, {
        cwd: byId.get(node.id)?.cwd || node.cwd || '',
        title: byId.get(node.id)?.title || node.title || '',
        isTurnActive: byId.get(node.id)?.isTurnActive ?? Boolean(node.isTurnActive),
        turnCount: byId.get(node.id)?.turnCount || node.turnCount || 0,
        updatedAt: byId.get(node.id)?.updatedAt || node.updatedAt || '',
      });
    }
  }

  for (const [sid, rec] of wsIndex.bySessionId.entries()) {
    const wsPath = String(rec?.path ?? rec?.cwd ?? '').trim();
    upsertDraft(sid, { cwd: byId.get(sid)?.cwd || wsPath });
  }

  if (Array.isArray(clientHints)) {
    for (const hint of clientHints.slice(0, 60)) {
      if (!hint || typeof hint !== 'object') continue;
      if (hint.origin === 'subagent' || hint.parentId || hint.parentSession || hint.parentSessionId) continue;
      const rawTitle = String(hint.title ?? hint.displayTitle ?? '').trim();
      if (SIDECHAT_TITLE_PREFIX_RE.test(rawTitle)) continue;
      const sid = String(hint.id ?? '').trim();
      if (!sid) continue;
      const prev = byId.get(sid);
      upsertDraft(sid, {
        cwd: prev?.cwd || String(hint.cwd ?? '').trim(),
        title: prev?.title || rawTitle,
        hintRunning: Boolean(hint.running),
        updatedAt: prev?.updatedAt || String(hint.updatedAt ?? '').trim(),
        createdAt: prev?.createdAt || String(hint.createdAt ?? '').trim(),
      });
    }
  }

  // Hydrate cold session headers via sessionPersistence.stat (bounded to 36 to stay snappy)
  const coldIds = [...byId.values()]
    .filter(d => !d.liveSession && !d.header)
    .slice(0, 36)
    .map(d => d.id);

  if (coldIds.length > 0 && typeof persistence?.stat === 'function') {
    await Promise.all(coldIds.map(async (sid) => {
      try {
        const snap = await persistence.stat(sid);
        const h = snap?.header;
        if (!h) return;
        if (h.origin === 'subagent' || h.parentSession || h.parentSessionId) {
          byId.delete(sid);
          return;
        }
        const rawTitle = String(h.title ?? '').trim();
        if (SIDECHAT_TITLE_PREFIX_RE.test(rawTitle)) {
          byId.delete(sid);
          return;
        }
        const cur = byId.get(sid);
        if (cur) {
          cur.header = h;
          if (!cur.cwd && h.cwd) cur.cwd = h.cwd;
          if (!cur.title && rawTitle) cur.title = rawTitle;
          if (!cur.createdAt && h.createdAt) cur.createdAt = h.createdAt;
        }
      } catch {
        // Keep draft if it came from clientHints or currentSessionId.
      }
    }));
  }

  const results = [];
  for (const draft of byId.values()) {
    const events = draft.liveSession && typeof draft.liveSession.snapshotEvents === 'function'
      ? draft.liveSession.snapshotEvents()
      : [];
    if (events.length > 0 && detectSidechatEvents(events)) continue;

    const summary = events.length > 0 ? summarizeMainSessionEvents(events) : null;
    const modelRoute = events.length > 0 ? (collectSessionModelRoutes(events, 1)[0] || null) : null;
    const title = draft.title
      || (events.length > 0 ? extractTitleFromEvents(events) : '')
      || '';
    const wsMeta = resolveWorkspaceMetaFromIndex(wsIndex, { sessionId: draft.id, cwd: draft.cwd || '' });
    const isCurrent = draft.id === currentSessionId;
    const isSameWorkspace = isCurrent || Boolean(
      currentWsKey && wsMeta.workspaceKey && currentWsKey === wsMeta.workspaceKey,
    );

    results.push({
      id: draft.id,
      title,
      workspaceKey: wsMeta.workspaceKey,
      workspaceLabel: wsMeta.workspaceLabel,
      isCurrent,
      isSameWorkspace,
      isLive: Boolean(draft.liveSession),
      isTurnActive: summary ? summary.isTurnActive : Boolean(draft.isTurnActive || draft.hintRunning),
      turnCount: summary && summary.turnCount > 0 ? summary.turnCount : (draft.turnCount || 0),
      modelRoute,
      updatedAt: draft.updatedAt || draft.createdAt || '',
    });
  }

  results.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.isSameWorkspace !== b.isSameWorkspace) return a.isSameWorkspace ? -1 : 1;
    if (a.isTurnActive !== b.isTurnActive) return a.isTurnActive ? -1 : 1;
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  return results.slice(0, limit);
}

function sliceOwnSidechatEvents(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'session/end-seed' && ev.data?.inherited === true) {
      return events.slice(i + 1);
    }
  }
  return events;
}

const COLD_STAT_NEG_TTL_MS = 5 * 60_000;
const COLD_STAT_CACHE_LIMIT = 500;
const coldStatCacheByPersistence = new WeakMap();

function getColdStatCache(persistence) {
  let cache = coldStatCacheByPersistence.get(persistence);
  if (!cache) {
    cache = new Map();
    coldStatCacheByPersistence.set(persistence, cache);
  }
  return cache;
}

function setColdStatCache(cache, sid, entry) {
  if (cache.has(sid)) cache.delete(sid);
  cache.set(sid, entry);
  if (cache.size > COLD_STAT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export async function discoverColdSubtreeSessions(ctx, rootSessionIds = [], {
  knownIds = null,
  maxInspect = 36,
} = {}) {
  const rootSet = new Set(
    (Array.isArray(rootSessionIds) ? rootSessionIds : [])
      .map(id => String(id ?? '').trim())
      .filter(Boolean),
  );
  if (rootSet.size === 0) return [];

  const sessionsSvc = readService(ctx, 'sessions');
  const persistence = readService(ctx, 'sessionPersistence');
  const registry = readService(ctx, 'workspaceRegistry');
  if (!persistence || !registry) return [];

  const statCache = getColdStatCache(persistence);
  const now = Date.now();
  const effectiveMaxInspect = Math.max(maxInspect, rootSet.size * 24);
  const candidateIds = [];
  const seen = new Set();

  const extractSessionId = (item) => String(typeof item === 'string' ? item : (item?.id ?? item?.sessionId ?? '')).trim();
  const isCandidateEligible = (sid) => {
    if (!sid || rootSet.has(sid) || seen.has(sid)) return false;
    if (knownIds?.has?.(sid) || sessionsSvc?.get?.(sid)) return false;
    const cached = statCache.get(sid);
    if (cached && (now - cached.checkedAt) < COLD_STAT_NEG_TTL_MS) {
      if (cached.origin !== 'subagent' || !rootSet.has(cached.parentSession)) return false;
    }
    return true;
  };

  try {
    const regList = typeof registry.list === 'function' ? registry.list() : [];
    if (Array.isArray(regList)) {
      const prioritizedQueues = [];
      const secondaryQueues = [];

      for (const rec of regList) {
        const rawIds = rec?.sessions ?? rec?.sessionIds;
        const iter = Array.isArray(rawIds)
          ? rawIds
          : (rawIds && typeof rawIds[Symbol.iterator] === 'function' ? [...rawIds] : []);
        if (iter.length === 0) continue;

        let containsRoot = false;
        const revIds = [];
        for (let i = iter.length - 1; i >= 0; i -= 1) {
          const sid = extractSessionId(iter[i]);
          if (!sid) continue;
          if (rootSet.has(sid)) {
            containsRoot = true;
            continue;
          }
          revIds.push(sid);
        }
        if (revIds.length === 0) continue;
        if (containsRoot) prioritizedQueues.push(revIds);
        else secondaryQueues.push(revIds);
      }

      // Drain queues round-robin (prioritizing workspaces containing root sessions) so no workspace starves another.
      const drainRoundRobin = (queues) => {
        const cursors = queues.map(() => 0);
        while (candidateIds.length < effectiveMaxInspect) {
          let progressed = false;
          for (let qIdx = 0; qIdx < queues.length && candidateIds.length < effectiveMaxInspect; qIdx += 1) {
            const q = queues[qIdx];
            while (cursors[qIdx] < q.length) {
              const sid = q[cursors[qIdx]];
              cursors[qIdx] += 1;
              if (!isCandidateEligible(sid)) continue;
              seen.add(sid);
              candidateIds.push(sid);
              progressed = true;
              break;
            }
          }
          if (!progressed) break;
        }
      };

      drainRoundRobin(prioritizedQueues);
      drainRoundRobin(secondaryQueues);
    }
  } catch {
    return [];
  }

  if (candidateIds.length === 0) return [];

  const readParentId = (h) => String(h?.parentSession ?? h?.parentSessionId ?? h?.parentId ?? '').trim();

  const discovered = await Promise.all(candidateIds.map(async (sid) => {
    try {
      let header = null;
      if (typeof persistence.stat === 'function') {
        const snap = await persistence.stat(sid).catch(() => null);
        header = snap?.header || null;
        if (!header) {
          // Never fall through to full cold log reads when stat() yields no header.
          setColdStatCache(statCache, sid, { checkedAt: now, origin: 'missing', parentSession: '' });
          return null;
        }
        const parentSession = readParentId(header);
        const isSub = header.origin === 'subagent' || Boolean(parentSession);
        setColdStatCache(statCache, sid, {
          checkedAt: now,
          origin: isSub ? 'subagent' : String(header.origin || 'main'),
          parentSession,
        });
        if (!isSub || !rootSet.has(parentSession)) {
          return null;
        }
      }

      const { events, header: openHeader } = await readSessionEventsWithColdFallback(ctx, sid);
      const effHeader = header || openHeader;
      const parentSession = readParentId(effHeader);
      const isSub = Boolean(effHeader && (effHeader.origin === 'subagent' || parentSession));
      if (!isSub) {
        setColdStatCache(statCache, sid, {
          checkedAt: now,
          origin: String(effHeader?.origin || 'main'),
          parentSession,
        });
        return null;
      }
      setColdStatCache(statCache, sid, { checkedAt: now, origin: 'subagent', parentSession });
      if (!rootSet.has(parentSession)) return null;

      const rawTitle = String(effHeader.title ?? '').trim() || extractTitleFromEvents(events);
      const isSidechat = SIDECHAT_TITLE_PREFIX_RE.test(rawTitle) || detectSidechatEvents(events);
      const ownEvents = isSidechat ? sliceOwnSidechatEvents(events) : events;
      const summary = ownEvents.length > 0 ? summarizeMainSessionEvents(ownEvents) : null;

      return {
        id: sid,
        origin: 'subagent',
        parentSession,
        agentPreset: effHeader.agentPreset || (isSidechat ? 'sidechat' : 'subagent'),
        delegationDepth: Number(effHeader.delegationDepth) || 1,
        cwd: effHeader.cwd || '',
        isSidechat,
        title: isSidechat ? stripSidechatPrefix(rawTitle) : rawTitle,
        isTurnActive: Boolean(summary?.isTurnActive),
        turnCount: summary?.turnCount || 0,
        lastEndReason: summary?.lastEndReason || '',
        recentTools: summary?.recentTools?.slice(-5) || [],
        createdAt: effHeader.createdAt || '',
        updatedAt: effHeader.createdAt || '',
      };
    } catch {
      return null;
    }
  }));

  return discovered.filter(Boolean);
}

export async function extractMainSessionContextDigest(ctx, sessionId, {
  maxChars = 3200,
  includeWorkspaceBrief = true,
  signal,
} = {}) {
  if (!sessionId) return null;
  const [{ events, isLive, header }, rawCwd] = await Promise.all([
    readSessionEventsWithColdFallback(ctx, sessionId, { signal }),
    resolveSessionCwdWithColdFallback(ctx, sessionId, { signal }),
  ]);

  const effectiveCwd = rawCwd || header?.cwd || '';
  const wsMeta = resolveWorkspaceMeta(ctx, { sessionId, cwd: effectiveCwd });
  const summary = summarizeMainSessionEvents(events);
  const modelRoute = collectSessionModelRoutes(events, 1)[0] || null;
  const title = String(header?.title ?? '').trim() || extractTitleFromEvents(events) || '';

  const userPrompts = [];
  const assistantReplies = [];
  for (const ev of events) {
    if (!ev || (ev.type !== 'message/append' && ev.type !== 'response/message' && ev.type !== 'user/message')) {
      continue;
    }
    const msg = ev.data?.message ?? ev.data;
    const role = msg?.role || (ev.type === 'user/message' ? 'user' : '');
    const txt = extractEventLeadText(msg).trim();
    if (!txt) continue;
    if (role === 'user') {
      userPrompts.push(txt.replace(/\s+/g, ' ').slice(0, 260));
    } else if (role === 'assistant') {
      const clipped = txt.length > 900 ? `${txt.slice(0, 320)}\n...(省略)...\n${txt.slice(-540)}` : txt;
      assistantReplies.push(clipped);
    }
  }

  const wsBrief = includeWorkspaceBrief && effectiveCwd
    ? await buildWorkspaceBrief(effectiveCwd, [])
    : '';

  const digestParts = [
    `会话标识: [${wsMeta.workspaceLabel}] ${title || sessionId.slice(0, 8)} (${isLive ? '在线热会话' : '持久化冷会话'} · 累计 ${summary.turnCount} 轮)`,
    userPrompts.length > 0
      ? `近期用户需求:\n${userPrompts.slice(-4).map((u, idx) => `  ${idx + 1}. ${u}`).join('\n')}`
      : '',
    summary.recentTools.length > 0
      ? `近期工具轨迹: ${summary.recentTools.join(', ')}`
      : '',
    assistantReplies.length > 0
      ? `最近核心进展与结论:\n${assistantReplies.slice(-2).join('\n---\n')}`
      : '',
    wsBrief ? `所属工作区 [${wsMeta.workspaceLabel}] 快照:\n${wsBrief}` : '',
  ].filter(Boolean).join('\n\n').slice(0, maxChars);

  return {
    sessionId,
    cwd: effectiveCwd,
    title,
    workspaceKey: wsMeta.workspaceKey,
    workspaceLabel: wsMeta.workspaceLabel,
    isLive,
    isTurnActive: summary.isTurnActive,
    turnCount: summary.turnCount,
    lastEndReason: summary.lastEndReason,
    recentTools: summary.recentTools,
    modelRoute,
    digestText: digestParts,
  };
}
