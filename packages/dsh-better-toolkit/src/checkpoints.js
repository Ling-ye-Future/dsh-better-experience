import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_DIFF_BYTES = 65_536;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024;
const MAX_FILELIST_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const repoQueues = new Map();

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
} = {}) {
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
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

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
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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

function enqueueRepoWrite(repoRoot, task) {
  const key = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot;
  const prev = repoQueues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  repoQueues.set(key, next.then(() => undefined, () => undefined));
  return next;
}

export async function resolveGitRepoRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  try {
    const cwdReal = await realpath(cwd);
    const { stdout } = await runGitRaw(['rev-parse', '--show-toplevel'], { cwd: cwdReal });
    const topRaw = stdout.toString('utf8').trim();
    if (!topRaw) return null;
    return await realpath(topRaw);
  } catch {
    return null;
  }
}

async function resolveRealGitIndexFile(repoRoot) {
  const { stdout } = await runGitRaw(['rev-parse', '--git-path', 'index'], { cwd: repoRoot });
  const relOrAbs = stdout.toString('utf8').trim();
  return path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(repoRoot, relOrAbs);
}

/**
 * Captures the exact Git tree SHA of the current working directory (including untracked
 * non-ignored files) via a disposable GIT_INDEX_FILE, leaving the user's real .git/index
 * and HEAD completely untouched.
 */
export async function captureWorkingTreeState(repoRoot) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ckpt-idx-'));
  const tempIndex = path.join(tmpDir, 'index');
  try {
    const realIndex = await resolveRealGitIndexFile(repoRoot);
    if (existsSync(realIndex)) {
      await copyFile(realIndex, tempIndex);
    }
    const idxEnv = { GIT_INDEX_FILE: tempIndex };
    const rawFlags = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'];
    try {
      await runGitRaw([...rawFlags, 'add', '-A'], { cwd: repoRoot, env: idxEnv });
    } catch {
      await runGitRaw([...rawFlags, 'add', '-A', '--ignore-errors'], { cwd: repoRoot, env: idxEnv });
    }
    const { stdout: treeOut } = await runGitRaw(['write-tree'], { cwd: repoRoot, env: idxEnv });
    const treeSha = treeOut.toString('utf8').trim();
    const { stdout: lsOut } = await runGitRaw(['ls-files', '-z'], {
      cwd: repoRoot,
      env: idxEnv,
      maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES,
    });
    const fileCount = lsOut.length === 0 ? 0 : lsOut.toString('utf8').split('\0').filter(Boolean).length;
    return { treeSha, fileCount };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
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

export async function listCheckpoints(cwd, sessionId) {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { available: false, reason: 'not-git-repo', checkpoints: [] };
  const prefix = refPrefixForSession(sessionId);
  const { stdout } = await runGitRaw([
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(tree)%09%(contents:lines=1)',
    `${prefix}/`,
  ], { cwd: repoRoot });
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
} = {}) {
  const prefix = refPrefixForSession(sessionId);
  const listed = await listCheckpoints(repoRoot, sessionId);
  const existing = listed.checkpoints;
  const { treeSha, fileCount } = await captureWorkingTreeState(repoRoot);

  if (dedupeIfUnchanged && existing.length > 0 && existing[0].treeSha === treeSha) {
    return { created: false, unchanged: true, checkpoint: existing[0], checkpoints: existing };
  }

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
    stdinText: JSON.stringify(meta) + '\n',
    env: {
      GIT_AUTHOR_NAME: 'DSH Checkpoint',
      GIT_AUTHOR_EMAIL: 'checkpoint@dsh.local',
      GIT_COMMITTER_NAME: 'DSH Checkpoint',
      GIT_COMMITTER_EMAIL: 'checkpoint@dsh.local',
    },
  });
  const commitSha = commitOut.toString('utf8').trim();
  await runGitRaw(['update-ref', refName, commitSha], { cwd: repoRoot });

  const updated = [{ id, refName, commitSha, treeSha, kind: meta.kind, label: meta.label, createdAt: now, fileCount }, ...existing];
  const cap = Math.max(5, Math.min(100, Number(maxCheckpoints) || 25));
  if (updated.length > cap) {
    const stale = updated.splice(cap);
    for (const item of stale) {
      await runGitRaw(['update-ref', '-d', item.refName], { cwd: repoRoot }).catch(() => {});
    }
  }
  return { created: true, unchanged: false, checkpoint: updated[0], checkpoints: updated };
}

