import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readService } from '@local/dsh-better-shared/host';

const MAX_PLAN_REVISIONS = 20;
const MAX_WALKTHROUGHS = 30;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Resolve DSH home directory dynamically from env or user home.
 * @param {string} [overrideRoot]
 */
export function resolvePlanStoreDir(overrideRoot) {
  if (typeof overrideRoot === 'string' && overrideRoot.trim()) {
    return path.resolve(overrideRoot.trim());
  }
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  const dshHome = envHome ? path.resolve(envHome) : path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'better-plan', 'sessions');
}

/**
 * Validate sessionId strictly to prevent path traversal.
 * @param {unknown} sessionId
 */
export function normalizeSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  return SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * @param {string} sessionId
 */
export function createEmptySessionRecord(sessionId) {
  return {
    version: 1,
    sessionId,
    updatedAt: new Date().toISOString(),
    planCycles: [],
    walkthroughs: [],
  };
}

/**
 * @param {string} rootDir
 * @param {string} sessionId
 */
function resolveRecordPath(rootDir, sessionId) {
  const safeId = normalizeSafeSessionId(sessionId);
  if (!safeId) return null;
  const filePath = path.resolve(rootDir, `${safeId}.json`);
  const resolvedRoot = path.resolve(rootDir);
  if (path.dirname(filePath) !== resolvedRoot) return null;
  return filePath;
}

/**
 * Trim planCycles so total revisions stay bounded without losing active cycle.
 * @param {any[]} cycles
 */
function trimPlanCycles(cycles) {
  const list = Array.isArray(cycles) ? cycles : [];
  let total = list.reduce((acc, c) => acc + (Array.isArray(c?.revisions) ? c.revisions.length : 0), 0);
  const out = list.map(c => ({ ...c, revisions: Array.isArray(c?.revisions) ? c.revisions.slice() : [] }));
  while (total > MAX_PLAN_REVISIONS && out.length > 0) {
    const oldest = out[0];
    if (oldest.revisions.length > 1) {
      oldest.revisions.shift();
      total -= 1;
    } else if (out.length > 1) {
      total -= oldest.revisions.length;
      out.shift();
    } else {
      break;
    }
  }
  return out;
}

/**
 * Normalize parsed JSON record into a safe shape.
 * @param {any} raw
 * @param {string} sessionId
 */
function normalizeRecord(raw, sessionId) {
  const base = createEmptySessionRecord(sessionId);
  if (!raw || typeof raw !== 'object') return base;
  const cycles = Array.isArray(raw.planCycles) ? trimPlanCycles(raw.planCycles) : [];
  const walkthroughs = Array.isArray(raw.walkthroughs) ? raw.walkthroughs.slice(-MAX_WALKTHROUGHS) : [];
  return {
    version: 1,
    sessionId,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    planCycles: cycles,
    walkthroughs,
  };
}

/**
 * @param {any} session
 */
function isSessionMarkedArchived(session) {
  return Boolean(session?.archived === true || session?.header?.archived === true || session?.status === 'archived');
}

/**
 * Determine whether a persisted session has been deleted or archived.
 * Returns `true` only when authoritative runtime services explicitly confirm removal/archive.
 * @param {any} ctx
 * @param {string} sessionId
 */
export async function isSessionDeletedOrArchived(ctx, sessionId) {
  const sessions = readService(ctx, 'sessions');
  const live = sessions?.get?.(sessionId);
  if (live) return isSessionMarkedArchived(live);

  const persistence = readService(ctx, 'sessionPersistence');
  if (typeof persistence?.stat !== 'function') return false;
  try {
    const info = await persistence.stat(sessionId);
    if (!info) return true;
    return isSessionMarkedArchived(info);
  } catch (err) {
    return /** @type {any} */ (err)?.code === 'ENOENT';
  }
}

/**
 * Create a bounded per-session store backed by `<DSH_HOME>/better-plan/sessions/<sessionId>.json`.
 * @param {{ storeDir?: string }} [options]
 */
export function createPlanStore(options = {}) {
  const rootDir = resolvePlanStoreDir(options.storeDir);
  /** @type {Map<string, ReturnType<typeof createEmptySessionRecord>>} */
  const cache = new Map();
  /** @type {Map<string, Promise<void>>} */
  const writeQueue = new Map();

  /** @param {string} sessionId */
  async function load(sessionId) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return null;
    const cached = cache.get(safeId);
    if (cached) return cached;
    const filePath = resolveRecordPath(rootDir, safeId);
    if (!filePath) return null;
    try {
      const text = await readFile(filePath, 'utf8');
      const record = normalizeRecord(JSON.parse(text), safeId);
      cache.set(safeId, record);
      return record;
    } catch {
      const fresh = createEmptySessionRecord(safeId);
      cache.set(safeId, fresh);
      return fresh;
    }
  }

  /** @param {string} sessionId @param {ReturnType<typeof createEmptySessionRecord>} record */
  async function persistAtomic(sessionId, record) {
    const filePath = resolveRecordPath(rootDir, sessionId);
    if (!filePath) return;
    await mkdir(rootDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await rename(tmpPath, filePath);
  }

  /** @param {string} sessionId @param {ReturnType<typeof createEmptySessionRecord>} record */
  function save(sessionId, record) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return Promise.resolve();
    const normalized = normalizeRecord({ ...record, updatedAt: new Date().toISOString() }, safeId);
    cache.set(safeId, normalized);
    const prev = writeQueue.get(safeId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => persistAtomic(safeId, normalized));
    writeQueue.set(safeId, next);
    return next;
  }

  /** @param {string} sessionId */
  async function remove(sessionId) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return false;
    cache.delete(safeId);
    const pending = writeQueue.get(safeId);
    writeQueue.delete(safeId);
    if (pending) await pending.catch(() => undefined);
    const filePath = resolveRecordPath(rootDir, safeId);
    if (!filePath) return false;
    try {
      await rm(filePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** @param {any} ctx */
  async function pruneArchivedOrDeleted(ctx) {
    /** @type {string[]} */
    let names = [];
    try {
      names = await readdir(rootDir);
    } catch {
      return [];
    }
    /** @type {string[]} */
    const removed = [];
    for (const file of names) {
      if (!file.endsWith('.json')) continue;
      const sid = file.slice(0, -5);
      if (!normalizeSafeSessionId(sid)) continue;
      if (await isSessionDeletedOrArchived(ctx, sid)) {
        await remove(sid);
        removed.push(sid);
      }
    }
    return removed;
  }

  return { rootDir, load, save, remove, pruneArchivedOrDeleted };
}
