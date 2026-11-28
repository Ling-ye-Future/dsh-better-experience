import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { failure, transferSize, verifyStage } from './policy.js';

export function createTransfers(run) {
  const active = new Set();
  const cleanup = new Set();
  const lock = (target, id) => {
    const key = JSON.stringify([target.alias, target.root, id]);
    if (active.has(key)) throw failure('conflict');
    if (active.size >= 2) throw failure('busy');
    active.add(key);
    return () => active.delete(key);
  };

  function rawCall(ssh, target, operationId, signal) {
    const { alias, root, path } = target;
    return (action, fields = {}, overrideSignal = signal) => run(ssh, alias, { action, root, path, operationId, ...fields }, overrideSignal);
  }

  async function discard(call, stage) {
    try { await call('discardStage', { stage }, AbortSignal.timeout(15000)); }
    catch { /* cancellation or disconnect can defer remote cleanup until next use */ }
  }

  async function upload(ssh, target, request, signal, text) {
    const { alias, operationId, expectedVersion } = target;
    const size = text === undefined ? target.size : Buffer.byteLength(text);
    const release = lock(target, operationId);
    const call = rawCall(ssh, target, operationId, signal);
    let dir;
    let staged = false;
    try {
      if (signal.aborted) throw failure('cancelled');
      dir = await mkdtemp(join(tmpdir(), 'dsh-better-ssh-'));
      const localPath = join(dir, 'upload');
      if (text !== undefined) {
        await writeFile(localPath, text, { flag: 'wx', mode: 0o600, signal });
      } else {
        const length = request.headers.get('content-length');
        if (length !== null && (length !== String(size))) throw failure('invalid');
        let bytes = 0;
        const counter = new Transform({ transform(chunk, _, cb) {
          bytes += chunk.length;
          cb(bytes > size ? failure('too_large') : null, chunk);
        } });
        const body = request.body ? Readable.fromWeb(request.body) : Readable.from([]);
        await pipeline(body, counter, createWriteStream(localPath, { flags: 'wx', mode: 0o600 }), { signal });
        if (bytes !== size) throw failure('invalid');
      }
      const fields = { size, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
      staged = true;
      let prepared;
      try { prepared = await call('prepareUpload', fields); }
      catch (error) {
        // A repeated operation may already have committed. Asking for the same
        // recorded commit returns its result without retransferring bytes.
        if (error?.code !== 'conflict') throw error;
        return await call('commitUpload', fields);
      }
      const remotePath = verifyStage(target, 'upload', operationId, prepared?.remotePath);
      if (signal.aborted) throw failure('cancelled');
      // dshSsh.upload currently has no AbortSignal. Wait for it before removing its staging files.
      const uploaded = await ssh.upload(alias, localPath, remotePath);
      if (signal.aborted) throw failure('cancelled');
      if (uploaded?.bytes !== size) throw failure('conflict');
      return await call('commitUpload', fields);
    } finally {
      try { await Promise.all([staged ? discard(call, 'upload') : undefined, removeLocal(dir)]); }
      finally { release(); }
    }
  }

  async function snapshot(ssh, target, signal, { maxBytes, allocate, deferDiscard = false } = {}) {
    const id = randomUUID();
    const unlock = lock(target, id);
    let discarded = true;
    let ownerDone = false;
    const release = () => { ownerDone = true; if (discarded) unlock(); };
    const call = rawCall(ssh, target, id, signal);
    let local;
    let staged = false;
    let ready = false;
    try {
      if (signal.aborted) throw failure('cancelled');
      staged = true;
      const prepared = await call('prepareDownload', maxBytes === undefined ? {} : { maxBytes });
      const remotePath = verifyStage(target, 'download', id, prepared?.remotePath);
      if (!transferSize(prepared.size) || (maxBytes !== undefined && prepared.size > maxBytes)) throw failure('too_large');
      if (signal.aborted) throw failure('cancelled');
      if (allocate) local = await allocate(prepared);
      else {
        const dir = await mkdtemp(join(tmpdir(), 'dsh-better-ssh-'));
        local = { path: join(dir, 'download'), dispose: () => removeLocal(dir) };
      }
      await (await open(local.path, 'wx', 0o600)).close();
      // The original SSH service only accepts a stable SFTP snapshot name.
      const outcome = await ssh.download(target.alias, remotePath, local.path);
      if (signal.aborted) throw failure('cancelled');
      if (outcome?.bytes !== prepared.size || (await stat(local.path)).size !== prepared.size) throw failure('conflict');
      ready = true;
      return { path: local.path, dispose: async () => { try { await local.dispose(); } finally { release(); } },
        release, size: prepared.size, version: prepared.version };
    } finally {
      if (staged && ready && deferDiscard) {
        // The validated local copy can be opened without waiting for SSH cleanup.
        // Hold the transfer slot until both cleanup and local preparation settle.
        discarded = false;
        const task = discard(call, 'download').finally(() => {
          cleanup.delete(task);
          discarded = true;
          if (ownerDone) unlock();
        });
        cleanup.add(task);
      } else {
        try { if (staged) await discard(call, 'download'); }
        finally { if (!ready) { try { await local?.dispose(); } finally { release(); } } }
      }
    }
  }

  async function download(ssh, target, signal) {
    const copy = await snapshot(ssh, target, signal);
    try {
      const filename = target.path.split('/').at(-1);
      const headerName = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      const stream = createReadStream(copy.path, { signal });
      const response = new Response(Readable.toWeb(stream), { headers: {
        'cache-control': 'private, no-store, no-transform', 'x-content-type-options': 'nosniff',
        'content-type': 'application/octet-stream', 'content-length': String(copy.size),
        'content-disposition': `attachment; filename="remote-file"; filename*=UTF-8''${headerName}`,
      } });
      void finished(stream, { cleanup: true }).catch(() => {}).then(copy.dispose).catch(() => {});
      return response;
    } catch (error) { await copy.dispose(); throw error; }
  }

  return { upload, download, snapshot, async drainCleanup() { await Promise.all([...cleanup]); } };
}

const removeLocal = dir => dir ? rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {}) : undefined;