export async function createCheckpoint(cwd, sessionId, options = {}) {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { ok: false, error: 'not-git-repo' };
  const res = await enqueueRepoWrite(repoRoot, () => createCheckpointInternal(repoRoot, sessionId, options));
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

function isSafeRepoRelativeFile(repoRoot, relPosixPath) {
  if (!relPosixPath || relPosixPath.includes('\0') || path.isAbsolute(relPosixPath)) return null;
  const resolved = path.resolve(repoRoot, ...relPosixPath.split('/'));
  const rel = path.relative(repoRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

async function pruneEmptyParents(fileAbsPath, repoRoot) {
  let dir = path.dirname(fileAbsPath);
  const normRoot = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot;
  while (dir && (process.platform === 'win32' ? dir.toLowerCase() : dir) !== normRoot) {
    try {
      const items = await readdir(dir);
      if (items.length > 0) break;
      await rmdir(dir);
      dir = path.dirname(dir);
    } catch {
      break;
    }
  }
}

export async function restoreCheckpoint(cwd, sessionId, targetRefOrId, { maxCheckpoints = 25, safetyLabel = 'Before rewind' } = {}) {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { ok: false, error: 'not-git-repo' };

  return enqueueRepoWrite(repoRoot, async () => {
    const listed = await listCheckpoints(repoRoot, sessionId);
    const target = findTargetCheckpoint(listed.checkpoints, targetRefOrId);
    if (!target) return { ok: false, error: 'checkpoint-not-found' };

    const { treeSha: curTreeSha } = await captureWorkingTreeState(repoRoot);
    let safetyCheckpoint = null;
    if (curTreeSha !== target.treeSha) {
      const safetyRes = await createCheckpointInternal(repoRoot, sessionId, {
        kind: 'safety',
        label: safetyLabel,
        maxCheckpoints,
        dedupeIfUnchanged: true,
      });
      safetyCheckpoint = safetyRes.checkpoint;
    }

    const { stdout: targetLsOut } = await runGitRaw(['ls-tree', '-r', '--name-only', '-z', target.treeSha], {
      cwd: repoRoot,
      maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES,
    });
    const targetFiles = new Set(targetLsOut.toString('utf8').split('\0').filter(Boolean));

    const { stdout: curLsOut } = await runGitRaw(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: repoRoot,
      maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES,
    });
    const currentCandidates = curLsOut.toString('utf8').split('\0').filter(Boolean);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ckpt-restore-'));
    const tempIndex = path.join(tmpDir, 'index');
    try {
      const idxEnv = { GIT_INDEX_FILE: tempIndex };
      await runGitRaw(['read-tree', target.treeSha], { cwd: repoRoot, env: idxEnv });
      await runGitRaw(['-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f'], { cwd: repoRoot, env: idxEnv });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    let removedCount = 0;
    for (const relPath of currentCandidates) {
      if (targetFiles.has(relPath)) continue;
      const absTarget = isSafeRepoRelativeFile(repoRoot, relPath);
      if (!absTarget) continue;
      try {
        await unlink(absTarget);
        removedCount += 1;
        await pruneEmptyParents(absTarget, repoRoot);
      } catch {
        // File already absent or directory — ignore safely.
      }
    }

    const refreshed = await listCheckpoints(repoRoot, sessionId);
    return {
      ok: true,
      restored: target,
      safetyCheckpoint,
      removedCount,
      checkpoints: refreshed.checkpoints,
    };
  });
}
