import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readService } from '@local/dsh-better-shared/host';

const MAX_PLAN_REVISIONS = 20;
const MAX_WALKTHROUGHS = 30;
const MAX_CACHE_SESSIONS = 128;
const RENAME_RETRY_BACKOFFS_MS = [25, 60];
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_MD_FILE_RE = /^[A-Za-z0-9._-]{1,128}\.md$/;

/**
 * Build metadata bullet lines for a walkthrough Markdown document.
 * @param {any} entry
 */
function buildWalkthroughMetaLines(entry) {
  const meta = [];
  if (Number.isSafeInteger(entry?.turn)) meta.push(`- **Turn**: #${entry.turn}`);
  if (typeof entry?.createdAt === 'string' && entry.createdAt) meta.push(`- **Recorded**: ${entry.createdAt}`);
  if (Number.isFinite(entry?.durationMs) && entry.durationMs > 0) {
    meta.push(`- **Duration**: ${(entry.durationMs / 1000).toFixed(1)}s`);
  }
  if (entry?.planRef?.title) {
    meta.push(`- **Linked Plan**: ${entry.planRef.title} (v${entry.planRef.rev ?? 1})`);
  }
  return meta;
}

/**
 * Append changed files and command verification sections to Markdown lines.
 * @param {string[]} lines
 * @param {any} entry
 */
function appendWalkthroughFactSections(lines, entry) {
  if (Array.isArray(entry?.files) && entry.files.length > 0) {
    lines.push('## Changed Files');
    for (const f of entry.files) {
      lines.push(`- \`[${f.action}]\` \`${f.path}\``);
    }
    lines.push('');
  }
  if (Array.isArray(entry?.commands) && entry.commands.length > 0) {
    lines.push('## Commands & Verification');
    for (const c of entry.commands) {
      lines.push(`- ${c.ok === null ? 'UNVERIFIED' : c.ok === false ? 'FAILED' : 'OK'}: \`${c.command}\``);
    }
    lines.push('');
  }
}

/**
 * Render a walkthrough entry into a human-readable standalone Markdown document.
 * @param {any} entry
 */
export function formatWalkthroughMarkdown(entry) {
  const title = String(entry?.title || `Turn #${entry?.turn ?? 1} Work Summary`).trim();
  const lines = [`# ${title}`, ''];
  const meta = buildWalkthroughMetaLines(entry);
  if (meta.length > 0) lines.push(...meta, '');
  appendWalkthroughFactSections(lines, entry);
  const body = typeof entry?.summaryMarkdown === 'string' ? entry.summaryMarkdown.trim() : '';
  if (body) {
    lines.push('## Summary', '', body, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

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
 * @param {string} rootDir
 * @param {string} sessionId
 */
function resolveSessionMarkdownDir(rootDir, sessionId) {
  const safeId = normalizeSafeSessionId(sessionId);
  if (!safeId) return null;
  const dirPath = path.resolve(rootDir, safeId);
  const resolvedRoot = path.resolve(rootDir);
  if (path.dirname(dirPath) !== resolvedRoot) return null;
  return dirPath;
}

/**
 * Assign deterministic safe Markdown filenames to walkthrough entries.
 * @param {any[]} walkthroughs
 */
function assignWalkthroughFilenames(walkthroughs) {
  /** @type {Set<string>} */
  const used = new Set();
  return walkthroughs.map((entry, idx) => {
    const existing = typeof entry?.markdownFile === 'string' ? entry.markdownFile.trim() : '';
    if (existing && SAFE_MD_FILE_RE.test(existing) && !used.has(existing)) {
      used.add(existing);
      return entry;
    }
    const turnNum = Number.isSafeInteger(entry?.turn) && entry.turn > 0 ? entry.turn : idx + 1;
    let candidate = `turn-${turnNum}.md`;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `turn-${turnNum}-${suffix}.md`;
      suffix += 1;
    }
    used.add(candidate);
    return { ...entry, markdownFile: candidate };
  });
}

/**
 * Keep only the latest plan revision per cycle (discarding superseded drafts) and cap total cycles.
 * @param {any[]} cycles
 */
function trimPlanCycles(cycles) {
  const list = Array.isArray(cycles) ? cycles : [];
  const out = list.map(c => ({
    ...c,
    revisions: Array.isArray(c?.revisions) && c.revisions.length > 0 ? c.revisions.slice(-1) : [],
  }));
  return out.length > MAX_PLAN_REVISIONS ? out.slice(-MAX_PLAN_REVISIONS) : out;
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
  const walkthroughs = Array.isArray(raw.walkthroughs)
    ? assignWalkthroughFilenames(raw.walkthroughs.slice(-MAX_WALKTHROUGHS))
    : [];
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
 * Compute a short content digest for incremental walkthrough Markdown persistence.
 * @param {string} content
 */
function digestText(content) {
  return createHash('sha1').update(content).digest('hex');
}

/**
 * Rename with bounded retries for transient Windows EPERM/EACCES file locks.
 * @param {string} tmpPath
 * @param {string} filePath
 */
async function renameWithRetry(tmpPath, filePath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      const retryable = code === 'EPERM' || code === 'EACCES';
      if (!retryable || attempt >= RENAME_RETRY_BACKOFFS_MS.length) throw err;
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_BACKOFFS_MS[attempt]));
    }
  }
}

