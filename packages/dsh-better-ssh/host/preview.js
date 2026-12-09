import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { authorize, failure, operationId, remoteTarget, sessionKey } from './policy.js';
import { classifyPreview, preparePreviewFile } from './preview-core.js';

const maxCopies = 8;
const maxTotal = 96 * 1024 * 1024;
const unclaimed = 60_000;
const claimed = 30 * 60_000;
const runName = /^run-([1-9]\d*)-[a-z0-9]{6}$/i;
const sameKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function safeName(path, ext) {
  const name = path.split('/').at(-1);
  let stem = name.slice(0, name.lastIndexOf('.')).replace(/[<>:"\\|?*\x00-\x1f\x7f]/gu, '_').replace(/[ .]+$/u, '');
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(stem)) stem = '_' + stem;
  stem = Array.from(stem).slice(0, 80).join('');
  // Keep below typical POSIX filename limits even for multibyte names.
  while (Buffer.byteLength(stem) > 190) stem = Array.from(stem).slice(0, -1).join('');
  const suffix = String(ext).replace(/^\./, '');
  if (!/^[a-z0-9]{1,16}$/i.test(suffix)) throw failure('unsupported');
  return (stem || 'remote-preview') + '.' + suffix;
}

async function privateDirectory(dir) {
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) {
    throw failure('unavailable');
  }
}

async function cacheRoot(override) {
  if (override) return realpath(override);
  if (process.platform !== 'win32') return realpath(tmpdir());
  const userHome = await realpath(homedir());
  const local = await realpath(process.env.LOCALAPPDATA || join(userHome, 'AppData', 'Local'));
  const rel = relative(userHome, local);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw failure('unavailable');
  return local;
}

