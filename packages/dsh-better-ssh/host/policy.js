import { createHash } from 'node:crypto';
import { createLinkCodec } from '../link-codec.js';

export const codec = createLinkCodec();
export const stageName = '.dsh-better-ssh';
export const maxTransfer = 100 * 1024 * 1024;
export const maxEdit = 1024 * 1024;
export const pathUnder = (root, path) => root === '/' || path === root || path.startsWith(root + '/');
export const failure = code => Object.assign(new Error(code), { code });
const actionKeys = new Map(Object.entries({
  stat: [], list: [], read: ['offset', 'expectedVersion'], search: ['query', 'searchMode'],
  create: ['kind', 'operationId'], move: ['destination', 'operationId', 'expectedVersion'],
  trash: ['operationId', 'expectedVersion'], deletePermanent: ['operationId', 'expectedVersion'], restore: ['operationId', 'trashId'],
  save: ['text', 'operationId', 'expectedVersion'],
}));
const operation = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const version = v => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\x00-\x1f\x7f]/u.test(v);
export const transferSize = n => Number.isSafeInteger(n) && n >= 0 && n <= maxTransfer;
export const operationId = id => typeof id === 'string' && operation.test(id);
export const sessionKey = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(id);
export const workspaceKey = key => typeof key === 'string' && key.length > 0 && key.length <= 1024 && key === key.trim() && !/[\x00-\x1f\x7f]/u.test(key);
export const aliasName = alias => codec.locator(alias, '/') !== null;
export const remoteTarget = (alias, path) => codec.locator(alias, path) !== null && !path.split('/').includes(stageName);

function normalizeAliasList(list, label) {
  if (!Array.isArray(list) || list.length > 128 || list.some(alias => !aliasName(alias))) {
    throw new Error(`Invalid SSH alias list in ${label}`);
  }
  return [...new Set(list)].sort();
}

export function normalizeWorkspaceHosts(raw = {}) {
  const map = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 256) {
    throw new Error('workspaceHosts must map workspace keys to lists of SSH aliases');
  }
  for (const [key, aliases] of Object.entries(raw)) {
    if (!workspaceKey(key)) throw new Error('Invalid workspace key in workspaceHosts');
    map.set(key, normalizeAliasList(aliases, 'workspaceHosts'));
  }
  return map;
}

export function normalizeSessionHosts(raw = {}) {
  const map = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 512) {
    throw new Error('sessionHosts must map session IDs to lists of SSH aliases');
  }
  for (const [id, aliases] of Object.entries(raw)) {
    if (!sessionKey(id)) throw new Error('Invalid session ID in sessionHosts');
    map.set(id, normalizeAliasList(aliases, 'sessionHosts'));
  }
  return map;
}

export function normalizeSessionExcludedHosts(raw = {}) {
  const map = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 512) {
    throw new Error('sessionExcludedHosts must map session IDs to lists of SSH aliases');
  }
  for (const [id, aliases] of Object.entries(raw)) {
    if (!sessionKey(id)) throw new Error('Invalid session ID in sessionExcludedHosts');
    map.set(id, normalizeAliasList(aliases, 'sessionExcludedHosts'));
  }
  return map;
}

export function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object') throw new Error('Invalid remote files configuration');
  const port = config.desktopLinkPort ?? codec.port;
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('desktopLinkPort must be an integer from 1024 to 65535');
  const roots = new Map();
  const raw = config.roots ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 128) throw new Error('roots must map SSH aliases to lists of absolute paths');
  for (const [alias, paths] of Object.entries(raw)) {
    if (!aliasName(alias) || !Array.isArray(paths) || paths.length > 64 || paths.some(path => !remoteTarget(alias, path))) {
      throw new Error('Invalid SSH alias or remote root in roots');
    }
    roots.set(alias, [...new Set(paths)].sort((a, b) => b.length - a.length));
  }
  const workspaceHosts = normalizeWorkspaceHosts(config.workspaceHosts ?? {});
  const sessionHosts = normalizeSessionHosts(config.sessionHosts ?? {});
  const sessionExcludedHosts = normalizeSessionExcludedHosts(config.sessionExcludedHosts ?? {});
  return { roots, port, workspaceHosts, sessionHosts, sessionExcludedHosts, accessPolicyValid: config.accessPolicyValid !== false };
}

export function effectiveHosts(config, scope) {
  if (!config || config.accessPolicyValid === false || !scope?.valid || !workspaceKey(scope.workspaceKey)) {
    return new Set();
  }
  const workspaceAllowed = config.workspaceHosts?.get(scope.workspaceKey) ?? [];
  if (!workspaceAllowed.length) return new Set();
  const ancestors = (Array.isArray(scope.lineageSessionIds) ? scope.lineageSessionIds : []).filter(sessionKey);
  const hasSelf = sessionKey(scope.sessionId);
  const allowed = new Set(workspaceAllowed);
  const intersect = list => {
    const set = new Set(list ?? []);
    for (const alias of allowed) {
      if (!set.has(alias)) allowed.delete(alias);
    }
  };
  if (ancestors.length === 0) {
    if (!hasSelf) return new Set();
    intersect(config.sessionHosts?.get(scope.sessionId));
  } else {
    for (const id of ancestors) intersect(config.sessionHosts?.get(id));
    if (hasSelf && config.sessionHosts?.has(scope.sessionId)) {
      intersect(config.sessionHosts.get(scope.sessionId));
    }
  }
  if (!allowed.size) return allowed;
  const legacyIds = [hasSelf ? scope.sessionId : null, ...ancestors].filter(Boolean);
  for (const id of legacyIds) {
    for (const alias of config.sessionExcludedHosts?.get(id) ?? []) allowed.delete(alias);
  }
  return allowed;
}

