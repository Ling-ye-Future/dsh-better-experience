import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_DIFF_BYTES = 65_536;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024;
const MAX_STATUS_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_FILELIST_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const GIT_META_TTL_MS = 30_000;
const MAX_GIT_META_CACHE = 64;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const RACY_WINDOW_MS = 2_500;
const MAX_FAST_PATH_DIRTY_FILES = 100;
const MAX_RACY_HASH_BYTES = 512 * 1024;

const repoQueues = new Map();
const repoRootCache = new Map();
const gitIndexPathCache = new Map();
const lastSnapshotCache = new Map();
const SNAPSHOT_GIT_FLAGS = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'];
const treeText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function normalizePathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function setBoundedCache(map, key, value, maxEntries = MAX_GIT_META_CACHE) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  return Object.assign(
    new Error(typeof reason === 'string' && reason ? reason : 'Git operation aborted'),
    { name: 'AbortError', code: 'ABORT_ERR' },
  );
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

export function invalidateGitMetaCache(dirOrRoot) {
  if (!dirOrRoot) {
    repoRootCache.clear();
    gitIndexPathCache.clear();
    lastSnapshotCache.clear();
    return;
  }
  const key = normalizePathKey(dirOrRoot);
  repoRootCache.delete(key);
  gitIndexPathCache.delete(key);
  lastSnapshotCache.delete(key);
  for (const [k, entry] of repoRootCache.entries()) {
    if (normalizePathKey(entry.repoRoot) === key) {
      repoRootCache.delete(k);
    }
  }
}

export function resetCheckpointCaches() {
  invalidateGitMetaCache();
}

export function getPendingRepoQueueCount() {
  return repoQueues.size;
}

export function sanitizeSessionRefSegment(sessionId) {
  const cleaned = String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 64);
  return cleaned || 'default';
}

export function runGitRaw(args, {
  cwd,
  env,
  stdinText,
  timeoutMs = 15_000,
  maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
  signal,
} = {}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8', ...env },
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let totalStdout = 0;
    let totalStderr = 0;
    let stdoutTruncated = false;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch {}
      reject(createAbortError(signal?.reason));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch {}
      reject(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (maxStdoutBytes > 0 && totalStdout >= maxStdoutBytes) {
        stdoutTruncated = true;
        return;
      }
      if (maxStdoutBytes > 0 && totalStdout + buf.byteLength > maxStdoutBytes) {
        outChunks.push(buf.subarray(0, maxStdoutBytes - totalStdout));
        totalStdout = maxStdoutBytes;
        stdoutTruncated = true;
        return;
      }
      outChunks.push(buf);
      totalStdout += buf.byteLength;
    });
    child.stderr.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalStderr >= MAX_STDERR_BYTES) return;
      const slice = totalStderr + buf.byteLength > MAX_STDERR_BYTES
        ? buf.subarray(0, MAX_STDERR_BYTES - totalStderr)
        : buf;
      errChunks.push(slice);
      totalStderr += slice.byteLength;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code === 0) resolve({ stdout, stderr, truncated: stdoutTruncated });
      else reject(Object.assign(new Error(stderr || `git ${args[0]} exited with code ${code}`), { code, stderr, stdout, truncated: stdoutTruncated }));
    });

    if (stdinText !== undefined) {
      child.stdin.end(Buffer.from(String(stdinText), 'utf8'));
    } else {
      child.stdin.end();
    }
  });
}

