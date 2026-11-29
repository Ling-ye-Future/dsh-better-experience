import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_DIFF_BYTES = 65_536;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024;
const MAX_FILELIST_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const repoQueues = new Map();
const SNAPSHOT_GIT_FLAGS = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'];
const treeText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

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
  try {
    return await captureIndexTree(repoRoot, path.join(tmpDir, 'index'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function captureIndexTree(repoRoot, tempIndex, forRestore = false) {
  const realIndex = await resolveRealGitIndexFile(repoRoot);
  if (existsSync(realIndex)) await copyFile(realIndex, tempIndex);
  const options = { cwd: repoRoot, env: { GIT_INDEX_FILE: tempIndex } };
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
  const { stdout: lsOut } = await runGitRaw(['ls-files', '-z'], { ...options, maxStdoutBytes: MAX_FILELIST_STDOUT_BYTES });
  const fileCount = lsOut.length === 0 ? 0 : lsOut.toString('utf8').split('\0').filter(Boolean).length;
  return { treeSha, fileCount };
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
} = {}, snapshot) {
  const prefix = refPrefixForSession(sessionId);
  const listed = await listCheckpoints(repoRoot, sessionId);
  const existing = listed.checkpoints;
  const { treeSha, fileCount } = snapshot ?? await captureWorkingTreeState(repoRoot);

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