/**
 * Atomically write text via a unique temp file with cleanup and Windows rename retry.
 * @param {string} filePath
 * @param {string} content
 */
async function writeAtomicFile(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const suffix = randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
  try {
    await writeFile(tmpPath, content, 'utf8');
    await renameWithRetry(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Build filename -> markdown content map for a session's walkthroughs.
 * @param {any[]} list
 */
function buildWalkthroughContentMap(list) {
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const entry of list) {
    const fileName = typeof entry?.markdownFile === 'string' && SAFE_MD_FILE_RE.test(entry.markdownFile)
      ? entry.markdownFile
      : null;
    if (!fileName) continue;
    files.set(fileName, formatWalkthroughMarkdown(entry));
  }
  const latest = list.at(-1);
  if (latest) {
    files.set('walkthrough.md', formatWalkthroughMarkdown(latest));
  }
  return files;
}

/**
 * Remove stale `.md` files in a walkthrough directory that are no longer active.
 * @param {string} mdDir
 * @param {Set<string>} activeFiles
 */
async function pruneStaleMarkdownFiles(mdDir, activeFiles) {
  try {
    const existing = await readdir(mdDir);
    for (const name of existing) {
      if (name.endsWith('.md') && !activeFiles.has(name)) {
        await rm(path.join(mdDir, name), { force: true }).catch(() => undefined);
      }
    }
  } catch {
    // Ignore transient directory listing failure.
  }
}

/**
 * Create a bounded per-session store backed by `<DSH_HOME>/better-plan/sessions/<sessionId>.json`.
 * @param {{ storeDir?: string, maxCacheSessions?: number }} [options]
 */
export function createPlanStore(options = {}) {
  const rootDir = resolvePlanStoreDir(options.storeDir);
  const maxCache = Number.isInteger(options.maxCacheSessions) && /** @type {number} */ (options.maxCacheSessions) > 0
    ? /** @type {number} */ (options.maxCacheSessions)
    : MAX_CACHE_SESSIONS;
  /** @type {Map<string, ReturnType<typeof createEmptySessionRecord>>} */
  const cache = new Map();
  /** @type {Map<string, Promise<void>>} */
  const writeQueue = new Map();
  /** @type {Map<string, Promise<void>>} */
  const sessionLocks = new Map();
  /** @type {Map<string, Map<string, string>>} */
  const walkthroughDigests = new Map();

  /** @param {string} safeId @param {ReturnType<typeof createEmptySessionRecord>} record */
  function setCached(safeId, record) {
    if (cache.has(safeId)) cache.delete(safeId);
    cache.set(safeId, record);
    while (cache.size > maxCache) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      walkthroughDigests.delete(oldest);
    }
  }

  /**
   * Serialize async load-mutate-save sequences for a single session.
   * @template T
   * @param {string} sessionId
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  function withSessionLock(sessionId, fn) {
    const safeId = normalizeSafeSessionId(sessionId) ?? (typeof sessionId === 'string' ? sessionId.trim() : '');
    if (!safeId) return Promise.resolve().then(fn);
    const prev = sessionLocks.get(safeId) ?? Promise.resolve();
    /** @type {Promise<T>} */
    let run;
    run = prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        if (sessionLocks.get(safeId) === run) sessionLocks.delete(safeId);
      });
    sessionLocks.set(safeId, /** @type {Promise<any>} */ (run));
    return run;
  }

  /** @param {string} sessionId */
  async function load(sessionId) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return null;
    const cached = cache.get(safeId);
    if (cached) {
      setCached(safeId, cached);
      return cached;
    }
    const filePath = resolveRecordPath(rootDir, safeId);
    if (!filePath) return null;
    try {
      const text = await readFile(filePath, 'utf8');
      const record = normalizeRecord(JSON.parse(text), safeId);
      setCached(safeId, record);
      return record;
    } catch {
      const fresh = createEmptySessionRecord(safeId);
      setCached(safeId, fresh);
      return fresh;
    }
  }

  /** @param {string} sessionId @param {ReturnType<typeof createEmptySessionRecord>} record */
  async function persistWalkthroughFiles(sessionId, record) {
    const mdDir = resolveSessionMarkdownDir(rootDir, sessionId);
    if (!mdDir) return;
    const list = Array.isArray(record.walkthroughs) ? record.walkthroughs : [];
    if (list.length === 0) {
      walkthroughDigests.delete(sessionId);
      await rm(mdDir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await mkdir(mdDir, { recursive: true });
    const prevDigests = walkthroughDigests.get(sessionId);
    const contentMap = buildWalkthroughContentMap(list);
    /** @type {Map<string, string>} */
    const nextDigests = new Map();
    let fileSetChanged = !prevDigests || prevDigests.size !== contentMap.size;
    for (const [fileName, mdText] of contentMap) {
      const hash = digestText(mdText);
      nextDigests.set(fileName, hash);
      if (!prevDigests?.has(fileName)) fileSetChanged = true;
      if (prevDigests?.get(fileName) !== hash) {
        await writeAtomicFile(path.join(mdDir, fileName), mdText);
      }
    }
    walkthroughDigests.set(sessionId, nextDigests);
    if (fileSetChanged) {
      await pruneStaleMarkdownFiles(mdDir, new Set(contentMap.keys()));
    }
  }

  /** @param {string} sessionId @param {ReturnType<typeof createEmptySessionRecord>} record */
  async function persistAtomic(sessionId, record) {
    const filePath = resolveRecordPath(rootDir, sessionId);
    if (!filePath) return;
    await writeAtomicFile(filePath, `${JSON.stringify(record, null, 2)}\n`);
    await persistWalkthroughFiles(sessionId, record);
  }

  /** @param {string} sessionId @param {ReturnType<typeof createEmptySessionRecord>} record */
  function save(sessionId, record) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return Promise.resolve();
    const normalized = normalizeRecord({ ...record, updatedAt: new Date().toISOString() }, safeId);
    setCached(safeId, normalized);
    const prev = writeQueue.get(safeId) ?? Promise.resolve();
    /** @type {Promise<void>} */
    let next;
    next = prev
      .catch(() => undefined)
      .then(() => persistAtomic(safeId, normalized))
      .finally(() => {
        if (writeQueue.get(safeId) === next) writeQueue.delete(safeId);
      });
    writeQueue.set(safeId, next);
    return next;
  }

  /** @param {string} sessionId */
  async function remove(sessionId) {
    const safeId = normalizeSafeSessionId(sessionId);
    if (!safeId) return false;
    cache.delete(safeId);
    walkthroughDigests.delete(safeId);
    const pending = writeQueue.get(safeId);
    writeQueue.delete(safeId);
    if (pending) await pending.catch(() => undefined);
    const filePath = resolveRecordPath(rootDir, safeId);
    const mdDir = resolveSessionMarkdownDir(rootDir, safeId);
    if (!filePath) return false;
    try {
      await rm(filePath, { force: true });
      if (mdDir) await rm(mdDir, { recursive: true, force: true });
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
    /** @type {Set<string>} */
    const candidateIds = new Set();
    for (const entry of names) {
      const sid = entry.endsWith('.json') ? entry.slice(0, -5) : entry;
      if (normalizeSafeSessionId(sid)) candidateIds.add(sid);
    }
    /** @type {string[]} */
    const removed = [];
    for (const sid of candidateIds) {
      if (await isSessionDeletedOrArchived(ctx, sid)) {
        await remove(sid);
        removed.push(sid);
      }
    }
    return removed;
  }

  return {
    rootDir,
    load,
    save,
    remove,
    pruneArchivedOrDeleted,
    withSessionLock,
    cacheSize: () => cache.size,
    pendingWriteCount: () => writeQueue.size,
  };
}