function countTreeFiles(repoRoot, treeSha, { timeoutMs = 15_000, signal } = {}) {
  if (!treeSha || treeSha === EMPTY_TREE_SHA) return Promise.resolve(0);
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['ls-tree', '-r', '-z', '--name-only', treeSha], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8' },
      windowsHide: true,
    });
    let count = 0;
    const errChunks = [];
    let totalStderr = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch {}
      reject(createAbortError(signal?.reason));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch {}
      reject(new Error(`git ls-tree timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0) count += 1;
      }
    });
    child.stderr.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalStderr >= MAX_STDERR_BYTES) return;
      const slice = totalStderr + buf.byteLength > MAX_STDERR_BYTES
        ? buf.subarray(0, MAX_STDERR_BYTES - totalStderr)
        : buf;
      errChunks.push(slice);
      totalStderr += slice.byteLength;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve(count);
      else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        reject(Object.assign(new Error(stderr || `git ls-tree exited with code ${code}`), { code, stderr }));
      }
    });
    child.stdin.end();
  });
}

function enqueueRepoWrite(repoRoot, task, { signal } = {}) {
  const key = normalizePathKey(repoRoot);
  const prev = repoQueues.get(key) ?? Promise.resolve();
  const runTask = () => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }
    return task();
  };
  const next = prev.then(runTask, runTask);
  const settled = next.then(() => undefined, () => undefined);
  repoQueues.set(key, settled);
  settled.finally(() => {
    if (repoQueues.get(key) === settled) repoQueues.delete(key);
  });
  return next;
}

export async function resolveGitRepoRoot(cwd, { signal } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  if (signal?.aborted) throw createAbortError(signal.reason);
  const rawKey = normalizePathKey(cwd);
  const now = Date.now();
  const cached = repoRootCache.get(rawKey);
  if (cached && cached.expiresAt > now && existsSync(cached.repoRoot)) {
    return cached.repoRoot;
  }
  try {
    const cwdReal = await realpath(cwd);
    const realKey = normalizePathKey(cwdReal);
    const cachedReal = realKey !== rawKey ? repoRootCache.get(realKey) : null;
    if (cachedReal && cachedReal.expiresAt > now && existsSync(cachedReal.repoRoot)) {
      setBoundedCache(repoRootCache, rawKey, cachedReal);
      return cachedReal.repoRoot;
    }
    const { stdout } = await runGitRaw(['rev-parse', '--show-toplevel'], { cwd: cwdReal, signal });
    const topRaw = stdout.toString('utf8').trim();
    if (!topRaw) return null;
    const repoRoot = await realpath(topRaw);
    const entry = { repoRoot, expiresAt: Date.now() + GIT_META_TTL_MS };
    setBoundedCache(repoRootCache, rawKey, entry);
    setBoundedCache(repoRootCache, realKey, entry);
    setBoundedCache(repoRootCache, normalizePathKey(repoRoot), entry);
    return repoRoot;
  } catch (err) {
    if (isAbortError(err)) throw err;
    invalidateGitMetaCache(cwd);
    return null;
  }
}

async function resolveRealGitIndexFile(repoRoot, { signal } = {}) {
  const key = normalizePathKey(repoRoot);
  const now = Date.now();
  const cached = gitIndexPathCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.indexPath;
  }
  try {
    const { stdout } = await runGitRaw(['rev-parse', '--git-path', 'index'], { cwd: repoRoot, signal });
    const relOrAbs = stdout.toString('utf8').trim();
    const indexPath = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(repoRoot, relOrAbs);
    setBoundedCache(gitIndexPathCache, key, { indexPath, expiresAt: Date.now() + GIT_META_TTL_MS });
    return indexPath;
  } catch (err) {
    gitIndexPathCache.delete(key);
    throw err;
  }
}

function skipSpaces(str, count) {
  let idx = 0;
  for (let n = 0; n < count; n += 1) {
    const next = str.indexOf(' ', idx);
    if (next === -1) return -1;
    idx = next + 1;
  }
  return idx;
}

function parsePorcelainV2Status(stdout, truncated) {
  if (truncated) return null;
  const raw = stdout.toString('utf8');
  const tokens = raw.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();

  let headSha = '';
  const statusLines = [];
  const dirtyPaths = [];
  const dirtyPathSet = new Set();

  const addDirtyPath = (rel) => {
    if (!rel || dirtyPathSet.has(rel)) return;
    dirtyPathSet.add(rel);
    dirtyPaths.push(rel);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.startsWith('# branch.oid ')) {
      headSha = entry.slice('# branch.oid '.length);
    } else if (entry.startsWith('# ')) {
      continue;
    } else if (entry.startsWith('? ')) {
      statusLines.push(entry);
      addDirtyPath(entry.slice(2));
    } else if (entry.startsWith('1 ')) {
      const pathIdx = skipSpaces(entry, 8);
      if (pathIdx === -1) return null;
      statusLines.push(entry);
      addDirtyPath(entry.slice(pathIdx));
    } else if (entry.startsWith('2 ')) {
      const pathIdx = skipSpaces(entry, 9);
      if (pathIdx === -1 || i + 1 >= tokens.length) return null;
      statusLines.push(entry);
      addDirtyPath(entry.slice(pathIdx));
      i += 1;
      const origPath = tokens[i];
      statusLines.push(origPath);
      addDirtyPath(origPath);
    } else if (entry.startsWith('u ')) {
      const pathIdx = skipSpaces(entry, 10);
      if (pathIdx === -1) return null;
      statusLines.push(entry);
      addDirtyPath(entry.slice(pathIdx));
    } else {
      return null;
    }
  }

  return {
    headSha,
    statusText: statusLines.join('\0'),
    dirtyPaths,
  };
}

async function statDirtyFiles(repoRoot, dirtyPaths, capturedAt, prevFileStats) {
  if (dirtyPaths.length > MAX_FAST_PATH_DIRTY_FILES) return null;
  const entries = await Promise.all(dirtyPaths.map(async (rel) => {
    const abs = path.join(repoRoot, ...rel.split('/'));
    const info = await lstat(abs).catch((err) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!info) return [rel, { kind: 'missing' }];
    if (info.isSymbolicLink()) {
      const target = await readlink(abs);
      return [rel, { kind: 'symlink', target }];
    }
    if (!info.isFile()) return null;

    const prev = prevFileStats?.get(rel);
    const needsSha1 = Math.abs(capturedAt - info.mtimeMs) < RACY_WINDOW_MS || Boolean(prev?.sha1);
    let sha1 = null;
    if (needsSha1) {
      if (info.size > MAX_RACY_HASH_BYTES) return null;
      const buf = await readFile(abs);
      sha1 = createHash('sha1').update(buf).digest('hex');
    }
    return [rel, {
      kind: 'file',
      size: info.size,
      mode: info.mode,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      sha1,
    }];
  }));

  if (entries.some(e => e === null)) return null;
  return new Map(entries);
}

function fileStatEqual(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'missing') return true;
  if (a.kind === 'symlink') return a.target === b.target;
  if (a.size !== b.size || a.mode !== b.mode || a.mtimeMs !== b.mtimeMs || a.ctimeMs !== b.ctimeMs) {
    return false;
  }
  if (a.sha1 !== null || b.sha1 !== null) {
    return a.sha1 !== null && b.sha1 !== null && a.sha1 === b.sha1;
  }
  return true;
}

function fingerprintsEqual(prev, curr) {
  if (!prev || !curr) return false;
  if (prev.headSha !== curr.headSha || prev.statusText !== curr.statusText) return false;
  if (prev.fileStats.size !== curr.fileStats.size) return false;
  for (const [rel, prevStat] of prev.fileStats.entries()) {
    if (!fileStatEqual(prevStat, curr.fileStats.get(rel))) return false;
  }
  return true;
}

async function readWorkingTreeStatusFingerprint(repoRoot, prevFileStats, { signal } = {}) {
  try {
    const capturedAt = Date.now();
    const { stdout, truncated } = await runGitRaw(
      ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
      { cwd: repoRoot, signal, maxStdoutBytes: MAX_STATUS_STDOUT_BYTES },
    );
    const parsed = parsePorcelainV2Status(stdout, truncated);
    if (!parsed) return null;
    const fileStats = await statDirtyFiles(repoRoot, parsed.dirtyPaths, capturedAt, prevFileStats);
    if (!fileStats) return null;
    return {
      headSha: parsed.headSha,
      statusText: parsed.statusText,
      dirtyPaths: parsed.dirtyPaths,
      fileStats,
      capturedAt,
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    return null;
  }
}

/**
 * Captures the exact Git tree SHA of the current working directory (including untracked
 * non-ignored files) via a disposable GIT_INDEX_FILE, leaving the user's real .git/index
 * and HEAD completely untouched.
 */
export async function captureWorkingTreeState(repoRoot, { signal, includeFileCount = false } = {}) {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ckpt-idx-'));
  try {
    return await captureIndexTree(repoRoot, path.join(tmpDir, 'index'), {
      forRestore: false,
      includeFileCount,
      signal,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function captureIndexTree(repoRoot, tempIndex, optionsOrForRestore = false) {
  const {
    forRestore = false,
    includeFileCount = false,
    signal,
  } = typeof optionsOrForRestore === 'boolean'
    ? { forRestore: optionsOrForRestore }
    : (optionsOrForRestore || {});

  if (signal?.aborted) throw createAbortError(signal.reason);
  const realIndex = await resolveRealGitIndexFile(repoRoot, { signal });
  if (existsSync(realIndex)) await copyFile(realIndex, tempIndex);
  const options = { cwd: repoRoot, env: { GIT_INDEX_FILE: tempIndex }, signal };
  if (forRestore) {
    const { stdout } = await runGitRaw(['config', '--type=bool', '--get', 'core.sparseCheckout'], options)
      .catch(error => { if (error.code !== 1) throw error; return { stdout: Buffer.alloc(0) }; });
    if (stdout.toString().trim() === 'true') throw new Error('Sparse checkout is not supported by rewind');
    const staged = await runGitRaw(['ls-files', '-v', '-z'], { ...options, maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES });
    if (staged.truncated || staged.stdout.toString('latin1').split('\0').some(entry => /^[Sa-z] /.test(entry))) {
      throw new Error('Cannot verify the index for rewind (incomplete list, skipped or assume-unchanged files)');
    }
  }
  await runGitRaw([...SNAPSHOT_GIT_FLAGS, 'add', '-A'], options);
  const { stdout: treeOut } = await runGitRaw(['write-tree'], options);
  const treeSha = treeOut.toString('utf8').trim();
  const result = { treeSha };
  if (includeFileCount) {
    result.fileCount = await countTreeFiles(repoRoot, treeSha, { signal });
  }
  return result;
}

function refPrefixForSession(sessionId) {
  return `refs/dsh-checkpoints/${sanitizeSessionRefSegment(sessionId)}`;
}

function parseCheckpointRow(line) {
  const [refName, commitSha, treeSha, rawJson = ''] = line.split('\t');
  if (!refName || !commitSha || !treeSha) return null;
  let meta = {};
  try {
    meta = JSON.parse(rawJson);
  } catch {
    meta = {};
  }
  const fallbackId = refName.split('/').pop() || commitSha.slice(0, 8);
  return {
    id: typeof meta.id === 'string' && meta.id ? meta.id : fallbackId,
    refName,
    commitSha,
    treeSha,
    kind: meta.kind || 'manual',
    label: meta.label || '',
    createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : 0,
    fileCount: Number.isFinite(meta.fileCount) ? meta.fileCount : 0,
  };
}

export async function listCheckpoints(cwd, sessionId, { signal } = {}) {
  const repoRoot = await resolveGitRepoRoot(cwd, { signal });
  if (!repoRoot) return { available: false, reason: 'not-git-repo', checkpoints: [] };
  const prefix = refPrefixForSession(sessionId);
  const { stdout } = await runGitRaw([
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(tree)%09%(contents:lines=1)',
    `${prefix}/`,
  ], { cwd: repoRoot, signal });
  const rows = stdout
    .toString('utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(parseCheckpointRow)
    .filter(Boolean)
    .sort((a, b) => b.createdAt - a.createdAt || b.refName.localeCompare(a.refName));
  return { available: true, repoRoot, checkpoints: rows };
}

let seqCounter = 0;

async function createCheckpointInternal(repoRoot, sessionId, {
  kind = 'manual',
  label = '',
  maxCheckpoints = 25,
  dedupeIfUnchanged = true,
  signal,
} = {}, snapshot) {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const prefix = refPrefixForSession(sessionId);
  const listed = await listCheckpoints(repoRoot, sessionId, { signal });
  const existing = listed.checkpoints;
  const repoKey = normalizePathKey(repoRoot);

  let statusFp = null;
  if (!snapshot && dedupeIfUnchanged) {
    const cached = lastSnapshotCache.get(repoKey);
    statusFp = await readWorkingTreeStatusFingerprint(repoRoot, cached?.fileStats, { signal });
    if (existing.length > 0 && statusFp) {
      if (cached && cached.treeSha === existing[0].treeSha && fingerprintsEqual(cached, statusFp)) {
        return { created: false, unchanged: true, checkpoint: existing[0], checkpoints: existing };
      }
      if (statusFp.dirtyPaths.length === 0 && statusFp.headSha && statusFp.headSha !== '(initial)') {
        const headTree = await runGitRaw(['rev-parse', '--verify', '-q', `${statusFp.headSha}^{tree}`], {
          cwd: repoRoot,
          signal,
        }).then(r => r.stdout.toString('utf8').trim()).catch((err) => {
          if (isAbortError(err)) throw err;
          return '';
        });
        if (headTree && headTree === existing[0].treeSha) {
          setBoundedCache(lastSnapshotCache, repoKey, { ...statusFp, treeSha: existing[0].treeSha });
          return { created: false, unchanged: true, checkpoint: existing[0], checkpoints: existing };
        }
      }
    }
  }

  const snap = snapshot ?? await captureWorkingTreeState(repoRoot, { signal });
  const { treeSha } = snap;
  if (statusFp) {
    setBoundedCache(lastSnapshotCache, repoKey, { ...statusFp, treeSha });
  } else if (!snapshot) {
    lastSnapshotCache.delete(repoKey);
  }

  if (dedupeIfUnchanged && existing.length > 0 && existing[0].treeSha === treeSha) {
    return { created: false, unchanged: true, checkpoint: existing[0], checkpoints: existing };
  }

  const fileCount = Number.isFinite(snap.fileCount)
    ? snap.fileCount
    : await countTreeFiles(repoRoot, treeSha, { signal });

  const now = Date.now();
  seqCounter = (seqCounter + 1) % 10000;
  const id = `${now}-${String(seqCounter).padStart(4, '0')}`;
  const refName = `${prefix}/${id}`;
  const meta = {
    v: 1,
    id,
    kind,
    label: String(label || '').trim().slice(0, 200),
    createdAt: now,
    fileCount,
  };

  const { stdout: commitOut } = await runGitRaw(['commit-tree', treeSha], {
    cwd: repoRoot,
    signal,
    stdinText: JSON.stringify(meta) + '\n',
    env: {
      GIT_AUTHOR_NAME: 'DSH Checkpoint',
      GIT_AUTHOR_EMAIL: 'checkpoint@dsh.local',
      GIT_COMMITTER_NAME: 'DSH Checkpoint',
      GIT_COMMITTER_EMAIL: 'checkpoint@dsh.local',
    },
  });
  const commitSha = commitOut.toString('utf8').trim();
  await runGitRaw(['update-ref', refName, commitSha], { cwd: repoRoot, signal });

  const updated = [{ id, refName, commitSha, treeSha, kind: meta.kind, label: meta.label, createdAt: now, fileCount }, ...existing];
  const cap = Math.max(5, Math.min(100, Number(maxCheckpoints) || 25));
  if (updated.length > cap) {
    const stale = updated.splice(cap);
    for (const item of stale) {
      await runGitRaw(['update-ref', '-d', item.refName], { cwd: repoRoot, signal }).catch(() => {});
    }
  }
  return { created: true, unchanged: false, checkpoint: updated[0], checkpoints: updated };
}

export async function createCheckpoint(cwd, sessionId, options = {}) {
  const { signal } = options || {};
  if (signal?.aborted) throw createAbortError(signal.reason);
  const repoRoot = await resolveGitRepoRoot(cwd, { signal });
  if (!repoRoot) return { ok: false, error: 'not-git-repo' };
  const res = await enqueueRepoWrite(repoRoot, () => createCheckpointInternal(repoRoot, sessionId, options), { signal });
  return { ok: true, ...res };
}

function findTargetCheckpoint(checkpoints, targetRefOrId) {
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) return null;
  const query = String(targetRefOrId || 'latest').trim();
  if (!query || query === 'latest') {
    return checkpoints.find(c => c.kind !== 'safety') ?? checkpoints[0];
  }
  return checkpoints.find(c => c.id === query || c.refName === query || c.commitSha.startsWith(query)) ?? null;
}

export async function diffCheckpoint(cwd, sessionId, targetRefOrId) {
  const listed = await listCheckpoints(cwd, sessionId);
  if (!listed.available) return { ok: false, error: listed.reason };
  const target = findTargetCheckpoint(listed.checkpoints, targetRefOrId);
  if (!target) return { ok: false, error: 'checkpoint-not-found' };

  const { treeSha: curTreeSha } = await captureWorkingTreeState(listed.repoRoot);
  const workingTreeMatches = curTreeSha === target.treeSha;

  const { stdout: statusOut } = await runGitRaw([
    'diff-tree', '-r', '--name-status', '-M', target.treeSha, curTreeSha,
  ], { cwd: listed.repoRoot });
  const files = statusOut
    .toString('utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((row) => {
      const parts = row.split('\t');
      return { status: parts[0], path: parts[parts.length - 1] };
    });

  let diff = '';
  let truncated = false;
  if (!workingTreeMatches) {
    const { stdout: patchOut, truncated: rawTruncated } = await runGitRaw([
      'diff-tree', '-p', '-M', target.treeSha, curTreeSha,
    ], { cwd: listed.repoRoot });
    if (patchOut.byteLength > MAX_DIFF_BYTES || rawTruncated) {
      diff = patchOut.subarray(0, MAX_DIFF_BYTES).toString('utf8');
      truncated = true;
    } else {
      diff = patchOut.toString('utf8');
    }
  }

  return {
    ok: true,
    checkpoint: target,
    workingTreeMatches,
    files,
    diff,
    truncated,
  };
}

// Git paths are byte strings. Don't let a shortened or lossy list decide what can be changed.
export function parseRestoreTree({ stdout, truncated }) {
  if (truncated || (stdout.length && stdout.at(-1) !== 0)) throw new Error('Incomplete Git tree listing');
  const entries = new Map();
  if (!stdout.length) return entries;
  for (const record of treeText.decode(stdout).slice(0, -1).split('\0')) {
    const match = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(record);
    if (!match || (match[1] === '160000') !== (match[2] === 'commit') || entries.has(match[4])) {
      throw new Error('Invalid Git tree listing');
    }
    entries.set(match[4], { mode: match[1], oid: match[3] });
  }
  return entries;
}

// Git may replace a directory with a file even when the directory holds ignored data.
async function checkReplacedDirectory(absolute, prefix, current) {
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    const rel = prefix + '/' + entry.name;
    const before = current.get(rel);
    if (entry.isDirectory() && !before) {
      const child = path.join(absolute, entry.name);
      if (path.relative(child, await realpath(child)) !== '') throw new Error('Rewind would traverse a redirected path: ' + rel);
      await checkReplacedDirectory(child, rel, current);
    } else if (!(entry.isFile() && before?.mode.startsWith('100')) && !(entry.isSymbolicLink() && before?.mode === '120000')) {
      throw new Error('Rewind would overwrite a file outside the current snapshot: ' + rel);
    }
  }
}

async function checkRestorePath(repoRoot, rel, current, target) {
  const segments = rel.split('/');
  if (segments.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'
      || (process.platform === 'win32' && (/[<>:"\\|?*\x00-\x1f]/.test(part) || /[ .]$/.test(part))))) {
    throw new Error('Unsafe restore path: ' + rel);
  }
  let absolute = repoRoot;
  for (let i = 0; i < segments.length; i += 1) {
    absolute = path.join(absolute, segments[i]);
    const prefix = segments.slice(0, i + 1).join('/');
    const isLeaf = i === segments.length - 1;
    if (current.get(prefix)?.mode === '160000' || target.get(prefix)?.mode === '160000') {
      throw new Error('Rewind does not change submodules: ' + prefix);
    }
    const info = await lstat(absolute).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (!info) continue; // Still inspect the remaining Git tree entries.
    if (info.isSymbolicLink()) {
      if (isLeaf && current.get(prefix)?.mode === '120000') return; // Change the link itself, not its target.
      throw new Error('Rewind would traverse a linked path: ' + prefix);
    }
    if ((!info.isDirectory() && !info.isFile()) || path.relative(absolute, await realpath(absolute)) !== '') {
      throw new Error('Rewind would traverse a redirected or unsupported path: ' + prefix);
    }
    if (isLeaf) {
      if (info.isDirectory()) await checkReplacedDirectory(absolute, prefix, current);
      else if (!current.has(prefix)) throw new Error('Rewind would overwrite a file outside the current snapshot: ' + prefix);
    } else if (!info.isDirectory()) {
      if (current.get(prefix)?.mode.startsWith('100') && !target.has(prefix)) return; // Git replaces this file with a directory.
      throw new Error('A file blocks the restore path: ' + prefix);
    }
  }
}

export async function restoreCheckpoint(cwd, sessionId, targetRefOrId, { maxCheckpoints = 25, safetyLabel = 'Before rewind' } = {}) {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { ok: false, error: 'not-git-repo' };

  return enqueueRepoWrite(repoRoot, async () => {
    let safetyCheckpoint = null;
    let mayBePartial = false;
    let tmpDir;
    try {
      const { checkpoints } = await listCheckpoints(repoRoot, sessionId);
      const target = findTargetCheckpoint(checkpoints, targetRefOrId);
      if (!target) return { ok: false, error: 'checkpoint-not-found' };

      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ckpt-restore-'));
      const tempIndex = path.join(tmpDir, 'index');
      const snapshot = await captureIndexTree(repoRoot, tempIndex, true);
      if (snapshot.treeSha === target.treeSha) {
        return { ok: true, restored: target, safetyCheckpoint, removedCount: 0, checkpoints };
      }
      const readTree = async tree => parseRestoreTree(await runGitRaw(['ls-tree', '-r', '-z', tree], {
        cwd: repoRoot,
        maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES,
      }));
      const [current, wanted] = await Promise.all([readTree(snapshot.treeSha), readTree(target.treeSha)]);
      snapshot.fileCount = current.size;
      let removedCount = 0;
      for (const rel of new Set([...current.keys(), ...wanted.keys()])) {
        const before = current.get(rel);
        const after = wanted.get(rel);
        if (before?.mode === after?.mode && before?.oid === after?.oid) continue;
        await checkRestorePath(repoRoot, rel, current, wanted);
        if (!after) removedCount += 1;
      }
      const gitOptions = { cwd: repoRoot, env: { GIT_INDEX_FILE: tempIndex } };
      const mergeArgs = [...SNAPSHOT_GIT_FLAGS, 'read-tree', '-m', '-u', '--no-recurse-submodules', '--no-sparse-checkout'];
      const trees = [snapshot.treeSha, target.treeSha];
      await runGitRaw([...mergeArgs, '--dry-run', ...trees], gitOptions);
      const safety = await createCheckpointInternal(repoRoot, sessionId, {
        kind: 'safety', label: safetyLabel, maxCheckpoints, dedupeIfUnchanged: true,
      }, snapshot);
      safetyCheckpoint = safety.checkpoint;

      lastSnapshotCache.delete(normalizePathKey(repoRoot));
      mayBePartial = true;
      await runGitRaw([...mergeArgs, ...trees], gitOptions);
      const actual = await captureWorkingTreeState(repoRoot);
      if (actual.treeSha !== target.treeSha) throw new Error('Worktree verification did not match the target checkpoint');
      return { ok: true, restored: target, safetyCheckpoint, removedCount, checkpoints: safety.checkpoints };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: mayBePartial
          ? detail + '; the worktree may be partially restored. Safety checkpoint: ' + safetyCheckpoint.id
          : detail + '; rewind did not change worktree files',
        mayBePartial,
        safetyCheckpoint,
      };
    } finally {
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