async function startCache(override) {
  const base = join(await cacheRoot(override), 'dsh-better-ssh-preview-v1');
  try { await mkdir(base, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await privateDirectory(base);
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const match = runName.exec(entry.name);
    if (!entry.isDirectory() || !match || alive(Number(match[1]))) continue;
    const stale = join(base, entry.name);
    try { await privateDirectory(stale); await remove(stale); } catch { /* do not follow unowned entries */ }
  }
  return mkdtemp(join(base, `run-${process.pid}-`));
}

function remove(dir) {
  return rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function createPreviewStore({ config, transfers, run, hasSession, resolveScope, cacheDirectory,
  isRichViewerActive = () => false, classify = classifyPreview, format = preparePreviewFile, clock = Date.now } = {}) {
  const copies = new Map();
  const pending = new Map();
  const cleanup = new Map();
  const stopped = new AbortController();
  let total = 0;
  // Lazily start preview cache dir & sweep timer on first preview request (zero startup FS/timer overhead).
  let rootPromise = null;
  let timer = null;
  function ensureCache() {
    if (!rootPromise) {
      rootPromise = startCache(cacheDirectory).catch(() => undefined);
    }
    if (!timer) {
      timer = setInterval(() => void sweep(), 20_000);
      timer.unref();
    }
    return rootPromise;
  }

  async function lookupScope(sessionId) {
    if (!resolveScope) return { valid: false, sessionId };
    const scope = typeof resolveScope === 'function' ? await resolveScope(sessionId) : await resolveScope.resolveSession(sessionId);
    if (!scope?.valid) return { valid: false, sessionId };
    if (hasSession && !(await hasSession(sessionId))) return { valid: false, sessionId };
    return scope;
  }

  function retire(item) {
    if (cleanup.has(item.previewId)) return cleanup.get(item.previewId);
    item.expiry = 0;
    const task = Promise.resolve().then(item.dispose).then(() => {
      if (copies.delete(item.previewId)) total -= item.bytes;
    }).catch(() => {}).finally(() => cleanup.delete(item.previewId));
    cleanup.set(item.previewId, task);
    return task;
  }

  async function sweep() {
    const now = clock();
    await Promise.all([...copies.values()].filter(item => item.expiry <= now).map(retire));
  }

  async function open(input, ssh, signal) {
    if (!sameKeys(input, ['sessionId', 'viewId', 'alias', 'path']) || !sessionKey(input.sessionId) || !operationId(input.viewId)) throw failure('invalid');
    if (!remoteTarget(input.alias, input.path)) throw failure('invalid');
    if (stopped.signal.aborted || signal.aborted) throw failure('cancelled');
    const scope = await lookupScope(input.sessionId);
    if (stopped.signal.aborted || signal.aborted) throw failure('cancelled');
    if (!scope.valid) throw failure('denied');
    const target = authorize(ssh, config, input.alias, input.path, undefined, scope);
    if (stopped.signal.aborted || signal.aborted) throw failure('cancelled');
    const kind = classify(target.path);
    const richViewerActive = Boolean(isRichViewerActive?.());
    const key = JSON.stringify([input.viewId, input.sessionId, target.alias, target.root, target.path, richViewerActive ? 'rich' : 'safe']);
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 2) throw failure('busy');
    const activeSignal = AbortSignal.any([signal, stopped.signal]);
    const task = prepare(key, input, ssh, target, kind, richViewerActive, activeSignal);
    pending.set(key, task);
    try { return await task; } finally { pending.delete(key); }
  }

  async function prepare(key, input, ssh, target, kind, richViewerActive, signal) {
    const root = await ensureCache();
    if (!root) throw failure('unavailable');
    const candidates = [...copies.values()].filter(item => item.expiry > clock() && item.key === key);
    if (candidates.length) {
      const attrs = await run(ssh, target.alias, { action: 'stat', root: target.root, path: target.path }, signal);
      if (attrs?.kind !== 'file' || typeof attrs.version !== 'string') throw failure('invalid');
      if (!Number.isSafeInteger(attrs.size) || attrs.size < 0 || attrs.size > kind.maxBytes) throw failure('too_large');
      if (signal.aborted) throw failure('cancelled');
      const currentScope = await lookupScope(input.sessionId);
      if (signal.aborted) throw failure('cancelled');
      authorize(ssh, config, target.alias, target.path, target.root, currentScope);
      const existing = candidates.find(item => item.expiry > clock() && item.version === attrs.version);
      if (existing) return result(existing);
    }
    await sweep();
    if (signal.aborted) throw failure('cancelled');
    if (copies.size >= maxCopies || total >= maxTotal) throw failure('busy');
    const previewId = randomUUID();
    const copy = await transfers.snapshot(ssh, target, signal, {
      maxBytes: kind.maxBytes, deferDiscard: true,
      async allocate({ size }) {
        if (copies.size >= maxCopies || total + size > maxTotal) throw failure('busy');
        const dir = join(root, previewId);
        await mkdir(dir, { mode: 0o700 });
        return { path: join(dir, safeName(target.path, kind.ext)), dispose: () => remove(dir) };
      },
    });
    let kept = false;
    try {
      // The no-follow remote snapshot is the source of both bytes and version.
      if (typeof copy.version !== 'string' || copy.version === '') throw failure('unavailable');
      await format(copy.path, kind, config.port, { richViewerActive, remoteTarget: target });
      if (signal.aborted) throw failure('cancelled');
      // Do not publish if the owner revoked the host or root during download.
      const currentScope = await lookupScope(input.sessionId);
      if (signal.aborted) throw failure('cancelled');
      authorize(ssh, config, target.alias, target.path, target.root, currentScope);
      const { size } = await stat(copy.path);
      if (size > kind.maxBytes) throw failure('too_large');
      if (copies.size >= maxCopies || total + size > maxTotal) throw failure('busy');
      if (process.platform !== 'win32') await chmod(copy.path, 0o400);
      if (signal.aborted) throw failure('cancelled');
      // The last await (chmod) may interleave with another preparation.
      if (copies.size >= maxCopies || total + size > maxTotal) throw failure('busy');
      const item = { key, previewId, localPath: copy.path, version: copy.version, bytes: size, dispose: copy.dispose,
        viewId: input.viewId, sessionId: input.sessionId, target, expiry: clock() + unclaimed, claimed: false };
      copies.set(previewId, item);
      total += size;
      kept = true;
      return result(item);
    } finally {
      copy.release();
      if (!kept) await copy.dispose();
    }
  }

  async function leases(input, ssh) {
    if (!sameKeys(input, ['viewId', 'leases']) || !operationId(input.viewId) ||
        !Array.isArray(input.leases) || input.leases.length > maxCopies * 2 || input.leases.some(req =>
          !sameKeys(req, ['sessionId', 'previewId', 'action']) || !sessionKey(req.sessionId) || !operationId(req.previewId) ||
          !['claim', 'keep', 'release'].includes(req.action))) throw failure('invalid');
    const active = new Set();
    for (const req of input.leases) {
      const item = copies.get(req.previewId);
      if (!item || item.sessionId !== req.sessionId || item.viewId !== input.viewId) continue;
      if (req.action === 'release' || item.expiry <= clock()) {
        await retire(item);
        active.delete(item.previewId);
        continue;
      }
      try {
        const currentScope = await lookupScope(req.sessionId);
        authorize(ssh, config, item.target.alias, item.target.path, item.target.root, currentScope);
      } catch { await retire(item); continue; }
      if (req.action === 'claim' || item.claimed) {
        item.claimed = true;
        item.expiry = clock() + claimed;
        active.add(item.previewId);
      }
    }
    return { active: [...active] };
  }

  return {
    open, leases,
    async close() {
      stopped.abort();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await Promise.allSettled(pending.values());
      await Promise.all([...copies.values()].map(retire));
      const root = rootPromise ? await rootPromise : undefined;
      if (root) await remove(root).catch(() => {});
    },
  };
}

const result = ({ previewId, localPath, version }) => ({ previewId, localPath, version });
