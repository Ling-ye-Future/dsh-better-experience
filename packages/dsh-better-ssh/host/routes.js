import { aliasName, effectiveHosts, errorStatus, failure, parseOp, parseTransfer, sessionKey } from './policy.js';
import { createTransfers } from './transfers.js';
import { createPreviewStore } from './preview.js';

const api = '/api/dsh-better-ssh/v1';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: {
  'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff',
} });
const maxJson = 7 * 1024 * 1024; // worst-case JSON escaping for a 1 MiB text document + locator

async function readJson(request, signal, limit = maxJson) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw failure('invalid');
  if (Number(request.headers.get('content-length')) > limit) throw failure('too_large');
  if (!request.body) throw failure('invalid');
  const reader = request.body.getReader();
  const chunks = [];
  let read = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) throw failure('cancelled');
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted) throw failure('cancelled');
      if (chunk.done) break;
      read += chunk.value.byteLength;
      if (read > limit) throw failure('too_large');
      chunks.push(chunk.value);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw failure('invalid'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export function createRoutes({ config, getSsh, bridge, inbox, run, hasSession, resolveScope, cacheDirectory, isRichViewerActive, entryId }) {
  const controller = new AbortController();
  const transfers = createTransfers(run);
  const previews = createPreviewStore({ config, transfers, run, hasSession, resolveScope, cacheDirectory, isRichViewerActive });
  const consuming = new Set();

  async function lookupSessionScope(sessionId) {
    if (!sessionKey(sessionId) || !resolveScope) return { valid: false, sessionId };
    const scope = typeof resolveScope === 'function' ? await resolveScope(sessionId) : await resolveScope.resolveSession(sessionId);
    if (!scope?.valid) return { valid: false, sessionId };
    if (hasSession && !(await hasSession(sessionId))) return { valid: false, sessionId };
    return scope;
  }

  const route = (path, methods, requestBody, handle) => ({
    path: api + '/' + path, methods, requestBody,
    async fetch(request) {
      const signal = AbortSignal.any([controller.signal, request.signal]);
      if (signal.aborted) return json({ ok: false, code: 'cancelled' }, 499);
      const url = new URL(request.url);
      const ssh = getSsh();
      try { return await handle(request, url, signal, ssh); }
      catch (error) {
        const code = typeof error?.code === 'string' && Object.hasOwn(errorStatus, error.code)
          ? error.code : signal.aborted ? 'cancelled' : 'unavailable';
        return json({ ok: false, code }, errorStatus[code]);
      }
    },
  });

  return {
    async close() {
      controller.abort();
      try { await previews.close(); }
      finally { await transfers.drainCleanup(); }
    },
    routes: [
      route('preview/open', ['POST'], 'buffered', async (request, _url, signal, ssh) => {
        const input = await readJson(request, signal, 32 * 1024);
        return json({ ok: true, result: await previews.open(input, ssh, signal) });
      }),
      route('preview/leases', ['POST'], 'buffered', async (request, _url, signal, ssh) => {
        const input = await readJson(request, signal, 16 * 1024);
        return json({ ok: true, result: await previews.leases(input, ssh) });
      }),
      route('config', ['GET'], 'buffered', async (_request, url, _signal, ssh) => {
        const sessionIds = url.searchParams.getAll('sessionId');
        if (sessionIds.length > 1 || [...url.searchParams.keys()].some(key => key !== 'sessionId')) throw failure('invalid');
        const sessionId = sessionIds[0];
        if (sessionId !== undefined && !sessionKey(sessionId)) throw failure('invalid');
        const available = ssh?.apiVersion === 1;
        const allAliases = available ? [...new Set(ssh.hosts.list().map(entry => entry?.alias).filter(aliasName))].sort() : [];
        const entryMeta = typeof entryId === 'string' && entryId ? { entryId } : {};
        if (sessionId === undefined) {
          return json({ ...entryMeta, desktopLinkPort: config.port, bridgeAvailable: bridge.active, available, hosts: [], access: null });
        }
        const scope = await lookupSessionScope(sessionId);
        const policyValid = config.accessPolicyValid !== false;
        const allowed = effectiveHosts(config, scope);
        const workspaceAllowed = scope.valid && policyValid ? (config.workspaceHosts.get(scope.workspaceKey) ?? []) : [];
        const sessionAllowed = scope.valid && policyValid ? (config.sessionHosts?.get(scope.sessionId) ?? []) : [];
        const effectiveList = allAliases.filter(alias => allowed.has(alias));
        const hosts = effectiveList.map(alias => ({ alias, roots: config.roots.get(alias) ?? [] }));
        return json({
          ...entryMeta,
          desktopLinkPort: config.port,
          bridgeAvailable: bridge.active,
          available,
          hosts,
          access: {
            sessionId,
            valid: scope.valid,
            workspaceKey: scope.valid ? scope.workspaceKey : null,
            workspaceLabel: scope.valid ? scope.workspaceLabel : null,
            policyValid,
            allHosts: allAliases,
            workspaceHosts: workspaceAllowed,
            sessionHosts: sessionAllowed,
            effectiveHosts: effectiveList,
          },
        });
      }),
      route('inbox', ['GET', 'POST'], 'buffered', (request, url, signal) => {
        if (request.method === 'GET') return inbox.next(signal);
        const id = url.searchParams.get('id');
        if (!id || !/^[0-9a-f-]{36}$/.test(id) || url.searchParams.getAll('id').length !== 1) return new Response(null, { status: 400 });
        return new Response(null, { status: inbox.settle(id) ? 204 : 409, headers: { 'cache-control': 'no-store' } });
      }),
      route('ops', ['POST'], 'streaming', async (request, _url, signal, ssh) => {
        if (consuming.size >= 8) throw failure('busy');
        const slot = {};
        consuming.add(slot);
        try {
          const body = await readJson(request, signal);
          const scope = sessionKey(body?.sessionId) ? await lookupSessionScope(body.sessionId) : { valid: false };
          const target = parseOp(ssh, config, body, scope);
          const { action, alias, text, sessionId: _sessionId, ...fields } = target;
          let result;
          if (action === 'resolve') result = { ...fields, alias, ...await run(ssh, alias, { action: 'stat', ...fields }, signal) };
          else if (action === 'save') result = await transfers.upload(ssh, target, request, signal, text);
          else result = await run(ssh, alias, { action, ...fields }, signal);
          return json({ ok: true, result });
        } finally { consuming.delete(slot); }
      }),
      route('upload', ['POST'], 'streaming', async (request, url, signal, ssh) => {
        const sessionId = url.searchParams.get('sessionId');
        const scope = sessionKey(sessionId) ? await lookupSessionScope(sessionId) : { valid: false };
        const result = await transfers.upload(ssh, parseTransfer(ssh, config, url, true, scope), request, signal);
        return json({ ok: true, result });
      }),
      route('download', ['GET'], 'buffered', async (_request, url, signal, ssh) => {
        const sessionId = url.searchParams.get('sessionId');
        const scope = sessionKey(sessionId) ? await lookupSessionScope(sessionId) : { valid: false };
        return transfers.download(ssh, parseTransfer(ssh, config, url, false, scope), signal);
      }),
    ],
  };
}