export function authorizeHost(config, scope, alias) {
  if (!aliasName(alias)) throw failure('invalid');
  if (!effectiveHosts(config, scope).has(alias)) throw failure('host_locked');
}

export function configuredHost(ssh, alias) {
  if (!ssh || ssh.apiVersion !== 1) throw failure('unavailable');
  if (!ssh.hosts.find(alias)) throw failure('not_found');
}

export function authorize(ssh, config, alias, path, root, scope) {
  if (!remoteTarget(alias, path) || (root !== undefined && !remoteTarget(alias, root))) throw failure('invalid');
  authorizeHost(config, scope, alias);
  const roots = config.roots.get(alias);
  const chosen = root === undefined ? roots?.find(candidate => pathUnder(candidate, path))
    : roots?.includes(root) && pathUnder(root, path) ? root : undefined;
  if (chosen === undefined) throw failure('denied');
  configuredHost(ssh, alias);
  return { alias, root: chosen, path };
}

export function parseOp(ssh, config, body, scope) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('invalid');
  const { sessionId, action, alias, root, path } = body;
  if (!sessionKey(sessionId)) throw failure('invalid');
  if (action === 'resolve') {
    if (Object.keys(body).some(key => !['sessionId', 'action', 'alias', 'path'].includes(key))) throw failure('invalid');
    return { sessionId, action, ...authorize(ssh, config, alias, path, undefined, scope) };
  }
  const extra = actionKeys.get(action);
  if (!extra || typeof root !== 'string' || Object.keys(body).some(key => !['sessionId', 'action', 'alias', 'root', 'path', ...extra].includes(key))) throw failure('invalid');
  const target = authorize(ssh, config, alias, path, root, scope);
  if (extra.includes('operationId') && (path === root || !operationId(body.operationId))) throw failure('invalid');
  if (extra.includes('expectedVersion') && (action !== 'read' || body.expectedVersion !== undefined) && !version(body.expectedVersion)) throw failure('invalid');
  switch (action) {
    case 'read':
      if (!Number.isSafeInteger(body.offset) || body.offset < 0) throw failure('invalid');
      break;
    case 'search':
      if (typeof body.query !== 'string' || body.query.length === 0 || body.query.length > 200 || /[\x00-\x1f\x7f]/u.test(body.query)
          || !['name', 'content'].includes(body.searchMode)) throw failure('invalid');
      break;
    case 'create':
      if (body.kind !== 'file' && body.kind !== 'dir') throw failure('invalid');
      break;
    case 'move':
      if (!remoteTarget(alias, body.destination) || !pathUnder(root, body.destination) || body.destination === root || body.destination === path) throw failure('invalid');
      break;
    case 'restore':
      if (typeof body.trashId !== 'string' || !/^[0-9a-f]{64}$/.test(body.trashId)) throw failure('invalid');
      break;
    case 'save':
      if (typeof body.text !== 'string' || body.text.includes('\x00') || !body.text.isWellFormed()) throw failure('invalid');
      if (Buffer.byteLength(body.text) > maxEdit) throw failure('too_large');
      break;
  }
  return { ...body, ...target };
}

export function parseTransfer(ssh, config, url, upload, scope) {
  const params = url.searchParams;
  const keys = ['sessionId', 'alias', 'root', 'path', ...(upload ? ['operationId', 'size'] : [])];
  if ([...params.keys()].length !== keys.length || keys.some(key => params.getAll(key).length !== 1)) throw failure('invalid');
  const sessionId = params.get('sessionId');
  if (!sessionKey(sessionId)) throw failure('invalid');
  const result = authorize(ssh, config, params.get('alias'), params.get('path'), params.get('root'), scope);
  if (result.path === result.root) throw failure('invalid');
  if (upload) {
    const rawSize = params.get('size');
    const size = Number(rawSize);
    if (!/^(?:0|[1-9][0-9]*)$/.test(rawSize)) throw failure('invalid');
    if (!transferSize(size)) throw failure('too_large');
    const id = params.get('operationId');
    if (!operationId(id)) throw failure('invalid');
    return { sessionId, ...result, operationId: id, size };
  }
  return { sessionId, ...result };
}

export function verifyStage(target, stage, id, remotePath) {
  const hex = createHash('sha256').update(id).digest('hex');
  if (remotePath !== (target.root === '/' ? '' : target.root) + '/' + stageName + '/' + stage + '-' + hex) throw failure('unavailable');
  return remotePath;
}

export const errorStatus = Object.freeze({
  invalid: 400, denied: 403, host_locked: 403, not_found: 404, conflict: 409, cross_device: 409, unknown_outcome: 409,
  too_large: 413, binary: 415, unsupported: 422, busy: 429, cancelled: 499, unavailable: 503, timeout: 504,
});
