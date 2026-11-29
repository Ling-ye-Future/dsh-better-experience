import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const helperBytes = readFileSync(new URL('../remote/helper.py', import.meta.url));
const helper = helperBytes.toString('base64');
export const helperHash = createHash('sha256').update(helperBytes).digest('hex').slice(0, 16);
export const helperCachePath = `/tmp/.dsh-better-ssh-helper-${helperHash}.py`;
const boot = 'import base64,sys;exec(compile(base64.b64decode(sys.argv[1]),"<dsh-better-ssh>","exec"))';
const hostSessions = new WeakMap();
const frame = 'DSH_REMOTE_1\n';
const outputLimit = 2 * 1024 * 1024;
const fields = new Map(Object.entries({
  stat: [], list: [], read: ['offset', 'expectedVersion'], search: ['query', 'searchMode'],
  create: ['kind', 'operationId'], move: ['destination', 'expectedVersion', 'operationId'],
  trash: ['expectedVersion', 'operationId'], deletePermanent: ['expectedVersion', 'operationId'], restore: ['trashId', 'operationId'],
  prepareUpload: ['operationId', 'size', 'expectedVersion'],
  commitUpload: ['operationId', 'size', 'expectedVersion'],
  prepareDownload: ['operationId', 'maxBytes'], discardStage: ['operationId', 'stage'],
}));
const messages = {
  not_found: 'Remote file or directory not found', denied: 'Remote file access denied',
  invalid: 'Invalid remote file request', conflict: 'Remote file or operation changed',
  too_large: 'Remote file or response exceeds the limit', binary: 'Remote file is not UTF-8 text',
  unavailable: 'Remote file engine unavailable', timeout: 'Remote file operation timed out',
  cancelled: 'Remote file operation cancelled', unknown_outcome: 'Remote file operation outcome is unknown',
  cross_device: 'Remote file operation crosses filesystems',
};
function failure(code) {
  return Object.assign(new Error(messages[code]), { code });
}

export async function runRemote(ssh, alias, input, signal) {
  if (signal?.aborted) throw failure('cancelled');
  const action = input?.action;
  if (!fields.has(action) || typeof alias !== 'string' || !alias) throw failure('invalid');
  const allowed = fields.get(action);
  const request = { action };
  for (const key of Object.keys(input)) {
    if (key === 'action') continue;
    if (key !== 'root' && key !== 'path' && !allowed.includes(key)) throw failure('invalid');
    const value = input[key];
    if (typeof value === 'string' && value.length <= 4096 && value.isWellFormed()) request[key] = value;
    else if (Number.isSafeInteger(value)) request[key] = value;
    else throw failure('invalid');
  }
  if (typeof request.root !== 'string' || typeof request.path !== 'string') throw failure('invalid');
  const payload = Buffer.from(JSON.stringify(request));
  if (payload.length > 32 * 1024) throw failure('invalid');
  if (typeof ssh?.exec !== 'function') throw failure('unavailable');
  const mutates = allowed.includes('operationId');
  const uncertain = () => failure(mutates ? 'unknown_outcome' : 'unavailable');
  const encoded = payload.toString('base64');
  const bootstrapCommand = `python3 -I -B -c '${boot}' ${helper} ${encoded}`;
  const canCache = ssh?.apiVersion === 1;
  let sessionCache = null;
  if (canCache) {
    sessionCache = hostSessions.get(ssh);
    if (!sessionCache) {
      sessionCache = { ready: new Set(), disabled: new Set() };
      hostSessions.set(ssh, sessionCache);
    }
  }
  const useCached = Boolean(sessionCache && sessionCache.ready.has(alias) && !sessionCache.disabled.has(alias));
  let usedBootstrap = !useCached;
  let response;
  try {
    response = await ssh.exec(alias, useCached ? `python3 -I -B ${helperCachePath} ${encoded}` : bootstrapCommand, {
      signal, timeoutMs: 60_000,
    });
    if (useCached && !signal?.aborted && !response?.cancelled && !response?.timedOut && !response?.signal &&
        response?.exitCode !== 0 && response?.exitCode !== 126 && response?.exitCode !== 127 && !response?.stdout) {
      sessionCache.ready.delete(alias);
      usedBootstrap = true;
      response = await ssh.exec(alias, bootstrapCommand, { signal, timeoutMs: 60_000 });
    }
  } catch {
    if (signal?.aborted) throw failure('cancelled');
    throw uncertain();
  }
  if (signal?.aborted || response?.cancelled || response?.error === 'command cancelled by the caller') {
    throw failure('cancelled');
  }
  if (response?.timedOut) throw failure('timeout');
  if (response?.signal) throw uncertain();
  if (response?.exitCode === 126 || response?.exitCode === 127) throw failure('unavailable');
  const { stdout, exitCode, truncated } = response ?? {};
  if (truncated || typeof stdout !== 'string' || Buffer.byteLength(stdout) >= outputLimit) {
    if (mutates) throw uncertain();
    throw failure(truncated || typeof stdout === 'string' ? 'too_large' : 'unavailable');
  }
  if (exitCode !== 0 || !stdout.startsWith(frame) || !stdout.endsWith('\n')) throw uncertain();
  const body = stdout.slice(frame.length, -1);
  if (body.includes('\n')) throw uncertain();
  let reply;
  try { reply = JSON.parse(body); } catch { throw uncertain(); }
  if (sessionCache && usedBootstrap) {
    if (reply?.cached === false) sessionCache.disabled.add(alias);
    else sessionCache.ready.add(alias);
  }
  if (reply?.ok === true && reply.result && typeof reply.result === 'object' && !Array.isArray(reply.result)) {
    return reply.result;
  }
  if (reply?.ok === false && typeof reply.code === 'string' && Object.hasOwn(messages, reply.code)) {
    throw failure(reply.code);
  }
  throw uncertain();
}
